import { z } from "zod";

export const HUB_TOPOLOGY_SNAPSHOT_PATH =
  "/api/agent-hub/env-daemon/team-bots/topology-snapshot" as const;

export const HUB_TOPOLOGY_BOT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const HUB_TOPOLOGY_MAX_BOTS = 100 as const;
export const HUB_TOPOLOGY_MAX_EDGES = 500 as const;
export const HUB_TOPOLOGY_MAX_DISPLAY_NAME_LENGTH = 48 as const;
export const HUB_TOPOLOGY_MAX_PASEO_URL_LENGTH = 200 as const;
export const HUB_TOPOLOGY_MAX_COUNT = 10_000_000 as const;

export const NonNegativeIntSchema = z.number().int().min(0).max(HUB_TOPOLOGY_MAX_COUNT);

export const HUB_TOPOLOGY_SCOPES = ["personal", "team", "mixed"] as const;
export const HubTopologyScopeSchema = z.enum(HUB_TOPOLOGY_SCOPES);
export type HubTopologyScope = z.infer<typeof HubTopologyScopeSchema>;

export const HUB_TOPOLOGY_ROLES = [
  "coo",
  "cto",
  "ops",
  "cmo",
  "curator",
  "specialist",
  "other",
] as const;
export const HubTopologyRoleSchema = z.enum(HUB_TOPOLOGY_ROLES);
export type HubTopologyRole = z.infer<typeof HubTopologyRoleSchema>;

export const HUB_TOPOLOGY_STATUSES = [
  "running",
  "waiting",
  "idle",
  "blocked",
  "offline",
  "error",
] as const;
export const HubTopologyStatusSchema = z.enum(HUB_TOPOLOGY_STATUSES);
export type HubTopologyStatus = z.infer<typeof HubTopologyStatusSchema>;

export const HUB_TOPOLOGY_EDGE_KINDS = [
  "delegation",
  "dispatch",
  "review",
  "handoff",
  "notify",
] as const;
export const HubTopologyEdgeKindSchema = z.enum(HUB_TOPOLOGY_EDGE_KINDS);
export type HubTopologyEdgeKind = z.infer<typeof HubTopologyEdgeKindSchema>;

const UNSAFE_URL_CHARS_RE = /[\s\\]/;

