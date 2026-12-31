import type { PluginTheme } from "@getpaseo/plugin";
import type {
  BotGraphTopologyBotNode,
  BotTaskIconKey,
  CommandCenterErrorCode,
} from "../shared/contracts.js";
import {
  isDarkSurface,
  resolveIdentityForeground,
  resolveIdentityTint,
  type IdentityColorName,
} from "../shared/identity-palette.js";
import { computeContrastRatio, ensureContrastColor, pickReadableForeground } from "./appearance.js";

export type CommandCenterThemeMode = "auto" | "dark" | "light";

export interface CommandCenterPalette {
  readonly isDark: boolean;
  readonly bg: string;
  readonly surface1: string;
  readonly surface2: string;
  readonly surfaceElevated: string;
  readonly border: string;
  readonly borderStrong: string;
  readonly text: string;
  readonly textSecondary: string;
  readonly textMuted: string;
  readonly accent: string;
  readonly accentSoft: string;
  readonly accentBorder: string;
  readonly accentFg: string;
  /** Four unified command-center status semantics (green=done/settled, blue=running, amber=pending/reply, red=blocked). */
  readonly ok: string;
  readonly okSoft: string;
  readonly okBorder: string;
  readonly okFg: string;
  readonly run: string;
  readonly runSoft: string;
  readonly runBorder: string;
  readonly runFg: string;
  readonly warn: string;
  readonly warnSoft: string;
  readonly warnBorder: string;
  readonly warnFg: string;
  readonly bad: string;
  readonly badSoft: string;
  readonly badBorder: string;
  readonly badFg: string;
  /** Reinforced `@jerry` visual center ring tokens (reused by PR-4 ecology/flow graphs). */
  readonly ownerRingStroke: string;
  readonly ownerRingGlow: string;
  readonly ownerRingFill: string;
}

const DARK_PALETTE_RAW: CommandCenterPalette = {
  isDark: true,
  bg: "#0e1116",
  surface1: "#151a22",
  surface2: "#1d2430",
  surfaceElevated: "#232c3b",
  border: "#2a3342",
  borderStrong: "#3d4a61",
  text: "#f1f5f9",
  textSecondary: "#cbd5e1",
  textMuted: "#94a3b8",
  accent: "#58a6ff",
  accentSoft: "rgba(88, 166, 255, 0.14)",
  accentBorder: "rgba(88, 166, 255, 0.45)",
  accentFg: "#0b1220",
  ok: "#34d399",
  okSoft: "rgba(52, 211, 153, 0.14)",
  okBorder: "rgba(52, 211, 153, 0.42)",
  okFg: "#06281c",
  run: "#60a5fa",
  runSoft: "rgba(96, 165, 250, 0.14)",
  runBorder: "rgba(96, 165, 250, 0.42)",
  runFg: "#0b1d3a",
  warn: "#fbbf24",
  warnSoft: "rgba(251, 191, 36, 0.14)",
  warnBorder: "rgba(251, 191, 36, 0.45)",
  warnFg: "#2b1d02",
  bad: "#f87171",
  badSoft: "rgba(248, 113, 113, 0.14)",
  badBorder: "rgba(248, 113, 113, 0.45)",
  badFg: "#2b0a0a",
  ownerRingStroke: "#58a6ff",
  ownerRingGlow: "rgba(88, 166, 255, 0.22)",
  ownerRingFill: "#1a2536",
};

const LIGHT_PALETTE_RAW: CommandCenterPalette = {
  isDark: false,
  bg: "#f1f4f9",
  surface1: "#fcfdff",
  surface2: "#edf1f6",
  surfaceElevated: "#e4eaf2",
  border: "#d5dde8",
  borderStrong: "#aeb9c9",
  text: "#0f172a",
  textSecondary: "#334155",
  textMuted: "#475569",
  accent: "#1d4ed8",
  accentSoft: "rgba(29, 78, 216, 0.1)",
  accentBorder: "rgba(29, 78, 216, 0.35)",
  accentFg: pickReadableForeground("#1d4ed8"),
  ok: "#046c4e",
  okSoft: "rgba(4, 108, 78, 0.1)",
  okBorder: "rgba(4, 108, 78, 0.36)",
  okFg: pickReadableForeground("#046c4e"),
  run: "#1d4ed8",
  runSoft: "rgba(29, 78, 216, 0.1)",
  runBorder: "rgba(29, 78, 216, 0.35)",
  runFg: pickReadableForeground("#1d4ed8"),
  warn: "#92400e",
  warnSoft: "rgba(180, 83, 9, 0.11)",
  warnBorder: "rgba(180, 83, 9, 0.38)",
  warnFg: pickReadableForeground("#92400e"),
  bad: "#b91c1c",
  badSoft: "rgba(185, 28, 28, 0.1)",
  badBorder: "rgba(185, 28, 28, 0.38)",
  badFg: pickReadableForeground("#b91c1c"),
  ownerRingStroke: "#1d4ed8",
  ownerRingGlow: "rgba(29, 78, 216, 0.16)",
  ownerRingFill: "#eef4ff",
};

