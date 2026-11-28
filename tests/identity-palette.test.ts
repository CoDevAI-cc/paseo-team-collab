import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LabelColorsReader } from "../server/label-colors.js";
import {
  hashIdentityColor,
  IDENTITY_BASE_HEX,
  IDENTITY_COLOR_NAMES,
  IDENTITY_FOREGROUND_DARK,
  IDENTITY_FOREGROUND_LIGHT,
  isDarkSurface,
  resolveHostIdentityColor,
  resolveIdentityTint,
  resolveLabelPillColors,
  resolveMemberIdentityColor,
  resolveMergedStatusColor,
  resolveWorkspaceLabelColors,
  SAFE_HASH_IDENTITY_COLOR_NAMES,
  WorkspaceLabelColorEntrySchema,
} from "../shared/identity-palette.js";

function wcagContrastRatio(hexA: string, hexB: string): number {
  const lum = (hex: string): number => {
    const clean = hex.replace(/^#/, "");
    const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
    const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
    const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
    const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  };
  const l1 = lum(hexA);
  const l2 = lum(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("shared/identity-palette & server/label-colors", () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-palette-"));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("matches Paseo's 10-color identity palette, 10% alpha pill tints, statusMerged tokens, and >= 4.5:1 WCAG AA contrast", () => {
    expect(IDENTITY_COLOR_NAMES).toEqual([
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
    ]);

    expect(IDENTITY_BASE_HEX).toEqual({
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

    expect(resolveMergedStatusColor(false)).toBe("#7347af");
    expect(resolveMergedStatusColor(true)).toBe("#a890d5");
    expect(wcagContrastRatio(resolveMergedStatusColor(false), "#fafafa")).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(wcagContrastRatio(resolveMergedStatusColor(true), "#18181b")).toBeGreaterThanOrEqual(
      4.5,
    );

    for (const color of IDENTITY_COLOR_NAMES) {
      expect(resolveIdentityTint(color)).toBe(`${IDENTITY_BASE_HEX[color]}1a`);

      const lightPill = resolveLabelPillColors(color, false);
      expect(lightPill.foreground).toBe(IDENTITY_FOREGROUND_LIGHT[color]);
      expect(lightPill.backgroundColor).toBe(`${IDENTITY_BASE_HEX[color]}1a`);
      expect(wcagContrastRatio(lightPill.foreground, "#fafafa")).toBeGreaterThanOrEqual(4.5);

      const darkPill = resolveLabelPillColors(color, true);
      expect(darkPill.foreground).toBe(IDENTITY_FOREGROUND_DARK[color]);
      expect(darkPill.backgroundColor).toBe(`${IDENTITY_BASE_HEX[color]}1a`);
      expect(wcagContrastRatio(darkPill.foreground, "#18181b")).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("parses hex and rgb/rgba surface colors accurately in isDarkSurface and defaults safely to true on malformed inputs", () => {
    expect(isDarkSurface("#09090b")).toBe(true);
    expect(isDarkSurface("#18181bff")).toBe(true);
    expect(isDarkSurface("#111")).toBe(true);
    expect(isDarkSurface("#111f")).toBe(true);
    expect(isDarkSurface("rgb(24, 24, 27)")).toBe(true);
    expect(isDarkSurface("rgba(18, 18, 20, 0.95)")).toBe(true);

    expect(isDarkSurface("#ffffff")).toBe(false);
    expect(isDarkSurface("#fff")).toBe(false);
    expect(isDarkSurface("#fafafaff")).toBe(false);
    expect(isDarkSurface("#fffa")).toBe(false);
    expect(isDarkSurface("rgb(250, 250, 250)")).toBe(false);
    expect(isDarkSurface("rgba(244, 244, 245, 1)")).toBe(false);

    // Unparseable or empty inputs safely fall back to dark (true)
    expect(isDarkSurface(null)).toBe(true);
    expect(isDarkSurface(undefined)).toBe(true);
    expect(isDarkSurface("")).toBe(true);
    expect(isDarkSurface("not-a-color")).toBe(true);
    expect(isDarkSurface("var(--surface-0)")).toBe(true);
  });

  it("deterministically hashes host and member IDs via FNV-1a into safe non-alert colors and resolves case-insensitive workspace label colors", () => {
    expect(SAFE_HASH_IDENTITY_COLOR_NAMES).toEqual([
      "sky",
      "teal",
      "indigo",
      "violet",
      "emerald",
      "blue",
      "pink",
    ]);

    const alertColors = new Set(["red", "amber", "orange"]);
    const alertForegroundsDark = new Set([
      IDENTITY_FOREGROUND_DARK.red,
      IDENTITY_FOREGROUND_DARK.amber,
      IDENTITY_FOREGROUND_DARK.orange,
    ]);
    const alertForegroundsLight = new Set([
      IDENTITY_FOREGROUND_LIGHT.red,
      IDENTITY_FOREGROUND_LIGHT.amber,
      IDENTITY_FOREGROUND_LIGHT.orange,
    ]);

    const sampleKeys = [
      "jerry",
      "alice",
      "bob",
      "charlie",
      "dana",
      "system-bot",
      "m4",
      "nuc1",
      "nuc2",
      "srv_local",
      "hub-dev",
      ...Array.from({ length: 300 }, (_, i) => `key-${i}`),
    ];

    for (const key of sampleKeys) {
      const hostColor = hashIdentityColor(`host:${key}`);
      expect(SAFE_HASH_IDENTITY_COLOR_NAMES).toContain(hostColor);
      expect(alertColors.has(hostColor)).toBe(false);
      expect(alertForegroundsDark.has(resolveHostIdentityColor(key, true))).toBe(false);
      expect(alertForegroundsLight.has(resolveHostIdentityColor(key, false))).toBe(false);

      const memberColor = hashIdentityColor(`member:${key}`);
      expect(SAFE_HASH_IDENTITY_COLOR_NAMES).toContain(memberColor);
      expect(alertColors.has(memberColor)).toBe(false);
      expect(alertForegroundsDark.has(resolveMemberIdentityColor(key, true))).toBe(false);
      expect(alertForegroundsLight.has(resolveMemberIdentityColor(key, false))).toBe(false);
    }

    const hostColorName = hashIdentityColor("host:m4");
    expect(SAFE_HASH_IDENTITY_COLOR_NAMES).toContain(hostColorName);
    expect(resolveHostIdentityColor("m4", true)).toBe(IDENTITY_FOREGROUND_DARK[hostColorName]);
    expect(resolveHostIdentityColor("m4", false)).toBe(IDENTITY_FOREGROUND_LIGHT[hostColorName]);
    // Repeated calls never drift
    expect(resolveHostIdentityColor("m4", true)).toBe(resolveHostIdentityColor("m4", true));

    const memberColorName = hashIdentityColor("member:jerry");
    expect(SAFE_HASH_IDENTITY_COLOR_NAMES).toContain(memberColorName);
    expect(resolveMemberIdentityColor("jerry", true)).toBe(
      IDENTITY_FOREGROUND_DARK[memberColorName],
    );
    expect(resolveMemberIdentityColor("jerry", false)).toBe(
      IDENTITY_FOREGROUND_LIGHT[memberColorName],
    );

    const parsedEntry = WorkspaceLabelColorEntrySchema.parse({ name: "team:fe", color: "emerald" });
    expect(parsedEntry).toEqual({ name: "team:fe", color: "emerald" });
    expect(WorkspaceLabelColorEntrySchema.safeParse({ name: "", color: "emerald" }).success).toBe(
      false,
    );
    expect(
      WorkspaceLabelColorEntrySchema.safeParse({ name: "urgent", color: "chartreuse" }).success,
    ).toBe(false);

    const catalog = [
      { name: "Team:FE", color: "sky" as const },
      { name: "🔥 Urgent", color: "red" as const },
    ];
    expect(resolveWorkspaceLabelColors("  team:fe ", catalog, true)).toEqual({
      color: "sky",
      foreground: IDENTITY_FOREGROUND_DARK.sky,
      backgroundColor: `${IDENTITY_BASE_HEX.sky}1a`,
    });
    expect(resolveWorkspaceLabelColors("unknown", catalog, true)).toBeNull();
  });

  it("reads <paseoHome>/projects/workspace-labels.json via dataDir ../.. or explicit paseoHome, caches by mtimeMs + size, and tolerates ENOENT/malformed JSON", () => {
    const pluginDataDir = path.join(tempRoot, "plugin-data", "team-collab");
    fs.mkdirSync(pluginDataDir, { recursive: true });

    const reader = new LabelColorsReader({ dataDir: pluginDataDir });
    expect(reader.filePath).toBe(path.join(tempRoot, "projects", "workspace-labels.json"));

    // Missing file returns [] without throwing
    expect(reader.read()).toEqual([]);

    const labelsPath = path.join(tempRoot, "projects", "workspace-labels.json");
    fs.mkdirSync(path.dirname(labelsPath), { recursive: true });
    fs.writeFileSync(
      labelsPath,
      JSON.stringify([
        { name: "WT", color: "teal" },
        { name: "invalid-color", color: "neon-green" },
        { name: "urgent", color: "red" },
      ]),
      "utf8",
    );

    const readSpy = vi.spyOn(fs, "readFileSync");
    const first = reader.read();
    expect(first).toEqual([
      { name: "WT", color: "teal" },
      { name: "urgent", color: "red" },
    ]);
    expect(readSpy).toHaveBeenCalledTimes(1);

    // Unchanged mtimeMs + size hits cache without calling readFileSync again
    const second = reader.read();
    expect(second).toEqual(first);
    expect(readSpy).toHaveBeenCalledTimes(1);

    // Updating file content (different size/mtime) refreshes cache immediately
    const futureTime = new Date(Date.now() + 5_000);
    fs.writeFileSync(labelsPath, JSON.stringify([{ name: "backend", color: "indigo" }]), "utf8");
    fs.utimesSync(labelsPath, futureTime, futureTime);

    expect(reader.read()).toEqual([{ name: "backend", color: "indigo" }]);
    expect(readSpy).toHaveBeenCalledTimes(2);

    // Malformed JSON returns [] gracefully without throwing
    const futureTime2 = new Date(Date.now() + 10_000);
    fs.writeFileSync(labelsPath, "{not-valid-json", "utf8");
    fs.utimesSync(labelsPath, futureTime2, futureTime2);
    expect(reader.read()).toEqual([]);

    // Explicit paseoHome overrides dataDir
    const customHome = path.join(tempRoot, "custom-paseo-home");
    fs.mkdirSync(path.join(customHome, "projects"), { recursive: true });
    fs.writeFileSync(
      path.join(customHome, "projects", "workspace-labels.json"),
      JSON.stringify([{ name: "custom", color: "violet" }]),
      "utf8",
    );
    const explicitReader = new LabelColorsReader({
      paseoHome: customHome,
      dataDir: pluginDataDir,
    });
    expect(explicitReader.read()).toEqual([{ name: "custom", color: "violet" }]);
  });
});
