import { z } from "zod";

export const IDENTITY_COLOR_NAMES = [
  "violet",
  "sky",
  "emerald",
  "orange",
  "pink",
  "indigo",
  "teal",
  "red",
  "amber",
  "blue",
] as const;

export const SAFE_HASH_IDENTITY_COLOR_NAMES = [
  "sky",
  "teal",
  "indigo",
  "violet",
  "emerald",
  "blue",
  "pink",
] as const;

export type IdentityColorName = (typeof IDENTITY_COLOR_NAMES)[number];

export const IDENTITY_BASE_HEX: Readonly<Record<IdentityColorName, string>> = Object.freeze({
  violet: "#7a6aa8",
  sky: "#3d7ea6",
  emerald: "#388068",
  orange: "#a4673a",
  pink: "#b05c80",
  indigo: "#6a70b8",
  teal: "#368080",
  red: "#b06260",
  amber: "#8f7838",
  blue: "#5179b0",
});

export const IDENTITY_FOREGROUND_LIGHT: Readonly<Record<IdentityColorName, string>> = Object.freeze(
  {
    violet: "#6d49b5",
    sky: "#3d6985",
    emerald: "#3e6e5d",
    orange: "#845838",
    pink: "#974168",
    indigo: "#5251c2",
    teal: "#3e6d6c",
    red: "#9c4243",
    amber: "#716239",
    blue: "#39649e",
  },
);

export const IDENTITY_FOREGROUND_DARK: Readonly<Record<IdentityColorName, string>> = Object.freeze({
  violet: "#a392d5",
  sky: "#6aa6ce",
  emerald: "#6cae96",
  orange: "#cc8f64",
  pink: "#d87da3",
  indigo: "#9299d5",
  teal: "#6cacab",
  red: "#d88381",
  amber: "#b29d64",
  blue: "#7ba1d5",
});

export const MERGED_STATUS_COLOR_LIGHT = "#7347af" as const;
export const MERGED_STATUS_COLOR_DARK = "#a890d5" as const;

export const WorkspaceLabelColorEntrySchema = z.object({
  name: z.string().min(1),
  color: z.enum(IDENTITY_COLOR_NAMES),
});

export type WorkspaceLabelColorEntry = z.infer<typeof WorkspaceLabelColorEntrySchema>;

export function normalizeWorkspaceLabelKey(name: string): string {
  return name.replace(/\s+/g, " ").trim().toLowerCase();
}

export function resolveIdentityBaseColor(color: IdentityColorName): string {
  return IDENTITY_BASE_HEX[color];
}

export function resolveIdentityForeground(color: IdentityColorName, isDark: boolean): string {
  return isDark ? IDENTITY_FOREGROUND_DARK[color] : IDENTITY_FOREGROUND_LIGHT[color];
}

export function resolveIdentityTint(color: IdentityColorName): string {
  return `${IDENTITY_BASE_HEX[color]}1a`;
}

export function resolveLabelPillColors(
  color: IdentityColorName,
  isDark: boolean,
): {
  base: string;
  foreground: string;
  backgroundColor: string;
} {
  return {
    base: IDENTITY_BASE_HEX[color],
    foreground: resolveIdentityForeground(color, isDark),
    backgroundColor: resolveIdentityTint(color),
  };
}

export function resolveWorkspaceLabelColors(
  labelName: string,
  catalog: readonly WorkspaceLabelColorEntry[] | ReadonlyMap<string, IdentityColorName>,
  isDark: boolean,
): {
  color: IdentityColorName;
  foreground: string;
  backgroundColor: string;
} | null {
  const key = normalizeWorkspaceLabelKey(labelName);
  if (!key) {
    return null;
  }

  let matchedColor: IdentityColorName | null = null;
  if (catalog instanceof Map) {
    matchedColor = catalog.get(key) ?? null;
  } else if (Array.isArray(catalog)) {
    for (const entry of catalog) {
      if (entry && normalizeWorkspaceLabelKey(entry.name) === key) {
        matchedColor = entry.color;
        break;
      }
    }
  }

  if (!matchedColor) {
    return null;
  }

  return {
    color: matchedColor,
    foreground: resolveIdentityForeground(matchedColor, isDark),
    backgroundColor: resolveIdentityTint(matchedColor),
  };
}