export function resolveCommandCenterIsDark(
  hostTheme: PluginTheme,
  mode: CommandCenterThemeMode,
): boolean {
  if (mode === "dark") return true;
  if (mode === "light") return false;
  return isDarkSurface(hostTheme.colors.surface0);
}

export function buildCommandCenterPalette(isDark: boolean): CommandCenterPalette {
  const base = isDark ? DARK_PALETTE_RAW : LIGHT_PALETTE_RAW;
  const surface = base.surface1;
  const text = ensureContrastColor(base.text, surface, 4.5);
  const textSecondary = ensureContrastColor(base.textSecondary, surface, 4.5);
  const textMuted = ensureContrastColor(base.textMuted, surface, 4.5);
  const accent = ensureContrastColor(base.accent, surface, 4.5);
  const ok = ensureContrastColor(base.ok, surface, 4.5);
  const run = ensureContrastColor(base.run, surface, 4.5);
  const warn = ensureContrastColor(base.warn, surface, 4.5);
  const bad = ensureContrastColor(base.bad, surface, 4.5);
  return {
    ...base,
    text,
    textSecondary,
    textMuted,
    accent,
    accentFg: pickReadableForeground(accent, base.accentFg),
    ok,
    okFg: pickReadableForeground(ok, base.okFg),
    run,
    runFg: pickReadableForeground(run, base.runFg),
    warn,
    warnFg: pickReadableForeground(warn, base.warnFg),
    bad,
    badFg: pickReadableForeground(bad, base.badFg),
  };
}

export function buildCommandCenterCssVars(
  palette: CommandCenterPalette,
): Readonly<Record<string, string>> {
  return {
    "--cc-bg": palette.bg,
    "--cc-surface-1": palette.surface1,
    "--cc-surface-2": palette.surface2,
    "--cc-surface-elevated": palette.surfaceElevated,
    "--cc-border": palette.border,
    "--cc-border-strong": palette.borderStrong,
    "--cc-text": palette.text,
    "--cc-text-secondary": palette.textSecondary,
    "--cc-text-muted": palette.textMuted,
    "--cc-accent": palette.accent,
    "--cc-accent-soft": palette.accentSoft,
    "--cc-accent-border": palette.accentBorder,
    "--cc-accent-fg": palette.accentFg,
    "--cc-ok": palette.ok,
    "--cc-ok-soft": palette.okSoft,
    "--cc-ok-border": palette.okBorder,
    "--cc-ok-fg": palette.okFg,
    "--cc-run": palette.run,
    "--cc-run-soft": palette.runSoft,
    "--cc-run-border": palette.runBorder,
    "--cc-run-fg": palette.runFg,
    "--cc-warn": palette.warn,
    "--cc-warn-soft": palette.warnSoft,
    "--cc-warn-border": palette.warnBorder,
    "--cc-warn-fg": palette.warnFg,
    "--cc-bad": palette.bad,
    "--cc-bad-soft": palette.badSoft,
    "--cc-bad-border": palette.badBorder,
    "--cc-bad-fg": palette.badFg,
    "--cc-owner-ring": palette.ownerRingStroke,
    "--cc-owner-ring-glow": palette.ownerRingGlow,
    "--cc-owner-ring-fill": palette.ownerRingFill,
  };
}

export function buildCommandCenterThemeOverride(
  hostTheme: PluginTheme,
  palette: CommandCenterPalette,
): PluginTheme {
  return {
    ...hostTheme,
    colors: {
      ...hostTheme.colors,
      surface0: palette.bg,
      surface1: palette.surface1,
      surface2: palette.surface2,
      border: palette.border,
      foreground: palette.text,
      foregroundMuted: palette.textMuted,
      accent: palette.accent,
      accentForeground: palette.accentFg,
      statusSuccess: palette.ok,
      statusWarning: palette.warn,
      statusDanger: palette.bad,
    },
  };
}

export interface OwnerCenterRingTokens {
  readonly outerBorderColor: string;
  readonly outerBackgroundColor: string;
  readonly innerBorderColor: string;
  readonly innerBackgroundColor: string;
  readonly textColor: string;
  readonly outerBorderWidth: number;
  readonly innerBorderWidth: number;
}

