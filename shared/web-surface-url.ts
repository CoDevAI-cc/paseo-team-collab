export const DEFAULT_PLUGIN_WEB_BASE_URL = "http://127.0.0.1:6767" as const;
export const TEAM_COLLAB_PLUGIN_ID = "team-collab" as const;

const SURFACE_ID_PATTERN = /^[a-z][a-z0-9-]*$/;
const PARAM_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_.-]*$/;
const UNSAFE_URL_WHITESPACE_OR_BACKSLASH_PATTERN = /[\s\\]/;

function hasUnsafeUrlChars(value: string): boolean {
  if (UNSAFE_URL_WHITESPACE_OR_BACKSLASH_PATTERN.test(value)) {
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

export type PluginWebBaseUrlValidationError =
  | "invalid_url"
  | "disallowed_protocol"
  | "embedded_credentials"
  | "query_or_hash";

export type PluginWebBaseUrlValidationResult =
  | { readonly ok: true; readonly value: string; readonly isDefault: boolean }
  | { readonly ok: false; readonly error: PluginWebBaseUrlValidationError };

/**
 * Validates and normalizes the optional Paseo web base URL.
 * - Empty/whitespace input falls back to `DEFAULT_PLUGIN_WEB_BASE_URL`.
 * - Allows only `http:` and `https:` protocols with a non-empty hostname.
 * - Rejects embedded credentials (`user:pass@host`), query strings, hashes, and control chars.
 * - Strips trailing slashes from the normalized origin + base path.
 */
export function validatePluginWebBaseUrl(
  raw: string | null | undefined,
): PluginWebBaseUrlValidationResult {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    return { ok: true, value: DEFAULT_PLUGIN_WEB_BASE_URL, isDefault: true };
  }
  if (hasUnsafeUrlChars(trimmed)) {
    return { ok: false, error: "invalid_url" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "invalid_url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "disallowed_protocol" };
  }
  if (!parsed.hostname) {
    return { ok: false, error: "invalid_url" };
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, error: "embedded_credentials" };
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    return { ok: false, error: "query_or_hash" };
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const normalized = `${parsed.origin}${cleanPath}`;
  return {
    ok: true,
    value: normalized,
    isDefault: normalized === DEFAULT_PLUGIN_WEB_BASE_URL,
  };
}

export function normalizePluginWebBaseUrl(raw: string | null | undefined): string | null {
  const result = validatePluginWebBaseUrl(raw);
  return result.ok ? result.value : null;
}

export function isValidPluginWebBaseUrl(raw: string | null | undefined): boolean {
  return validatePluginWebBaseUrl(raw).ok;
}

export interface BuildPluginSurfaceWebUrlInput {
  readonly baseUrl?: string | null;
  readonly serverId: string | null | undefined;
  readonly surfaceId: string;
  readonly params?: Readonly<Record<string, string | null | undefined>>;
}

/**
 * Builds a validated browser URL for a Team Collab plugin surface:
 * `<baseUrl>/h/<encodeURIComponent(serverId)>/plugin/team-collab/surface/<encodeURIComponent(surfaceId)>?param.<k>=<v>`
 * Returns `null` when `baseUrl` is invalid, `serverId` is missing, or `surfaceId` is unsafe.
 */
export function buildPluginSurfaceWebUrl(input: BuildPluginSurfaceWebUrlInput): string | null {
  const normalizedBase = normalizePluginWebBaseUrl(input.baseUrl);
  if (!normalizedBase) {
    return null;
  }
  const cleanServerId = typeof input.serverId === "string" ? input.serverId.trim() : "";
  if (!cleanServerId) {
    return null;
  }
  const cleanSurfaceId = typeof input.surfaceId === "string" ? input.surfaceId.trim() : "";
  if (!cleanSurfaceId || !SURFACE_ID_PATTERN.test(cleanSurfaceId)) {
    return null;
  }

  let baseParsed: URL;
  try {
    baseParsed = new URL(normalizedBase);
  } catch {
    return null;
  }

  const search = new URLSearchParams();
  if (input.params) {
    for (const [rawKey, rawValue] of Object.entries(input.params)) {
      if (typeof rawValue !== "string") continue;
      const cleanVal = rawValue.trim();
      if (!cleanVal) continue;
      const trimmedKey = rawKey.trim();
      const bareKey = trimmedKey.startsWith("param.") ? trimmedKey.slice(6) : trimmedKey;
      if (!bareKey || !PARAM_KEY_PATTERN.test(bareKey)) continue;
      search.set(`param.${bareKey}`, cleanVal);
    }
  }

  const query = search.toString();
  const fullUrl = `${normalizedBase}/h/${encodeURIComponent(cleanServerId)}/plugin/${TEAM_COLLAB_PLUGIN_ID}/surface/${encodeURIComponent(cleanSurfaceId)}${query ? `?${query}` : ""}`;

  // Defense-in-depth: confirm protocol, origin, and credentials cannot drift (no open redirect).
  try {
    const finalParsed = new URL(fullUrl);
    if (finalParsed.protocol !== "http:" && finalParsed.protocol !== "https:") {
      return null;
    }
    if (finalParsed.username.length > 0 || finalParsed.password.length > 0) {
      return null;
    }
    if (finalParsed.origin !== baseParsed.origin) {
      return null;
    }
    return fullUrl;
  } catch {
    return null;
  }
}
