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

describe("client contrast guard and WCAG foreground helpers", () => {
  it("forbids bare #fff / #ffffff or white color literals across client/ except controlled constants in client/appearance.ts", () => {
    const files = [
      ...collectClientSourceFiles(path.join(pluginRoot, "client")),
      path.join(pluginRoot, "index.client.tsx"),
    ];
    const bareHexRe = /#(?:fff|ffffff)\b/i;
    const whitePropRe = /\b(?:color|backgroundColor|tintColor|borderColor)\s*:\s*["']white["']/i;
    const allowedLineRe = /^\s*const\s+CONTRAST_LIGHT_FG\s*=\s*"#ffffff";\s*$/;

    const offenders: string[] = [];
    for (const file of files) {
      const rel = path.relative(pluginRoot, file).replace(/\\/g, "/");
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (rel === "client/appearance.ts" && allowedLineRe.test(line)) {
          return;
        }
        if (bareHexRe.test(line) || whitePropRe.test(line)) {
          offenders.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
      });
    }

    expect(offenders).toEqual([]);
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
