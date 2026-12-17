import { z } from "zod";
import { compareIsoTimestamps, parseIsoTimestampMs } from "./turn-classifier.js";

export const MEMBER_PREFS_MAX_MEMBERS = 200;
export const OFFLINE_MEMBER_PREFS_STASH_MAX_ENTRIES = 16;

const MEMBER_PREFS_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const PRIMARY_BOT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const MemberPrefsMemberIdSchema = z
  .string()
  .trim()
  .regex(MEMBER_PREFS_ID_PATTERN, "Member ID must match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/");

export const MemberOrderRecordSchema = z
  .record(
    z.string(),
    z.array(z.string()).catch(() => []),
  )
  .catch(() => ({}))
  .default(() => ({}));

export const MemberSyncedPreferencesSchema = z.object({
  memberId: MemberPrefsMemberIdSchema,
  pinnedBotKeys: z
    .array(z.string().min(1).max(256))
    .max(200)
    .catch(() => [])
    .default(() => []),
  botOrder: z
    .array(z.string().min(1).max(256))
    .max(300)
    .catch(() => [])
    .default(() => []),
  botDockUpdatedAt: z.string().min(1).nullable().catch(null).default(null),
  pinnedKeys: z
    .array(z.string().min(1).max(256))
    .max(500)
    .catch(() => [])
    .default(() => []),
  pinnedOrder: z
    .array(z.string().min(1).max(256))
    .max(500)
    .catch(() => [])
    .default(() => []),
  workspaceOrder: MemberOrderRecordSchema,
  sectionOrder: MemberOrderRecordSchema,
  workspaceOrderUpdatedAt: z.string().min(1).nullable().catch(null).default(null),
  primaryBotKey: z.string().min(1).max(256).nullable().catch(null).default(null),
  primaryBotUpdatedAt: z.string().min(1).nullable().catch(null).default(null),
  updatedAt: z.string().min(1),
});
export type MemberSyncedPreferences = z.infer<typeof MemberSyncedPreferencesSchema>;

export const OfflineMemberPrefsStashEntrySchema = MemberSyncedPreferencesSchema.extend({
  stashedAt: z.string().min(1),
});
export type OfflineMemberPrefsStashEntry = z.infer<typeof OfflineMemberPrefsStashEntrySchema>;

export const OfflineMemberPrefsStashSchema = z
  .record(z.string(), OfflineMemberPrefsStashEntrySchema)
  .catch(() => ({}))
  .default(() => ({}));
export type OfflineMemberPrefsStash = z.infer<typeof OfflineMemberPrefsStashSchema>;

export function normalizeMemberPrefsKey(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeIsoTimestampOrNull(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || parseIsoTimestampMs(trimmed) === null) {
    return null;
  }
  return trimmed;
}

export function parsePrimaryBotDockKey(
  raw: string | null | undefined,
): { hostId: string; botId: string } | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  const sep = trimmed.lastIndexOf(":");
  if (sep <= 0) {
    return null;
  }
  const hostId = trimmed.slice(0, sep).trim();
  const botId = trimmed
    .slice(sep + 1)
    .trim()
    .toLowerCase();
  if (!hostId || hostId.length > 180 || !PRIMARY_BOT_ID_PATTERN.test(botId)) {
    return null;
  }
  return { hostId, botId };
}

export function normalizePrimaryBotKey(raw: unknown): string | null {
  const parsed = typeof raw === "string" ? parsePrimaryBotDockKey(raw) : null;
  return parsed ? `${parsed.hostId}:${parsed.botId}` : null;
}

export function nextMonotonicIsoTimestamp(
  previousIso?: string | null,
  floorIso?: string | null,
  nowMs?: number,
): string {
  const prevMs = previousIso ? parseIsoTimestampMs(previousIso) : null;
  const floorMs = floorIso ? parseIsoTimestampMs(floorIso) : null;
  const baseMs = nowMs ?? Date.now();
  const prevNextMs = prevMs !== null ? prevMs + 1 : -Infinity;
  const floorVal = floorMs !== null ? floorMs : -Infinity;
  return new Date(Math.max(baseMs, prevNextMs, floorVal)).toISOString();
}