/**
 * Shared visual-center ring tokens for `@jerry` owner node.
 * Exported so PR-4 ecology/layered graph views reuse the exact same ring hierarchy.
 */
export function resolveOwnerCenterRingTokens(palette: CommandCenterPalette): OwnerCenterRingTokens {
  return {
    outerBorderColor: palette.ownerRingStroke,
    outerBackgroundColor: palette.ownerRingGlow,
    innerBorderColor: palette.ownerRingStroke,
    innerBackgroundColor: palette.ownerRingFill,
    textColor: palette.text,
    outerBorderWidth: 2,
    innerBorderWidth: 2,
  };
}

export interface BotAvatarThemeAccent {
  readonly colorName: IdentityColorName;
  readonly foreground: string;
  readonly tintBackground: string;
  readonly ringBorder: string;
}

/**
 * Resolve a Bot's real registry color accent aligned with `client/bot-avatars.tsx` and `#218`.
 * Ensures foreground contrast >= 4.5:1 against the provided surface when specified.
 */
export function resolveBotAvatarThemeAccent(
  bot: Pick<BotGraphTopologyBotNode, "avatar">,
  isDark: boolean,
  surfaceBackground?: string,
): BotAvatarThemeAccent {
  const colorName: IdentityColorName = bot.avatar.color ?? "indigo";
  const rawFg = resolveIdentityForeground(colorName, isDark);
  const foreground = surfaceBackground ? ensureContrastColor(rawFg, surfaceBackground, 4.5) : rawFg;
  return {
    colorName,
    foreground,
    tintBackground: resolveIdentityTint(colorName),
    ringBorder: rawFg,
  };
}

export interface BotTaskIconMeta {
  readonly lucideName:
    | "Rocket"
    | "Bug"
    | "Shield"
    | "Layers"
    | "Cpu"
    | "Database"
    | "MessageSquare"
    | "FileText"
    | "Compass"
    | "Sparkles";
  readonly labelKey:
    | "botGraph.taskIconRocket"
    | "botGraph.taskIconBug"
    | "botGraph.taskIconShield"
    | "botGraph.taskIconLayers"
    | "botGraph.taskIconCpu"
    | "botGraph.taskIconDatabase"
    | "botGraph.taskIconMessageSquare"
    | "botGraph.taskIconFileText"
    | "botGraph.taskIconCompass"
    | "botGraph.taskIconSparkles";
}

/**
 * Allowlisted 10-icon catalog matching PR-2 `BOT_TASK_ICON_KEYS` strictly 1:1.
 * All icons render locally via Lucide `<Icon>` (zero external CDNs).
 */
export const BOT_TASK_ICON_META: Readonly<Record<BotTaskIconKey, BotTaskIconMeta>> = Object.freeze({
  rocket: { lucideName: "Rocket", labelKey: "botGraph.taskIconRocket" },
  bug: { lucideName: "Bug", labelKey: "botGraph.taskIconBug" },
  shield: { lucideName: "Shield", labelKey: "botGraph.taskIconShield" },
  layers: { lucideName: "Layers", labelKey: "botGraph.taskIconLayers" },
  cpu: { lucideName: "Cpu", labelKey: "botGraph.taskIconCpu" },
  database: { lucideName: "Database", labelKey: "botGraph.taskIconDatabase" },
  "message-square": { lucideName: "MessageSquare", labelKey: "botGraph.taskIconMessageSquare" },
  "file-text": { lucideName: "FileText", labelKey: "botGraph.taskIconFileText" },
  compass: { lucideName: "Compass", labelKey: "botGraph.taskIconCompass" },
  sparkles: { lucideName: "Sparkles", labelKey: "botGraph.taskIconSparkles" },
});

export function resolveTaskIconLucideName(
  iconKey: BotTaskIconKey | null | undefined,
): BotTaskIconMeta["lucideName"] {
  if (iconKey && Object.hasOwn(BOT_TASK_ICON_META, iconKey)) {
    return BOT_TASK_ICON_META[iconKey].lucideName;
  }
  return "Layers";
}

const KNOWN_ERROR_CODE_KEYS: Readonly<
  Record<
    CommandCenterErrorCode,
    | "botGraph.errConflictStaleVersion"
    | "botGraph.errConflictAlreadySettled"
    | "botGraph.errConflictIdempotencyMismatch"
    | "botGraph.errPermissionDenied"
    | "botGraph.errInvalidTargetBot"
    | "botGraph.errInvalidIconKey"
    | "botGraph.errNotFound"
  >
