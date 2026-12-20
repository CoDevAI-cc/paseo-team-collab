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
    const callRe = /\b(?:const|let)\s+\w+\s*=\s*contribute(?:Server)?\s*\(/g;

    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      const rel = path.relative(pluginRoot, file).replace(/\\/g, "/");
      for (const match of content.matchAll(callRe)) {
        const start = match.index ?? 0;
        const openParen = content.indexOf("(", start);
        let depth = 0;
        let closeParen = -1;
        for (let i = openParen; i < content.length; i += 1) {
          const ch = content[i];
          if (ch === "(") depth += 1;
          else if (ch === ")") {
            depth -= 1;
            if (depth === 0) {
              closeParen = i;
              break;
            }
          }
        }
        const callExpr =
          closeParen >= 0
            ? content.slice(start, closeParen + 1)
            : content.slice(start, start + 120);
        if (!/\bdataDir\b/.test(callExpr)) {
          const line = content.slice(0, start).split("\n").length;
          violations.push(`${rel}:${line} -> ${callExpr.replace(/\s+/g, " ")}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
