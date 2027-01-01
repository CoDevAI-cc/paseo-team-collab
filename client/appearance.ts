import { useCallback } from "react";
import { useSettings } from "@getpaseo/plugin/client";
import {
  appearanceSettings,
  EMPTY_APPEARANCE,
  isEmptyAppearance,
  NO_APPEARANCE,
  type Appearance,
} from "../shared/appearance.js";

// Controlled WCAG contrast foreground candidates (sole exemption in client/ contrast guard).
const CONTRAST_DARK_FG = "#0f172a";
const CONTRAST_LIGHT_FG = "#ffffff";
const CONTRAST_DEEP_DARK_FG = "#020617";
const CONTRAST_BLACK_FG = "#000000";
const WCAG_AA_NORMAL_TEXT = 4.5;

type RgbTuple = readonly [number, number, number];

function parseColorChannel(token: string): number | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith("%")) {
    const pct = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(pct)) return null;
    return Math.min(255, Math.max(0, Math.round((pct / 100) * 255)));
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return null;
  return Math.min(255, Math.max(0, Math.round(num)));
}

function parseColorRgb(color: string | null | undefined): RgbTuple | null {
  if (typeof color !== "string") return null;
  const trimmed = color.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
    if (hex.length === 3 || hex.length === 4) {
      return [
        Number.parseInt(hex[0] + hex[0], 16),
        Number.parseInt(hex[1] + hex[1], 16),
        Number.parseInt(hex[2] + hex[2], 16),
      ];
    }
    if (hex.length === 6 || hex.length === 8) {
      return [
        Number.parseInt(hex.slice(0, 2), 16),
        Number.parseInt(hex.slice(2, 4), 16),
        Number.parseInt(hex.slice(4, 6), 16),
      ];
    }
    return null;
  }

  const rgbMatch = /^rgba?\(\s*([^)]+)\s*\)$/i.exec(trimmed);
  if (!rgbMatch) return null;
  const body = rgbMatch[1].replace(/\s*\/\s*/, " ");
  const parts = body.includes(",") ? body.split(",") : body.split(/\s+/);
  if (parts.length < 3 || parts.length > 4) return null;
  const r = parseColorChannel(parts[0]);
  const g = parseColorChannel(parts[1]);
  const b = parseColorChannel(parts[2]);
  if (r === null || g === null || b === null) return null;
  return [r, g, b];
}

