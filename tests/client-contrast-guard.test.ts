// @vitest-environment node
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  computeContrastRatio,
  pickReadableForeground,
  withColorAlpha,
} from "../client/appearance.js";
import { lightTheme, theme } from "../preview/host.js";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function collectClientSourceFiles(directory: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(directory)) {
    const fullPath = path.join(directory, name);
    if (statSync(fullPath).isDirectory()) {
      out.push(...collectClientSourceFiles(fullPath));
    } else if (/\.tsx?$/.test(name) && !name.endsWith(".d.ts")) {
      out.push(fullPath);
    }
  }
  return out;
}

const BARE_WHITE_HEX_RE = /#(?:fff[0-9a-f]?|ffffff(?:[0-9a-f]{2})?)\b/i;
const WHITE_PROP_RE = /\b(?:color|backgroundColor|tintColor|borderColor)\s*:\s*["']white["']/i;
const WHITE_JSX_PROP_RE = /\b(?:color|tintColor)\s*=\s*(?:\{\s*)?["']white["']/i;
const RGBA_WHITE_PROP_RE =
  /\b(?:color|tintColor)\s*(?::|=)\s*(?:\{\s*)?["']rgba?\(\s*255(?:\s*,\s*|\s+)255(?:\s*,\s*|\s+)255(?:\s*[,/]\s*[^)]+)?\s*\)["']/i;
const ALLOWED_LIGHT_FG_LINE_RE = /^\s*const\s+CONTRAST_LIGHT_FG\s*=\s*"#ffffff";\s*$/;

function findContrastOffenders(source: string, relPath: string): string[] {
  const offenders: string[] = [];
  const lines = source.split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (relPath === "client/appearance.ts" && ALLOWED_LIGHT_FG_LINE_RE.test(line)) {
      return;
    }
    if (
      BARE_WHITE_HEX_RE.test(line) ||
      WHITE_PROP_RE.test(line) ||
      WHITE_JSX_PROP_RE.test(line) ||
      RGBA_WHITE_PROP_RE.test(line)
    ) {
      offenders.push(`${relPath}:${idx + 1}: ${line.trim()}`);
    }
  });
  return offenders;
}

describe("client contrast guard and WCAG foreground helpers", () => {
  it("forbids bare #fff / #ffffff (with or without alpha) and white/rgba(255,255,255,...) literals across client/ except controlled constants in client/appearance.ts", () => {
    const files = [
      ...collectClientSourceFiles(path.join(pluginRoot, "client")),
      path.join(pluginRoot, "index.client.tsx"),
    ];

    const offenders: string[] = [];
    for (const file of files) {
      const rel = path.relative(pluginRoot, file).replace(/\\/g, "/");
      offenders.push(...findContrastOffenders(readFileSync(file, "utf8"), rel));
    }

    expect(offenders).toEqual([]);
  });

  it("detects white alpha hex, JSX/object white color props, and white rgb/rgba literals while exempting CONTRAST_LIGHT_FG", () => {
    const badSamples = [
      'const a = "#fff8";',
      'const b = "#FFFF";',
      'const c = "#ffffffcc";',
      '<Icon color="white" />',
      'const s = { color: "white" };',
      'const t = { color: "rgba(255, 255, 255, 0.9)" };',
      '<Icon tintColor={"rgb(255 255 255 / 0.8)"} />',
    ];
    for (const sample of badSamples) {
      expect(findContrastOffenders(sample, "client/sample.tsx"), sample).toHaveLength(1);
    }

    expect(
      findContrastOffenders('const CONTRAST_LIGHT_FG = "#ffffff";', "client/appearance.ts"),
    ).toEqual([]);
    expect(
      findContrastOffenders('const CONTRAST_LIGHT_FG = "#ffffff";', "client/other.ts"),
    ).toHaveLength(1);
  });

  it("picks WCAG >= 4.5:1 readable foreground for all dark and light preview theme solid colors", () => {
    const keys = [
      "accent",
      "primary",
      "statusSuccess",
      "statusWarning",
      "statusDanger",
      "statusInfo",
    ] as const;

    for (const activeTheme of [theme, lightTheme]) {
      const meta = activeTheme as unknown as {
        id: string;
        colors: Record<(typeof keys)[number], string>;
      };
      for (const key of keys) {
        const bg = meta.colors[key];
        const fg = pickReadableForeground(bg);
        const ratio = computeContrastRatio(bg, fg);
        expect(ratio, `${meta.id}.${key} (${bg} vs ${fg})`).not.toBeNull();
        expect(ratio!, `${meta.id}.${key} (${bg} vs ${fg})`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("supports #rgb, #rgba, #rrggbb, #rrggbbaa, rgb(), rgba(), preferredForeground, and invalid inputs", () => {
    expect(pickReadableForeground("#fff")).toBe("#0f172a");
    expect(pickReadableForeground("#fffa")).toBe("#0f172a");
    expect(pickReadableForeground("#000000ff")).toBe("#ffffff");
    expect(pickReadableForeground("rgb(255, 255, 255)")).toBe("#0f172a");
    expect(pickReadableForeground("rgba(15, 23, 42, 0.9)")).toBe("#ffffff");
    expect(pickReadableForeground("rgb(255 255 255 / 0.8)")).toBe("#0f172a");

    // Keeps preferred foreground when contrast >= 4.5, overrides when insufficient
    expect(pickReadableForeground("#0f172a", "#e2e8f0")).toBe("#e2e8f0");
    expect(pickReadableForeground("#7dd3fc", "#ffffff")).toBe("#0f172a");

    // Safe fallbacks on unparseable values
    expect(pickReadableForeground("")).toBe("#ffffff");
    expect(pickReadableForeground("transparent")).toBe("#ffffff");
    expect(pickReadableForeground("not-a-color")).toBe("#ffffff");
    expect(pickReadableForeground("#12345", "#0f172a")).toBe("#0f172a");

    // Alpha tint helper
    expect(withColorAlpha("#dc2626", 0.13)).toBe("rgba(220, 38, 38, 0.13)");
    expect(withColorAlpha("#f87171", 2)).toBe("rgba(248, 113, 113, 1)");
    expect(withColorAlpha("#f87171", -0.5)).toBe("rgba(248, 113, 113, 0)");
    expect(withColorAlpha("invalid", 0.2)).toBe("invalid");
  });
});