> = Object.freeze({
  CONFLICT_STALE_VERSION: "botGraph.errConflictStaleVersion",
  CONFLICT_ALREADY_SETTLED: "botGraph.errConflictAlreadySettled",
  CONFLICT_IDEMPOTENCY_MISMATCH: "botGraph.errConflictIdempotencyMismatch",
  PERMISSION_DENIED: "botGraph.errPermissionDenied",
  INVALID_TARGET_BOT: "botGraph.errInvalidTargetBot",
  INVALID_ICON_KEY: "botGraph.errInvalidIconKey",
  NOT_FOUND: "botGraph.errNotFound",
});

export function extractCommandCenterErrorCode(err: unknown): CommandCenterErrorCode | null {
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && Object.hasOwn(KNOWN_ERROR_CODE_KEYS, code)) {
      return code as CommandCenterErrorCode;
    }
    const cause = (err as { cause?: unknown }).cause;
    if (cause && typeof cause === "object") {
      const causeCode = (cause as { code?: unknown }).code;
      if (typeof causeCode === "string" && Object.hasOwn(KNOWN_ERROR_CODE_KEYS, causeCode)) {
        return causeCode as CommandCenterErrorCode;
      }
    }
  }
  const message = err instanceof Error ? err.message : String(err ?? "");
  const codes = Object.keys(KNOWN_ERROR_CODE_KEYS) as CommandCenterErrorCode[];
  const matched = codes.find((code) => message.includes(code));
  return matched ?? null;
}

export function resolveCommandCenterErrorMessageKey(err: unknown): string | null {
  const code = extractCommandCenterErrorCode(err);
  return code ? KNOWN_ERROR_CODE_KEYS[code] : null;
}

let idempotencyCounter = 0;
export function createCommandCenterIdempotencyKey(prefix: string): string {
  idempotencyCounter += 1;
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    try {
      return `${prefix}_${cryptoApi.randomUUID()}`.slice(0, 128);
    } catch {
      // Fallback to monotonic key below
    }
  }
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${ts}_${idempotencyCounter}_${rand}`.slice(0, 128);
}

function parseHexRgb(hex: string): [number, number, number] | null {
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function compositeRgbaOverHex(rgba: string, bgHex: string): string {
  const match = /^rgba\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)$/i.exec(
    rgba.trim(),
  );
  const bg = parseHexRgb(bgHex);
  if (!match || !bg) return bgHex;
  const a = Math.max(0, Math.min(1, Number(match[4])));
  const r = Math.round(Number(match[1]) * a + bg[0] * (1 - a));
  const g = Math.round(Number(match[2]) * a + bg[1] * (1 - a));
  const b = Math.round(Number(match[3]) * a + bg[2] * (1 - a));
  const toHex = (c: number) => Math.max(0, Math.min(255, c)).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/**
 * Helper for tests & runtime checks to assert WCAG contrast ratio >= 4.5:1 across all palette pairs,
 * including soft badge/button backgrounds composited over `bg`.
 */
export function auditCommandCenterPaletteContrast(
  palette: CommandCenterPalette,
): Array<{ pair: string; ratio: number }> {
  const pairs: Array<[string, string, string]> = [
    ["text/bg", palette.text, palette.bg],
    ["text/surface1", palette.text, palette.surface1],
    ["text/surface2", palette.text, palette.surface2],
    ["textSecondary/surface1", palette.textSecondary, palette.surface1],
    ["textMuted/surface1", palette.textMuted, palette.surface1],
    ["accent/surface1", palette.accent, palette.surface1],
    ["accent/accentSoft@bg", palette.accent, compositeRgbaOverHex(palette.accentSoft, palette.bg)],
    ["accentFg/accent", palette.accentFg, palette.accent],
    ["ok/surface1", palette.ok, palette.surface1],
    ["ok/okSoft@bg", palette.ok, compositeRgbaOverHex(palette.okSoft, palette.bg)],
    ["okFg/ok", palette.okFg, palette.ok],
    ["run/surface1", palette.run, palette.surface1],
    ["run/runSoft@bg", palette.run, compositeRgbaOverHex(palette.runSoft, palette.bg)],
    ["runFg/run", palette.runFg, palette.run],
    ["warn/surface1", palette.warn, palette.surface1],
    ["warn/warnSoft@bg", palette.warn, compositeRgbaOverHex(palette.warnSoft, palette.bg)],
    ["warnFg/warn", palette.warnFg, palette.warn],
    ["bad/surface1", palette.bad, palette.surface1],
    ["bad/badSoft@bg", palette.bad, compositeRgbaOverHex(palette.badSoft, palette.bg)],
    ["badFg/bad", palette.badFg, palette.bad],
  ];
  return pairs.map(([pair, fg, bg]) => ({
    pair,
    ratio: computeContrastRatio(fg, bg) ?? 0,
  }));
}
