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

function hasDotPathSegment(pathname: string): boolean {
  const segments = pathname.split("/");
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      return true;
    }
  }
  return false;
}

function extractRawPath(trimmedUrl: string): string {
  const schemeIdx = trimmedUrl.indexOf("://");
  if (schemeIdx === -1) {
    return "";
  }
  const afterScheme = trimmedUrl.slice(schemeIdx + 3);
  const pathStart = afterScheme.indexOf("/");
  if (pathStart === -1) {
    return "";
  }
  return afterScheme.slice(pathStart);
}

/**
 * Safely detects desktop app shells (Tauri / Electron / non-http(s) protocol)
 * without throwing in Node or React Native environments.
 */
export function isDesktopAppShell(): boolean {
  const g = typeof globalThis === "object" && globalThis !== null ? globalThis : null;
  if (!g) {
    return false;
  }
  const win = Reflect.get(g, "window") as Record<string, unknown> | undefined;
  const targets: Array<Record<string, unknown>> = [g as Record<string, unknown>];
  if (win && typeof win === "object" && win !== g) {
    targets.push(win);
  }
  for (const target of targets) {
    if (Reflect.get(target, "__TAURI_INTERNALS__") || Reflect.get(target, "__TAURI__")) {
      return true;
    }
  }

  const proc = Reflect.get(g, "process") as { versions?: Record<string, unknown> } | undefined;
  const electronVersion =
    proc && typeof proc === "object" && proc.versions && typeof proc.versions === "object"
      ? Reflect.get(proc.versions, "electron")
      : undefined;
  if (typeof electronVersion === "string" && electronVersion.trim().length > 0) {
    return true;
  }

  const nav = Reflect.get(g, "navigator") as { userAgent?: unknown } | undefined;
  if (
    nav &&
    typeof nav === "object" &&
    typeof nav.userAgent === "string" &&
    nav.userAgent.includes("Electron/")
  ) {
    return true;
  }

  const loc = (
    win && typeof win === "object" ? Reflect.get(win, "location") : Reflect.get(g, "location")
  ) as { protocol?: unknown } | undefined;
  const protocol = loc && typeof loc === "object" ? Reflect.get(loc, "protocol") : undefined;
  if (typeof protocol === "string" && protocol.length > 0) {
    const normalized = protocol.toLowerCase();
    if (normalized !== "http:" && normalized !== "https:") {
      return true;
    }
  }

  return false;
}

function getCurrentBrowserOrigin(): string | null {
  const g = typeof globalThis === "object" && globalThis !== null ? globalThis : null;
  if (!g) {
    return null;
  }
  const win = Reflect.get(g, "window") as Record<string, unknown> | undefined;
  const loc = (
    win && typeof win === "object" ? Reflect.get(win, "location") : Reflect.get(g, "location")
  ) as { origin?: unknown } | undefined;
  const origin = loc && typeof loc === "object" ? Reflect.get(loc, "origin") : undefined;
  if (typeof origin === "string" && origin.length > 0 && origin !== "null") {
    return origin;
  }
  return null;
}

export interface ShouldShowOpenInBrowserButtonInput {
  readonly platformOs: string;
  readonly url: string | null | undefined;
  readonly hasConfiguredWebBaseUrl: boolean;
  readonly isDesktopShell?: boolean;
  readonly currentOrigin?: string | null;
}

/**
 * Determines whether the "Open in browser" button should be rendered:
 * - Always hidden when there is no target URL.
 * - Always shown on native mobile (iOS/Android) and desktop shells (Tauri/Electron/non-http).
 * - On regular web browsers, shown only when `webBaseUrl` is explicitly configured
 *   and points to a different origin than the current page.
 */
export function shouldShowOpenInBrowserButton(input: ShouldShowOpenInBrowserButtonInput): boolean {
  if (!input.url || !input.url.trim()) {
    return false;
  }
  const isDesktop = input.isDesktopShell ?? isDesktopAppShell();
  if (input.platformOs !== "web" || isDesktop) {
    return true;
  }
  if (!input.hasConfiguredWebBaseUrl) {
    return false;
  }
  const resolvedCurrentOrigin =
    input.currentOrigin !== undefined ? input.currentOrigin : getCurrentBrowserOrigin();
  if (!resolvedCurrentOrigin || resolvedCurrentOrigin === "null") {
    return false;
  }
  try {
    return new URL(input.url).origin !== resolvedCurrentOrigin;
  } catch {
    return false;
  }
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
 * - Rejects protocol-relative paths (`//...`) and dot path traversal segments (`.` / `..`).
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
  if (trimmed.includes("?") || trimmed.includes("#")) {
    return { ok: false, error: "query_or_hash" };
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
  const rawPath = extractRawPath(trimmed);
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
  if (
    !cleanServerId ||
    cleanServerId === "." ||
    cleanServerId === ".." ||
    hasUnsafeUrlChars(cleanServerId)
  ) {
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

  const encodedServerId = encodeURIComponent(cleanServerId);
  const query = search.toString();
  const fullUrl = `${normalizedBase}/h/${encodedServerId}/plugin/${TEAM_COLLAB_PLUGIN_ID}/surface/${cleanSurfaceId}${query ? `?${query}` : ""}`;

  // Defense-in-depth: confirm protocol, origin, credentials, and pathname cannot drift.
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
    const baseCleanPath = baseParsed.pathname.replace(/\/+$/, "");
    const expectedPathname = `${baseCleanPath}/h/${encodedServerId}/plugin/${TEAM_COLLAB_PLUGIN_ID}/surface/${cleanSurfaceId}`;
    if (finalParsed.pathname !== expectedPathname) {
      return null;
    }
    return finalParsed.toString();
  } catch {
    return null;
  }
}
