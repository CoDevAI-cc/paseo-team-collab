// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveTeamCollabDataDir } from "../server/secret-store.js";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function resolveCanonical(targetPath: string): string {
  const absolute = path.resolve(targetPath);
  const missingSegments: string[] = [];
  let cursor = absolute;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  const base = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
  return path.join(base, ...missingSegments);
}

function isSameOrInside(candidate: string, root: string): boolean {
  const normCandidate = resolveCanonical(candidate);
  const normRoot = resolveCanonical(root);
  return normCandidate === normRoot || normCandidate.startsWith(`${normRoot}${path.sep}`);
}

function collectTestFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTestFiles(full));
    } else if (/\.test\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function stripCommentsAndStrings(source: string): string {
  const chars = source.split("");
  const mask = (start: number, end: number) => {
    for (let i = start; i < end && i < chars.length; i += 1) {
      if (chars[i] !== "\n") chars[i] = " ";
    }
  };
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      const end = source.indexOf("\n", i + 2);
      const stop = end === -1 ? source.length : end;
      mask(i, stop);
      i = stop;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      mask(i, stop);
      i = stop;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === "\\") {
          j += 2;
          continue;
        }
        if (source[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      mask(i, j);
      i = j;
      continue;
    }
    i += 1;
  }
  return chars.join("");
}

describe("vitest host env and plugin-data isolation", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("isolates resolveTeamCollabDataDir() away from the real OS user home in vitest", () => {
    const realHome = os.userInfo().homedir;
    const isolatedHome = process.env.HOME;
    expect(isolatedHome).toBeTruthy();

    const defaultDir = resolveTeamCollabDataDir();
    expect(isSameOrInside(defaultDir, realHome)).toBe(false);
    expect(isSameOrInside(defaultDir, path.join(realHome, ".paseo"))).toBe(false);
    expect(isSameOrInside(defaultDir, isolatedHome!)).toBe(true);
    expect(isSameOrInside(isolatedHome!, os.tmpdir())).toBe(true);

    // Even when PASEO_HOME is cleared, os.homedir() fallback stays inside the isolated temp HOME
    vi.stubEnv("PASEO_HOME", "");
    const fallbackDir = resolveTeamCollabDataDir();
    expect(isSameOrInside(fallbackDir, realHome)).toBe(false);
    expect(isSameOrInside(fallbackDir, isolatedHome!)).toBe(true);
    expect(resolveCanonical(fallbackDir)).toBe(
      resolveCanonical(path.join(isolatedHome!, ".paseo", "plugin-data", "team-collab")),
    );
  });

  it("ensures every contribute()/contributeServer() invocation in tests/ passes explicit dataDir", () => {
    const files = collectTestFiles(path.join(pluginRoot, "tests"));
    const violations: string[] = [];
    let scannedCallCount = 0;
    const callRe = /\bcontribute(?:Server)?\s*\(/g;

    for (const file of files) {
      const rel = path.relative(pluginRoot, file).replace(/\\/g, "/");
      if (rel === "tests/host-env-isolation.test.ts") continue;
      const content = fs.readFileSync(file, "utf8");
      const codeOnly = stripCommentsAndStrings(content);

      for (const match of codeOnly.matchAll(callRe)) {
        const start = match.index ?? 0;
        const prefix = codeOnly.slice(Math.max(0, start - 20), start);
        if (/\.\s*$/.test(prefix) || /\bfunction\s+$/.test(prefix)) {
          continue;
        }
        const openParen = codeOnly.indexOf("(", start);
        let depth = 0;
        let closeParen = -1;
        for (let i = openParen; i < codeOnly.length; i += 1) {
          const ch = codeOnly[i];
          if (ch === "(") depth += 1;
          else if (ch === ")") {
            depth -= 1;
            if (depth === 0) {
              closeParen = i;
              break;
            }
          }
        }
        scannedCallCount += 1;
        const argsCode =
          closeParen >= 0
            ? codeOnly.slice(openParen + 1, closeParen)
            : codeOnly.slice(openParen + 1, openParen + 120);
        if (!/\bdataDir\b/.test(argsCode)) {
          const line = content.slice(0, start).split("\n").length;
          const callExpr =
            closeParen >= 0
              ? content.slice(start, closeParen + 1)
              : content.slice(start, start + 120);
          violations.push(`${rel}:${line} -> ${callExpr.replace(/\s+/g, " ")}`);
        }
      }
    }

    // 合法增删 contribute 调用点时同步更新
    expect(scannedCallCount).toBeGreaterThanOrEqual(29);
    expect(violations).toEqual([]);
  });
});
