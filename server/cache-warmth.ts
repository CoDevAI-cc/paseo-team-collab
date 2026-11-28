import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CacheWarmthEntry, CacheWarmthState } from "../shared/contracts.js";

const ACTIVE_WINDOW_MS = 6 * 3_600_000;
const TTL_5M_MS = 5 * 60_000;
const TTL_1H_MS = 60 * 60_000;
const EXPIRING_5M_THRESHOLD_MS = 60_000;
const EXPIRING_1H_THRESHOLD_MS = 5 * 60_000;
const TAIL_READ_STEPS_BYTES = [256 * 1024, 512 * 1024, 1024 * 1024] as const;
const MAX_CACHE_ENTRIES = 500;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,160}$/;

interface ParsedJsonlCacheSignal {
  touchedAtMs: number;
  ttlMs: number;
  compacted: boolean;
}

interface StatCacheEntry {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  signal: ParsedJsonlCacheSignal | null;
}

export interface CacheWarmthInspectorOptions {
  claudeProjectsDirs?: readonly string[];
  now?: () => number;
}

export interface InspectAgentCacheWarmthInput {
  agentId: string;
  provider: string;
  isClaudeFamily?: boolean;
  sessionId?: string | null;
  cwd?: string | null;
  lastActivityAt?: string | null;
  lastTurnEndedAt?: string | null;
  cachedInputTokens?: number | null;
  archivedAt?: string | null;
}

function getDefaultClaudeProjectsDirs(): string[] {
  const dirs: string[] = [];
  const envDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (envDir) {
    dirs.push(path.join(envDir, "projects"));
  }
  const defaultDir = path.join(os.homedir(), ".claude", "projects");
  if (!dirs.includes(defaultDir)) {
    dirs.push(defaultDir);
  }
  return dirs;
}

function isClaudeFamilyProvider(provider: string, explicitFlag?: boolean): boolean {
  if (explicitFlag === true) {
    return true;
  }
  const lower = provider.trim().toLowerCase();
  return lower === "claude" || lower.startsWith("claude-") || lower.startsWith("claude_");
}

function encodeClaudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

function computeWarmthState(
  nowMs: number,
  expiresAtMs: number,
  ttlMs: number,
  compacted: boolean,
): CacheWarmthState {
  if (compacted || expiresAtMs <= nowMs) {
    return "cold";
  }
  const remainingMs = expiresAtMs - nowMs;
  const expiringThreshold =
    ttlMs >= TTL_1H_MS ? EXPIRING_1H_THRESHOLD_MS : EXPIRING_5M_THRESHOLD_MS;
  if (remainingMs <= expiringThreshold) {
    return "expiring";
  }
  return "warm";
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }
  return null;
}

function extractUsageFromRecord(record: Record<string, unknown>): Record<string, unknown> | null {
  const msg = record.message;
  if (msg && typeof msg === "object" && (msg as Record<string, unknown>).usage) {
    const usage = (msg as Record<string, unknown>).usage;
    if (usage && typeof usage === "object") {
      return usage as Record<string, unknown>;
    }
  }
  if (record.usage && typeof record.usage === "object") {
    return record.usage as Record<string, unknown>;
  }
  return null;
}

function isCompactBoundaryRecord(record: Record<string, unknown>): boolean {
  if (record.type === "compact_boundary") {
    return true;
  }
  if (record.type === "system" && record.subtype === "compact_boundary") {
    return true;
  }
  if (record.subtype === "compact_boundary") {
    return true;
  }
  return false;
}

function parseTailBufferForCacheSignal(
  chunkText: string,
  dropLeadingPartialLine: boolean,
): { found: boolean; signal: ParsedJsonlCacheSignal | null } {
  const lines = chunkText.split(/\r?\n/);
  const startIdx = dropLeadingPartialLine ? 1 : 0;
  let seenCompactAfterWrite = false;
  let compactTimestampMs: number | null = null;

  for (let i = lines.length - 1; i >= startIdx; i -= 1) {
    const line = lines[i].trim();
    if (!line || line[0] !== "{") {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") {
      continue;
    }
    const rec = parsed as Record<string, unknown>;

    if (isCompactBoundaryRecord(rec)) {
      seenCompactAfterWrite = true;
      compactTimestampMs = compactTimestampMs ?? parseTimestampMs(rec.timestamp);
      continue;
    }

    const usage = extractUsageFromRecord(rec);
    if (!usage) {
      continue;
    }

    const cacheCreation =
      usage.cache_creation && typeof usage.cache_creation === "object"
        ? (usage.cache_creation as Record<string, unknown>)
        : null;

    const eph1h = Number(cacheCreation?.ephemeral_1h_input_tokens ?? 0);
    const eph5m = Number(cacheCreation?.ephemeral_5m_input_tokens ?? 0);
    const genericCreation = Number(usage.cache_creation_input_tokens ?? 0);

    let ttlMs = 0;
    if (Number.isFinite(eph1h) && eph1h > 0) {
      ttlMs = TTL_1H_MS;
    } else if (
      (Number.isFinite(eph5m) && eph5m > 0) ||
      (Number.isFinite(genericCreation) && genericCreation > 0)
    ) {
      ttlMs = TTL_5M_MS;
    }

    if (ttlMs > 0) {
      const touchedAtMs = parseTimestampMs(rec.timestamp) ?? compactTimestampMs;
      if (touchedAtMs !== null) {
        return {
          found: true,
          signal: {
            touchedAtMs,
            ttlMs,
            compacted: seenCompactAfterWrite,
          },
        };
      }
    }
  }

  if (seenCompactAfterWrite && compactTimestampMs !== null) {
    return {
      found: true,
      signal: {
        touchedAtMs: compactTimestampMs,
        ttlMs: TTL_5M_MS,
        compacted: true,
      },
    };
  }

  return { found: false, signal: null };
}