function hasUnsafeUrlChars(value: string): boolean {
  if (UNSAFE_URL_CHARS_RE.test(value)) {
    return true;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function hasDotPathSegment(pathname: string): boolean {
  return pathname.split("/").some((segment) => segment === "." || segment === "..");
}

function extractRawAuthority(url: string): string {
  const schemeIdx = url.indexOf("://");
  if (schemeIdx === -1) return "";
  const afterScheme = url.slice(schemeIdx + 3);
  const endIdx = afterScheme.search(/[/?#]/);
  return endIdx === -1 ? afterScheme : afterScheme.slice(0, endIdx);
}

function extractRawPath(url: string): string {
  const schemeIdx = url.indexOf("://");
  if (schemeIdx === -1) return "";
  const afterScheme = url.slice(schemeIdx + 3);
  const pathStart = afterScheme.indexOf("/");
  return pathStart === -1 ? "" : afterScheme.slice(pathStart);
}

export type TopologyPaseoUrlValidationError =
  | "invalid_url"
  | "disallowed_protocol"
  | "embedded_credentials"
  | "query_or_hash"
  | "too_long";

export type TopologyPaseoUrlValidationResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly error: TopologyPaseoUrlValidationError };

/**
 * Validates the optional Paseo node URL reported to Hub:
 * - Empty string / null / undefined input is valid and normalized to "".
 * - Rejects raw whitespace (including leading/trailing), backslashes, and control chars.
 * - Allows only http:// and https:// with non-empty hostname.
 * - Rejects userinfo (user:pass@ or bare @), query strings (?), hash fragments (#), and dot traversal.
 * - Enforces max length of 200 characters after normalization.
 */
export function validateTopologyPaseoUrl(
  raw: string | null | undefined,
): TopologyPaseoUrlValidationResult {
  if (typeof raw !== "string" || raw.length === 0) {
    return { ok: true, value: "" };
  }
  if (hasUnsafeUrlChars(raw)) {
    return { ok: false, error: "invalid_url" };
  }
  if (raw.includes("?") || raw.includes("#")) {
    return { ok: false, error: "query_or_hash" };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: "invalid_url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "disallowed_protocol" };
  }
  if (!/^https?:\/\//i.test(raw)) {
    return { ok: false, error: "invalid_url" };
  }
  if (!parsed.hostname) {
    return { ok: false, error: "invalid_url" };
  }
  const rawAuthority = extractRawAuthority(raw);
  if (rawAuthority.includes("@") || parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, error: "embedded_credentials" };
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    return { ok: false, error: "query_or_hash" };
  }
  const rawPath = extractRawPath(raw);
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (
    rawPath.startsWith("//") ||
    hasDotPathSegment(rawPath) ||
    cleanPath.startsWith("//") ||
    hasDotPathSegment(cleanPath)
  ) {
    return { ok: false, error: "invalid_url" };
  }
  const normalized = `${parsed.origin}${cleanPath}`;
  if (normalized.length > HUB_TOPOLOGY_MAX_PASEO_URL_LENGTH) {
    return { ok: false, error: "too_long" };
  }
  return { ok: true, value: normalized };
}

export function isValidTopologyPaseoUrl(raw: string | null | undefined): boolean {
  return validateTopologyPaseoUrl(raw).ok;
}

export function normalizeTopologyPaseoUrl(raw: string | null | undefined): string | null {
  const result = validateTopologyPaseoUrl(raw);
  if (!result.ok || !result.value) {
    return null;
  }
  return result.value;
}

export const HubTopologyBotIdSchema = z.string().regex(HUB_TOPOLOGY_BOT_ID_PATTERN);

export const HubTopologyTaskStatsSchema = z.strictObject({
  total: NonNegativeIntSchema,
  inProgress: NonNegativeIntSchema,
  pendingConfirm: NonNegativeIntSchema,
  blocked: NonNegativeIntSchema,
  done: NonNegativeIntSchema,
});
export type HubTopologyTaskStats = z.infer<typeof HubTopologyTaskStatsSchema>;

export const HubTopologyBotNodeSchema = z.strictObject({
  botId: HubTopologyBotIdSchema,
  displayName: z
    .string()
    .min(1)
    .max(HUB_TOPOLOGY_MAX_DISPLAY_NAME_LENGTH)
    .refine((val) => val.trim().length > 0, "displayName must not be blank")
    .refine((val) => !/[\r\n]/.test(val), "displayName must not contain newlines"),
  role: HubTopologyRoleSchema,
  status: HubTopologyStatusSchema,
  isPrimary: z.boolean().optional(),
  taskStats: HubTopologyTaskStatsSchema,
  blockedCount: NonNegativeIntSchema,
  activeAgentCount: NonNegativeIntSchema,
  workspaceCount: NonNegativeIntSchema,
  lastActiveAt: z.iso.datetime({ offset: true }).nullable(),
});
export type HubTopologyBotNode = z.infer<typeof HubTopologyBotNodeSchema>;

export const HubTopologyEdgeSchema = z.strictObject({
  sourceBotId: HubTopologyBotIdSchema,
  targetBotId: HubTopologyBotIdSchema,
  kind: HubTopologyEdgeKindSchema,
  count30d: NonNegativeIntSchema,
  activeCount: NonNegativeIntSchema,
});
export type HubTopologyEdge = z.infer<typeof HubTopologyEdgeSchema>;

export const HubTopologyWorkspacesSummarySchema = z.strictObject({
  total: NonNegativeIntSchema,
  active: NonNegativeIntSchema,
  runningAgents: NonNegativeIntSchema,
  idle: NonNegativeIntSchema,
});
export type HubTopologyWorkspacesSummary = z.infer<typeof HubTopologyWorkspacesSummarySchema>;

export const HubTopologySnapshotPayloadSchema = z.strictObject({
  schemaVersion: z.literal(1),
  reportedAt: z.iso.datetime({ offset: true }),
  envId: z.number().int().positive().optional(),
  scope: HubTopologyScopeSchema,
  paseoUrl: z
    .string()
    .max(HUB_TOPOLOGY_MAX_PASEO_URL_LENGTH)
    .refine(
      (val) => val.length > 0 && val === val.trim() && isValidTopologyPaseoUrl(val),
      "Invalid safe http(s) paseoUrl",
    )
    .optional(),
  bots: z.array(HubTopologyBotNodeSchema).max(HUB_TOPOLOGY_MAX_BOTS),
  edges: z.array(HubTopologyEdgeSchema).max(HUB_TOPOLOGY_MAX_EDGES),
  workspaces: HubTopologyWorkspacesSummarySchema,
});
export type HubTopologySnapshotPayload = z.infer<typeof HubTopologySnapshotPayloadSchema>;