export function resolvePreferredPrimaryBotKey(
  prefs: Pick<MemberSyncedPreferences, "primaryBotKey" | "primaryBotUpdatedAt">,
): string | null | undefined {
  if (!normalizeIsoTimestampOrNull(prefs.primaryBotUpdatedAt)) {
    return undefined;
  }
  return normalizePrimaryBotKey(prefs.primaryBotKey);
}

export function sanitizeMemberStringArray(raw: unknown, maxLen: number): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.length === 0 || item.length > 256 || seen.has(item)) {
      continue;
    }
    seen.add(item);
    out.push(item);
    if (out.length >= maxLen) {
      break;
    }
  }
  return out;
}

export function sanitizeMemberOrderRecord(
  raw: unknown,
  maxSections = 200,
  maxItemsPerSection = 500,
): Record<string, string[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string[]> = {};
  let sectionCount = 0;
  for (const [sectionId, items] of Object.entries(raw as Record<string, unknown>)) {
    if (!sectionId || FORBIDDEN_RECORD_KEYS.has(sectionId)) {
      continue;
    }
    const cleaned = sanitizeMemberStringArray(items, maxItemsPerSection);
    if (cleaned.length > 0) {
      out[sectionId] = cleaned;
      sectionCount += 1;
      if (sectionCount >= maxSections) {
        break;
      }
    }
  }
  return out;
}

export function cloneMemberOrderRecord(
  raw: Readonly<Record<string, readonly string[]>>,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [key, list] of Object.entries(raw)) {
    if (!key || FORBIDDEN_RECORD_KEYS.has(key)) {
      continue;
    }
    out[key] = [...list];
  }
  return out;
}

export function computeMemberPrefsUpdatedAt(
  botDockUpdatedAt: string | null,
  workspaceOrderUpdatedAt: string | null,
  fallbackIso?: string,
  primaryBotUpdatedAt?: string | null,
): string {
  const candidates = [
    normalizeIsoTimestampOrNull(botDockUpdatedAt),
    normalizeIsoTimestampOrNull(workspaceOrderUpdatedAt),
    normalizeIsoTimestampOrNull(primaryBotUpdatedAt),
  ].filter((ts): ts is string => ts !== null);
  if (candidates.length > 0) {
    let best = candidates[0]!;
    for (let i = 1; i < candidates.length; i += 1) {
      if (compareIsoTimestamps(candidates[i]!, best) > 0) {
        best = candidates[i]!;
      }
    }
    return best;
  }
  return normalizeIsoTimestampOrNull(fallbackIso) ?? new Date(0).toISOString();
}

export function normalizeMemberSyncedPreferences(
  raw: MemberSyncedPreferences,
): MemberSyncedPreferences {
  const memberId = normalizeMemberPrefsKey(raw.memberId) ?? raw.memberId.trim().toLowerCase();
  const botDockUpdatedAt = normalizeIsoTimestampOrNull(raw.botDockUpdatedAt);
  const workspaceOrderUpdatedAt = normalizeIsoTimestampOrNull(raw.workspaceOrderUpdatedAt);
  const primaryBotKey = normalizePrimaryBotKey(raw.primaryBotKey);
  const primaryBotUpdatedAt = normalizeIsoTimestampOrNull(raw.primaryBotUpdatedAt);
  return {
    memberId,
    pinnedBotKeys: sanitizeMemberStringArray(raw.pinnedBotKeys, 200),
    botOrder: sanitizeMemberStringArray(raw.botOrder, 300),
    botDockUpdatedAt,
    pinnedKeys: sanitizeMemberStringArray(raw.pinnedKeys, 500),
    pinnedOrder: sanitizeMemberStringArray(raw.pinnedOrder, 500),
    workspaceOrder: sanitizeMemberOrderRecord(raw.workspaceOrder),
    sectionOrder: sanitizeMemberOrderRecord(raw.sectionOrder),
    workspaceOrderUpdatedAt,
    primaryBotKey,
    primaryBotUpdatedAt,
    updatedAt: computeMemberPrefsUpdatedAt(
      botDockUpdatedAt,
      workspaceOrderUpdatedAt,
      raw.updatedAt,
      primaryBotUpdatedAt,
    ),
  };
}