function srgbChannelToLinear(channel255: number): number {
  const s = channel255 / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(rgb: RgbTuple): number {
  return (
    0.2126 * srgbChannelToLinear(rgb[0]) +
    0.7152 * srgbChannelToLinear(rgb[1]) +
    0.0722 * srgbChannelToLinear(rgb[2])
  );
}

function contrastRatioFromRgb(a: RgbTuple, b: RgbTuple): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const DARK_FG_RGB: RgbTuple = parseColorRgb(CONTRAST_DARK_FG)!;
const LIGHT_FG_RGB: RgbTuple = parseColorRgb(CONTRAST_LIGHT_FG)!;
const DEEP_DARK_FG_RGB: RgbTuple = parseColorRgb(CONTRAST_DEEP_DARK_FG)!;

export function computeContrastRatio(colorA: string, colorB: string): number | null {
  const rgbA = parseColorRgb(colorA);
  const rgbB = parseColorRgb(colorB);
  if (!rgbA || !rgbB) return null;
  return contrastRatioFromRgb(rgbA, rgbB);
}

export function isLightSurface(color: string | null | undefined): boolean {
  const rgb = parseColorRgb(color);
  if (!rgb) return false;
  return relativeLuminance(rgb) >= 0.5;
}

function rgbToHex(rgb: RgbTuple): string {
  const toHex = (c: number) =>
    Math.min(255, Math.max(0, Math.round(c)))
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(rgb[0])}${toHex(rgb[1])}${toHex(rgb[2])}`;
}

export function ensureContrastColor(
  color: string,
  background: string,
  minRatio: number = WCAG_AA_NORMAL_TEXT,
): string {
  const fgRgb = parseColorRgb(color);
  const bgRgb = parseColorRgb(background);
  if (!fgRgb || !bgRgb) return color;
  if (contrastRatioFromRgb(fgRgb, bgRgb) >= minRatio) {
    return color;
  }
  const targetRgb: RgbTuple =
    contrastRatioFromRgb(LIGHT_FG_RGB, bgRgb) >= contrastRatioFromRgb(DARK_FG_RGB, bgRgb)
      ? LIGHT_FG_RGB
      : DARK_FG_RGB;
  for (let step = 1; step <= 20; step += 1) {
    const t = step / 20;
    const blended: RgbTuple = [
      Math.min(255, Math.max(0, Math.round(fgRgb[0] + (targetRgb[0] - fgRgb[0]) * t))),
      Math.min(255, Math.max(0, Math.round(fgRgb[1] + (targetRgb[1] - fgRgb[1]) * t))),
      Math.min(255, Math.max(0, Math.round(fgRgb[2] + (targetRgb[2] - fgRgb[2]) * t))),
    ];
    if (contrastRatioFromRgb(blended, bgRgb) >= minRatio) {
      return rgbToHex(blended);
    }
  }
  return rgbToHex(targetRgb);
}

export function pickReadableForeground(bgHex: string, preferredForeground?: string): string {
  const bgRgb = parseColorRgb(bgHex);
  const prefRgb = preferredForeground ? parseColorRgb(preferredForeground) : null;
  if (!bgRgb) {
    return prefRgb ? preferredForeground! : CONTRAST_LIGHT_FG;
  }
  if (prefRgb && contrastRatioFromRgb(bgRgb, prefRgb) >= WCAG_AA_NORMAL_TEXT) {
    return preferredForeground!;
  }
  const darkCr = contrastRatioFromRgb(bgRgb, DARK_FG_RGB);
  const lightCr = contrastRatioFromRgb(bgRgb, LIGHT_FG_RGB);
  if (Math.max(darkCr, lightCr) >= WCAG_AA_NORMAL_TEXT) {
    return darkCr >= lightCr ? CONTRAST_DARK_FG : CONTRAST_LIGHT_FG;
  }
  if (contrastRatioFromRgb(bgRgb, DEEP_DARK_FG_RGB) >= WCAG_AA_NORMAL_TEXT) {
    return CONTRAST_DEEP_DARK_FG;
  }
  return CONTRAST_BLACK_FG;
}

export function withColorAlpha(color: string, alpha: number): string {
  const rgb = parseColorRgb(color);
  if (!rgb) return color;
  const clamped = Math.min(1, Math.max(0, alpha));
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${clamped})`;
}

export function blendOpaqueColor(base: string, tint: string, alpha: number): string {
  const baseRgb = parseColorRgb(base);
  const tintRgb = parseColorRgb(tint);
  if (!baseRgb || !tintRgb) return alpha >= 0.5 ? tint : base;
  const clamped = Math.min(1, Math.max(0, alpha));
  const mix = (idx: 0 | 1 | 2) =>
    Math.min(255, Math.max(0, Math.round(baseRgb[idx] * (1 - clamped) + tintRgb[idx] * clamped)));
  return rgbToHex([mix(0), mix(1), mix(2)]);
}

/** Host-scoped project heading appearance (shared across devices), with lookups and setters. */
export function useAppearance() {
  const state = useSettings(appearanceSettings);
  const doc = state.status === "ready" ? state.values : EMPTY_APPEARANCE;

  const projectAppearance = useCallback(
    (projectKey: string): Appearance => doc.projects[projectKey] ?? NO_APPEARANCE,
    [doc],
  );

  const setProjectAppearance = useCallback(
    (projectKey: string, value: Appearance): Promise<boolean> => {
      if (state.status !== "ready") {
        return Promise.resolve(false);
      }
      const { [projectKey]: _previous, ...rest } = state.values.projects;
      const projects = isEmptyAppearance(value) ? rest : { ...rest, [projectKey]: value };
      return state.save({ ...state.values, projects }, state.revision);
    },
    [state],
  );

  const setPinnedAppearance = useCallback(
    (value: Appearance): Promise<boolean> => {
      if (state.status !== "ready") {
        return Promise.resolve(false);
      }
      return state.save({ ...state.values, pinned: value }, state.revision);
    },
    [state],
  );

  return {
    state,
    projectAppearance,
    pinnedAppearance: doc.pinned,
    setProjectAppearance,
    setPinnedAppearance,
  };
}
