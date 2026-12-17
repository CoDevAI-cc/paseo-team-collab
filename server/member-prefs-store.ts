import fs from "node:fs";
import path from "node:path";
import {
  cloneMemberSyncedPreferences,
  MEMBER_PREFS_MAX_MEMBERS,
  MemberSyncedPreferencesSchema,
  mergeMemberSyncedPreferences,
  normalizeMemberPrefsKey,
  normalizeMemberSyncedPreferences,
  type MemberSyncedPreferences,
} from "../shared/contracts.js";
import { compareIsoTimestamps } from "../shared/turn-classifier.js";

export interface MemberPrefsStoreOptions {
  dataDir: string;
  maxMembers?: number;
}

interface CachedMemberPrefs {
  mtimeMs: number;
  size: number;
  byMember: Map<string, MemberSyncedPreferences>;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function extractRawByMember(parsed: unknown): Record<string, unknown> | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const candidate = (parsed as { byMember?: unknown }).byMember;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  return candidate as Record<string, unknown>;
}

function toSortedArray(
  byMember: ReadonlyMap<string, MemberSyncedPreferences>,
): MemberSyncedPreferences[] {
  return Array.from(byMember.values())
    .sort((a, b) => a.memberId.localeCompare(b.memberId))
    .map((entry) => cloneMemberSyncedPreferences(entry));
}

export class MemberPrefsStore {
  readonly dataDir: string;
  readonly filePath: string;
  private readonly maxMembers: number;
  private cache: CachedMemberPrefs | null = null;

  constructor(options: MemberPrefsStoreOptions) {
    this.dataDir = options.dataDir;
    this.filePath = path.join(this.dataDir, "member-prefs.json");
    this.maxMembers = options.maxMembers ?? MEMBER_PREFS_MAX_MEMBERS;
  }

  private readMap(): Map<string, MemberSyncedPreferences> {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.filePath);
    } catch {
      this.cache = null;
      return new Map();
    }

    if (this.cache && this.cache.mtimeMs === stat.mtimeMs && this.cache.size === stat.size) {
      return new Map(
        Array.from(this.cache.byMember.entries(), ([k, v]) => [k, cloneMemberSyncedPreferences(v)]),
      );
    }

    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      const rawByMember = extractRawByMember(parsed);
      const byMember = new Map<string, MemberSyncedPreferences>();

      if (rawByMember) {
        for (const [rawKey, rawVal] of Object.entries(rawByMember)) {
          if (!rawKey || FORBIDDEN_KEYS.has(rawKey)) {
            continue;
          }
          const res = MemberSyncedPreferencesSchema.safeParse(rawVal);
          if (!res.success) {
            continue;
          }
          const key = normalizeMemberPrefsKey(res.data.memberId);
          if (!key || FORBIDDEN_KEYS.has(key)) {
            continue;
          }
          const existing = byMember.get(key) ?? null;
          byMember.set(
            key,
            mergeMemberSyncedPreferences(existing, {
              ...res.data,
              memberId: key,
            }),
          );
        }
      }

      this.cache = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        byMember: new Map(
          Array.from(byMember.entries(), ([k, v]) => [k, cloneMemberSyncedPreferences(v)]),
        ),
      };
      return byMember;
    } catch {
      this.cache = null;
      return new Map();
    }
  }

  list(): MemberSyncedPreferences[] {
    return toSortedArray(this.readMap());
  }

  get(memberId: string): MemberSyncedPreferences | null {
    const key = normalizeMemberPrefsKey(memberId);
    if (!key) {
      return null;
    }
    const found = this.readMap().get(key);
    return found ? cloneMemberSyncedPreferences(found) : null;
  }

  save(incoming: MemberSyncedPreferences): MemberSyncedPreferences {
    const parsed = normalizeMemberSyncedPreferences(MemberSyncedPreferencesSchema.parse(incoming));
    const key = normalizeMemberPrefsKey(parsed.memberId);
    if (!key || FORBIDDEN_KEYS.has(key)) {
      throw new Error(`Invalid memberId '${String(incoming?.memberId ?? "")}'`);
    }

    const byMember = this.readMap();
    const existing = byMember.get(key) ?? null;
    const merged = mergeMemberSyncedPreferences(existing, {
      ...parsed,
      memberId: key,
    });
    byMember.set(key, merged);

    const limit = Math.max(1, this.maxMembers);
    if (byMember.size > limit) {
      const evictable = Array.from(byMember.entries())
        .filter(([k]) => k !== key)
        .sort((a, b) => {
          const cmp = compareIsoTimestamps(a[1].updatedAt, b[1].updatedAt);
          return cmp !== 0 ? cmp : a[0].localeCompare(b[0]);
        });
      for (const [candidateKey] of evictable) {
        if (byMember.size <= limit) {
          break;
        }
        byMember.delete(candidateKey);
      }
    }

    const serializedObj: Record<string, MemberSyncedPreferences> = Object.create(null);
    for (const entry of toSortedArray(byMember)) {
      serializedObj[entry.memberId] = entry;
    }

    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const serialized = JSON.stringify({ version: 1, byMember: serializedObj }, null, 2);
    const tmpName = `member-prefs.json.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    const tmpPath = path.join(this.dataDir, tmpName);

    try {
      fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // Ignore chmod errors on filesystems without POSIX mode bits
      }
      fs.renameSync(tmpPath, this.filePath);
    } catch (error) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Ignore temp file cleanup errors
      }
      throw error;
    }

    try {
      const stat = fs.statSync(this.filePath);
      this.cache = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        byMember: new Map(
          Array.from(byMember.entries(), ([k, v]) => [k, cloneMemberSyncedPreferences(v)]),
        ),
      };
    } catch {
      this.cache = null;
    }

    return cloneMemberSyncedPreferences(merged);
  }
}