export function cloneMemberSyncedPreferences(
  raw: Readonly<MemberSyncedPreferences>,
): MemberSyncedPreferences {
  return {
    memberId: raw.memberId,
    pinnedBotKeys: [...raw.pinnedBotKeys],
    botOrder: [...raw.botOrder],
    botDockUpdatedAt: raw.botDockUpdatedAt,
    pinnedKeys: [...raw.pinnedKeys],
    pinnedOrder: [...raw.pinnedOrder],
    workspaceOrder: cloneMemberOrderRecord(raw.workspaceOrder),
    sectionOrder: cloneMemberOrderRecord(raw.sectionOrder),
    workspaceOrderUpdatedAt: raw.workspaceOrderUpdatedAt,
    primaryBotKey: raw.primaryBotKey ?? null,
    primaryBotUpdatedAt: raw.primaryBotUpdatedAt ?? null,
    updatedAt: raw.updatedAt,
  };
}

export function hasNonEmptyBotDockOrder(
  prefs: Pick<MemberSyncedPreferences, "pinnedBotKeys" | "botOrder">,
): boolean {
  return prefs.pinnedBotKeys.length > 0 || prefs.botOrder.length > 0;
}

export function hasNonEmptyWorkspaceOrder(
  prefs: Pick<
    MemberSyncedPreferences,
    "pinnedKeys" | "pinnedOrder" | "workspaceOrder" | "sectionOrder"
  >,
): boolean {
  return (
    prefs.pinnedKeys.length > 0 ||
    prefs.pinnedOrder.length > 0 ||
    Object.keys(prefs.workspaceOrder).length > 0 ||
    Object.keys(prefs.sectionOrder).length > 0
  );
}

/**
 * Strict LWW timestamp comparison:
 * - null incoming never wins
 * - null base always loses to any valid non-null incoming
 * - equal timestamps keep base (strict `>` required for incoming to win)
 */
export function isIncomingTimestampStrictlyNewer(
  baseTs: string | null,
  incomingTs: string | null,
): boolean {
  const normIncoming = normalizeIsoTimestampOrNull(incomingTs);
  if (!normIncoming) {
    return false;
  }
  const normBase = normalizeIsoTimestampOrNull(baseTs);
  if (!normBase) {
    return true;
  }
  return compareIsoTimestamps(normIncoming, normBase) > 0;
}

export function mergeMemberSyncedPreferences(
  base: MemberSyncedPreferences | null,
  incoming: MemberSyncedPreferences,
): MemberSyncedPreferences {
  const normIncoming = normalizeMemberSyncedPreferences(incoming);
  if (!base) {
    return normIncoming;
  }
  const normBase = normalizeMemberSyncedPreferences(base);

  const takeIncomingBot = isIncomingTimestampStrictlyNewer(
    normBase.botDockUpdatedAt,
    normIncoming.botDockUpdatedAt,
  );
  const takeIncomingWs = isIncomingTimestampStrictlyNewer(
    normBase.workspaceOrderUpdatedAt,
    normIncoming.workspaceOrderUpdatedAt,
  );
  const takeIncomingPrimary = isIncomingTimestampStrictlyNewer(
    normBase.primaryBotUpdatedAt,
    normIncoming.primaryBotUpdatedAt,
  );

  const botDockUpdatedAt = takeIncomingBot
    ? normIncoming.botDockUpdatedAt
    : normBase.botDockUpdatedAt;
  const workspaceOrderUpdatedAt = takeIncomingWs
    ? normIncoming.workspaceOrderUpdatedAt
    : normBase.workspaceOrderUpdatedAt;
  const primaryBotUpdatedAt = takeIncomingPrimary
    ? normIncoming.primaryBotUpdatedAt
    : normBase.primaryBotUpdatedAt;

  return {
    memberId: normBase.memberId || normIncoming.memberId,
    pinnedBotKeys: takeIncomingBot ? [...normIncoming.pinnedBotKeys] : [...normBase.pinnedBotKeys],
    botOrder: takeIncomingBot ? [...normIncoming.botOrder] : [...normBase.botOrder],
    botDockUpdatedAt,
    pinnedKeys: takeIncomingWs ? [...normIncoming.pinnedKeys] : [...normBase.pinnedKeys],
    pinnedOrder: takeIncomingWs ? [...normIncoming.pinnedOrder] : [...normBase.pinnedOrder],
    workspaceOrder: takeIncomingWs
      ? cloneMemberOrderRecord(normIncoming.workspaceOrder)
      : cloneMemberOrderRecord(normBase.workspaceOrder),
    sectionOrder: takeIncomingWs
      ? cloneMemberOrderRecord(normIncoming.sectionOrder)
      : cloneMemberOrderRecord(normBase.sectionOrder),
    workspaceOrderUpdatedAt,
    primaryBotKey: takeIncomingPrimary ? normIncoming.primaryBotKey : normBase.primaryBotKey,
    primaryBotUpdatedAt,
    updatedAt: computeMemberPrefsUpdatedAt(
      botDockUpdatedAt,
      workspaceOrderUpdatedAt,
      normBase.updatedAt,
      primaryBotUpdatedAt,
    ),
  };
}