/**
 * Resolves a label section's palette entry across hosts, checking the section's
 * own item hosts first before falling back to any connected host catalog.
 */
export function resolveSectionLabelPaletteColor(params: {
  labelName: string;
  hostIds?: Iterable<string>;
  labelColorsByHost: ReadonlyMap<string, ReadonlyMap<string, IdentityColorName>>;
  isDark: boolean;
}): {
  color: IdentityColorName;
  foreground: string;
  backgroundColor: string;
} | null {
  const { labelName, hostIds, labelColorsByHost, isDark } = params;
  if (labelColorsByHost.size === 0) {
    return null;
  }

  const checkedHosts = new Set<string>();
  if (hostIds) {
    for (const hostId of hostIds) {
      if (!hostId || checkedHosts.has(hostId)) {
        continue;
      }
      checkedHosts.add(hostId);
      const catalog = labelColorsByHost.get(hostId);
      if (!catalog) {
        continue;
      }
      const hit = resolveWorkspaceLabelColors(labelName, catalog, isDark);
      if (hit) {
        return hit;
      }
    }
  }

  for (const [hostId, catalog] of labelColorsByHost.entries()) {
    if (checkedHosts.has(hostId)) {
      continue;
    }
    const hit = resolveWorkspaceLabelColors(labelName, catalog, isDark);
    if (hit) {
      return hit;
    }
  }

  return null;
}

export function resolveMergedStatusColor(isDark: boolean): string {
  return isDark ? MERGED_STATUS_COLOR_DARK : MERGED_STATUS_COLOR_LIGHT;
}

function parseRgbChannelToken(token: string): number | null {
  const trimmed = token.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.endsWith("%")) {
    const pct = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(pct)) {
      return null;
    }
    return Math.min(1, Math.max(0, pct / 100));
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return null;
  }
  return Math.min(1, Math.max(0, num / 255));
}

function parseSurfaceRgbNormalized(
  surfaceColor: string | null | undefined,
): [number, number, number] | null {
  if (typeof surfaceColor !== "string") {
    return null;
  }
  const trimmed = surfaceColor.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    if (!/^[0-9a-fA-F]+$/.test(hex)) {
      return null;
    }
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0] + hex[0], 16) / 255;
      const g = Number.parseInt(hex[1] + hex[1], 16) / 255;
      const b = Number.parseInt(hex[2] + hex[2], 16) / 255;
      return [r, g, b];
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16) / 255;
      const g = Number.parseInt(hex.slice(2, 4), 16) / 255;
      const b = Number.parseInt(hex.slice(4, 6), 16) / 255;
      return [r, g, b];
    }
    return null;
  }

  const rgbMatch = /^rgba?\(\s*([^)]+)\s*\)$/i.exec(trimmed);
  if (!rgbMatch) {
    return null;
  }

  const body = rgbMatch[1].replace(/\s*\/\s*/, " ");
  const parts = body.includes(",") ? body.split(",") : body.split(/\s+/);
  if (parts.length < 3 || parts.length > 4) {
    return null;
  }

  const r = parseRgbChannelToken(parts[0]);
  const g = parseRgbChannelToken(parts[1]);
  const b = parseRgbChannelToken(parts[2]);
  if (r === null || g === null || b === null) {
    return null;
  }

  return [r, g, b];
}

function srgbToLinear(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

export function isDarkSurface(surfaceColor: string | null | undefined): boolean {
  const rgb = parseSurfaceRgbNormalized(surfaceColor);
  if (!rgb) {
    return true;
  }
  const [r, g, b] = rgb;
  const luminance = 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
  return luminance < 0.5;
}

export function fnv1aHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export function hashIdentityColor(key: string): IdentityColorName {
  return SAFE_HASH_IDENTITY_COLOR_NAMES[fnv1aHash(key) % SAFE_HASH_IDENTITY_COLOR_NAMES.length];
}

export function resolveHostIdentityColor(hostId: string, isDark: boolean): string {
  const colorName = hashIdentityColor(`host:${hostId}`);
  return resolveIdentityForeground(colorName, isDark);
}

export function resolveMemberIdentityColor(memberId: string, isDark: boolean): string {
  const colorName = hashIdentityColor(`member:${memberId}`);
  return resolveIdentityForeground(colorName, isDark);
}