export class CacheWarmthInspector {
  private readonly claudeProjectsDirs: readonly string[];
  private readonly now: () => number;
  private readonly statCache = new Map<string, StatCacheEntry>();

  constructor(options?: CacheWarmthInspectorOptions) {
    this.claudeProjectsDirs = options?.claudeProjectsDirs ?? getDefaultClaudeProjectsDirs();
    this.now = options?.now ?? (() => Date.now());
  }

  private resolveSessionJsonlPath(sessionId: string, cwd?: string | null): string | null {
    if (!SAFE_SESSION_ID_RE.test(sessionId)) {
      return null;
    }
    const filename = `${sessionId}.jsonl`;

    // 1. Direct encoded project directory check first (zero directory enumeration)
    if (cwd) {
      const encoded = encodeClaudeProjectDirName(cwd);
      for (const root of this.claudeProjectsDirs) {
        const direct = path.join(root, encoded, filename);
        try {
          fs.lstatSync(direct);
          return direct;
        } catch {
          // Not present in encoded path
        }
      }
    }

    // 2. Bounded 1-level scan across project directories (never recursive)
    for (const root of this.claudeProjectsDirs) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const dirent of entries) {
        if (!dirent.isDirectory()) continue;
        const candidate = path.join(root, dirent.name, filename);
        try {
          fs.lstatSync(candidate);
          return candidate;
        } catch {
          // Continue
        }
      }
    }

    return null;
  }

  private readClaudeJsonlSignal(filePath: string): ParsedJsonlCacheSignal | null {
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    let fd: number | null = null;
    try {
      fd = fs.openSync(filePath, openFlags);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        return null;
      }

      const cached = this.statCache.get(filePath);
      if (
        cached &&
        cached.dev === stat.dev &&
        cached.ino === stat.ino &&
        cached.size === stat.size &&
        cached.mtimeMs === stat.mtimeMs
      ) {
        return cached.signal;
      }

      let signal: ParsedJsonlCacheSignal | null = null;
      for (const stepBytes of TAIL_READ_STEPS_BYTES) {
        const readSize = Math.min(stat.size, stepBytes);
        if (readSize <= 0) {
          break;
        }
        const offset = Math.max(0, stat.size - readSize);
        const buf = Buffer.allocUnsafe(readSize);
        const bytesRead = fs.readSync(fd, buf, 0, readSize, offset);
        const text = buf.subarray(0, bytesRead).toString("utf8");
        const parsed = parseTailBufferForCacheSignal(text, offset > 0);
        if (parsed.found) {
          signal = parsed.signal;
          break;
        }
        if (offset === 0) {
          break;
        }
      }

      this.rememberStatCache(filePath, {
        dev: stat.dev,
        ino: stat.ino,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        signal,
      });
      return signal;
    } catch {
      // ELOOP (symlink), ENOENT, EACCES, etc. -> silently skip
      return null;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error
        }
      }
    }
  }

  private rememberStatCache(filePath: string, entry: StatCacheEntry): void {
    if (this.statCache.size >= MAX_CACHE_ENTRIES && !this.statCache.has(filePath)) {
      const oldestKey = this.statCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.statCache.delete(oldestKey);
      }
    }
    this.statCache.set(filePath, entry);
  }

  inspectAgent(input: InspectAgentCacheWarmthInput): CacheWarmthEntry | null {
    if (input.archivedAt) {
      return null;
    }

    const nowMs = this.now();
    const activityMs =
      parseTimestampMs(input.lastActivityAt) ?? parseTimestampMs(input.lastTurnEndedAt);
    if (activityMs === null || nowMs - activityMs > ACTIVE_WINDOW_MS) {
      return null;
    }

    // 1. Exact mode for Claude-family active sessions
    if (isClaudeFamilyProvider(input.provider, input.isClaudeFamily) && input.sessionId) {
      const filePath = this.resolveSessionJsonlPath(input.sessionId, input.cwd);
      if (filePath) {
        const signal = this.readClaudeJsonlSignal(filePath);
        if (signal) {
          const expiresAtMs = signal.touchedAtMs + signal.ttlMs;
          return {
            agentId: input.agentId,
            provider: input.provider,
            ttlMs: signal.ttlMs,
            touchedAt: new Date(signal.touchedAtMs).toISOString(),
            expiresAt: new Date(expiresAtMs).toISOString(),
            state: computeWarmthState(nowMs, expiresAtMs, signal.ttlMs, signal.compacted),
            compacted: signal.compacted,
            estimated: false,
          };
        }
      }
    }

    // 2. Estimated 5m fallback for any active session with cachedInputTokens > 0 (zero disk I/O)
    const cachedTokens = Number(input.cachedInputTokens ?? 0);
    const turnEndedMs = parseTimestampMs(input.lastTurnEndedAt);
    if (Number.isFinite(cachedTokens) && cachedTokens > 0 && turnEndedMs !== null) {
      const expiresAtMs = turnEndedMs + TTL_5M_MS;
      return {
        agentId: input.agentId,
        provider: input.provider,
        ttlMs: TTL_5M_MS,
        touchedAt: new Date(turnEndedMs).toISOString(),
        expiresAt: new Date(expiresAtMs).toISOString(),
        state: computeWarmthState(nowMs, expiresAtMs, TTL_5M_MS, false),
        compacted: false,
        estimated: true,
      };
    }

    return null;
  }

  clearCache(): void {
    this.statCache.clear();
  }
}
