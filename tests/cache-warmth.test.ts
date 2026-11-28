import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CacheWarmthInspector } from "../server/cache-warmth.js";

describe("server/cache-warmth", () => {
  let tempRoot: string;
  let projectsDir: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-cache-warmth-"));
    projectsDir = path.join(tempRoot, "projects");
    fs.mkdirSync(projectsDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("parses exact 5m and 1h Claude cache TTL, expiring thresholds, and compact_boundary cooldown", () => {
    const nowMs = Date.parse("2026-11-28T12:00:00.000Z");
    const projectSub = path.join(projectsDir, "-repo-app");
    fs.mkdirSync(projectSub, { recursive: true });

    // 5m cache touched 4m20s ago -> 40s left -> expiring (<= 60s)
    const touched5m = new Date(nowMs - 260_000).toISOString();
    const session5mPath = path.join(projectSub, "sess_5m.jsonl");
    fs.writeFileSync(
      session5mPath,
      `${JSON.stringify({
        type: "assistant",
        timestamp: touched5m,
        message: {
          usage: {
            cache_creation: { ephemeral_5m_input_tokens: 12000 },
          },
        },
      })}\n`,
    );

    const inspector = new CacheWarmthInspector({
      claudeProjectsDirs: [projectsDir],
      now: () => nowMs,
    });

    const entry5m = inspector.inspectAgent({
      agentId: "ag_5m",
      provider: "claude",
      sessionId: "sess_5m",
      cwd: "/repo/app",
      lastActivityAt: touched5m,
    });
    expect(entry5m).toEqual({
      agentId: "ag_5m",
      provider: "claude",
      ttlMs: 300_000,
      touchedAt: touched5m,
      expiresAt: new Date(Date.parse(touched5m) + 300_000).toISOString(),
      state: "expiring",
      compacted: false,
      estimated: false,
    });

    // Append compact_boundary -> becomes cold immediately (cache invalidated by size/mtime change)
    const compactAt = new Date(nowMs - 10_000).toISOString();
    fs.appendFileSync(
      session5mPath,
      `${JSON.stringify({
        type: "system",
        subtype: "compact_boundary",
        timestamp: compactAt,
      })}\n`,
    );
    const compactedEntry = inspector.inspectAgent({
      agentId: "ag_5m",
      provider: "claude",
      sessionId: "sess_5m",
      cwd: "/repo/app",
      lastActivityAt: compactAt,
    });
    expect(compactedEntry?.compacted).toBe(true);
    expect(compactedEntry?.state).toBe("cold");

    // 1h cache touched 56m ago -> 4m left -> expiring (<= 5m threshold for 1h tier)
    const touched1h = new Date(nowMs - 56 * 60_000).toISOString();
    fs.writeFileSync(
      path.join(projectSub, "sess_1h.jsonl"),
      `${JSON.stringify({
        type: "assistant",
        timestamp: touched1h,
        message: {
          usage: {
            cache_creation: { ephemeral_1h_input_tokens: 45000 },
          },
        },
      })}\n`,
    );
    const entry1h = inspector.inspectAgent({
      agentId: "ag_1h",
      provider: "claude-custom",
      isClaudeFamily: true,
      sessionId: "sess_1h",
      cwd: "/repo/app",
      lastActivityAt: touched1h,
    });
    expect(entry1h?.ttlMs).toBe(3_600_000);
    expect(entry1h?.state).toBe("expiring");
    expect(entry1h?.estimated).toBe(false);
  });

  it("uses stepped tail reads (256KB -> 512KB -> 1MB) and refuses to follow symlinks (O_NOFOLLOW)", () => {
    const nowMs = Date.parse("2026-11-28T12:00:00.000Z");
    const projectSub = path.join(projectsDir, "-repo-big");
    fs.mkdirSync(projectSub, { recursive: true });

    // Create a file where cache_creation is ~350KB from the tail (requires stepping from 256KB to 512KB)
    const touchedAt = new Date(nowMs - 60_000).toISOString();
    const bigSessionPath = path.join(projectSub, "sess_big.jsonl");
    const fillerLine = `${JSON.stringify({ type: "progress", pad: "x".repeat(4000) })}\n`;
    const cacheLine = `${JSON.stringify({
      type: "assistant",
      timestamp: touchedAt,
      message: { usage: { cache_creation: { ephemeral_5m_input_tokens: 9000 } } },
    })}\n`;
    fs.writeFileSync(bigSessionPath, cacheLine + fillerLine.repeat(85));

    // Create a symlink session file pointing to a real jsonl outside
    const externalTarget = path.join(tempRoot, "secret-outside.jsonl");
    fs.writeFileSync(externalTarget, cacheLine);
    const symlinkPath = path.join(projectSub, "sess_symlink.jsonl");
    fs.symlinkSync(externalTarget, symlinkPath);

    const inspector = new CacheWarmthInspector({
      claudeProjectsDirs: [projectsDir],
      now: () => nowMs,
    });

    const bigEntry = inspector.inspectAgent({
      agentId: "ag_big",
      provider: "claude",
      sessionId: "sess_big",
      cwd: "/repo/big",
      lastActivityAt: touchedAt,
    });
    expect(bigEntry).not.toBeNull();
    expect(bigEntry?.state).toBe("warm");
    expect(bigEntry?.estimated).toBe(false);

    // Symlink must NOT be followed -> returns null (no cachedInputTokens fallback passed)
    const symEntry = inspector.inspectAgent({
      agentId: "ag_sym",
      provider: "claude",
      sessionId: "sess_symlink",
      cwd: "/repo/big",
      lastActivityAt: touchedAt,
    });
    expect(symEntry).toBeNull();
  });

  it("skips sessions inactive for >6h and returns 5m estimated warmth for non-Claude providers with cachedInputTokens > 0", () => {
    const nowMs = Date.parse("2026-11-28T12:00:00.000Z");
    const inspector = new CacheWarmthInspector({
      claudeProjectsDirs: [projectsDir],
      now: () => nowMs,
    });

    // Inactive > 6h -> null
    const sevenHoursAgo = new Date(nowMs - 7 * 3_600_000).toISOString();
    expect(
      inspector.inspectAgent({
        agentId: "ag_old",
        provider: "codex",
        lastActivityAt: sevenHoursAgo,
        lastTurnEndedAt: sevenHoursAgo,
        cachedInputTokens: 5000,
      }),
    ).toBeNull();

    // Active non-Claude with cachedInputTokens > 0 -> estimated 5m reference
    const twoMinAgo = new Date(nowMs - 120_000).toISOString();
    const estimated = inspector.inspectAgent({
      agentId: "ag_codex",
      provider: "codex",
      lastActivityAt: twoMinAgo,
      lastTurnEndedAt: twoMinAgo,
      cachedInputTokens: 4200,
    });
    expect(estimated).toEqual({
      agentId: "ag_codex",
      provider: "codex",
      ttlMs: 300_000,
      touchedAt: twoMinAgo,
      expiresAt: new Date(Date.parse(twoMinAgo) + 300_000).toISOString(),
      state: "warm",
      compacted: false,
      estimated: true,
    });

    // Non-Claude with 0 cachedInputTokens -> null
    expect(
      inspector.inspectAgent({
        agentId: "ag_codex_0",
        provider: "codex",
        lastActivityAt: twoMinAgo,
        lastTurnEndedAt: twoMinAgo,
        cachedInputTokens: 0,
      }),
    ).toBeNull();
  });
});