export function mergeMemberSyncedPreferencesAcrossHosts(
  entries: readonly MemberSyncedPreferences[],
): MemberSyncedPreferences | null {
  let acc: MemberSyncedPreferences | null = null;
  for (const entry of entries) {
    acc = mergeMemberSyncedPreferences(acc, entry);
  }
  return acc;
}

export function cloneOfflineMemberPrefsStash(
  raw: Readonly<Record<string, OfflineMemberPrefsStashEntry>>,
): Record<string, OfflineMemberPrefsStashEntry> {
  const out: Record<string, OfflineMemberPrefsStashEntry> = {};
  for (const [key, entry] of Object.entries(raw)) {
    const normKey = normalizeMemberPrefsKey(key);
    if (!normKey || FORBIDDEN_RECORD_KEYS.has(normKey)) {
      continue;
    }
    const normalized = normalizeMemberSyncedPreferences({ ...entry, memberId: normKey });
    out[normKey] = {
      ...normalized,
      stashedAt: normalizeIsoTimestampOrNull(entry.stashedAt) ?? normalized.updatedAt,
    };
  }
  return out;
}

export function upsertOfflineMemberPrefsStash(
  stash: Readonly<Record<string, OfflineMemberPrefsStashEntry>>,
  entry: OfflineMemberPrefsStashEntry,
  protectedMemberKey: string | null = null,
  maxEntries = OFFLINE_MEMBER_PREFS_STASH_MAX_ENTRIES,
): Record<string, OfflineMemberPrefsStashEntry> {
  const next = cloneOfflineMemberPrefsStash(stash);
  const key = normalizeMemberPrefsKey(entry.memberId);
  if (!key || FORBIDDEN_RECORD_KEYS.has(key)) {
    return next;
  }

  const normalizedIncoming = normalizeMemberSyncedPreferences({ ...entry, memberId: key });
  const existing = next[key] ?? null;
  const merged = mergeMemberSyncedPreferences(existing, normalizedIncoming);
  const incomingStashedAt = normalizeIsoTimestampOrNull(entry.stashedAt) ?? merged.updatedAt;
  const stashedAt =
    existing && compareIsoTimestamps(existing.stashedAt, incomingStashedAt) > 0
      ? existing.stashedAt
      : incomingStashedAt;

  next[key] = {
    ...merged,
    stashedAt,
  };

  const protectedKey = normalizeMemberPrefsKey(protectedMemberKey);
  const limit = Math.max(1, maxEntries);
  const keys = Object.keys(next);
  if (keys.length > limit) {
    const evictable = keys
      .filter((k) => k !== key && k !== protectedKey)
      .sort((a, b) => {
        const cmp = compareIsoTimestamps(next[a].stashedAt, next[b].stashedAt);
        return cmp !== 0 ? cmp : a.localeCompare(b);
      });
    let currentCount = keys.length;
    for (const candidate of evictable) {
      if (currentCount <= limit) {
        break;
      }
      delete next[candidate];
      currentCount -= 1;
    }
  }

  return next;
}

export function removeOfflineMemberPrefsStashEntry(
  stash: Readonly<Record<string, OfflineMemberPrefsStashEntry>>,
  memberId: string | null | undefined,
): Record<string, OfflineMemberPrefsStashEntry> {
  const next = cloneOfflineMemberPrefsStash(stash);
  const key = normalizeMemberPrefsKey(memberId);
  if (key) {
    delete next[key];
  }
  return next;
}
