// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveHostRealCliBinary } from "../server/host-discovery.js";
import {
  createPrStateProber,
  probePrMergeState,
  type PrProbeExecFileFn,
} from "../server/pr-state-prober.js";
import { parseCanonicalPrUrl } from "../shared/forge-links.js";

describe("pr-state-prober", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("probes GitHub PRs (github.com and GHE) with non-interactive env and bounded timeout/buffer", async () => {
    const calls: Array<{
      file: string;
      args: readonly string[];
      env: NodeJS.ProcessEnv;
      timeout: number;
      maxBuffer: number;
    }> = [];
    const execFileFn: PrProbeExecFileFn = async (file, args, options) => {
      calls.push({ file, args, ...options });
      if (args.includes("acme/web")) {
        return {
          stdout: JSON.stringify({
            state: "MERGED",
            mergedAt: "2026-12-20T08:00:00Z",
            url: "https://github.com/acme/web/pull/42",
          }),
        };
      }
      if (args.includes("ghe.corp.io/org/svc")) {
        return {
          stdout: JSON.stringify({
            state: "OPEN",
            mergedAt: null,
            url: "https://ghe.corp.io/org/svc/pull/7",
          }),
        };
      }
      return {
        stdout: JSON.stringify({
          state: "CLOSED",
          mergedAt: null,
          url: "https://github.com/acme/closed/pull/9",
        }),
      };
    };

    const prober = createPrStateProber({
      execFileFn,
      resolveCliBinary: (name) => (name === "gh" ? "/usr/local/bin/gh" : null),
    });

    const merged = await prober(parseCanonicalPrUrl("https://github.com/acme/web/pull/42")!);
    expect(merged).toEqual({
      state: "merged",
      mergedAt: "2026-12-20T08:00:00Z",
      canonicalWebUrl: "https://github.com/acme/web/pull/42",
    });

    const openGhe = await prober(parseCanonicalPrUrl("https://ghe.corp.io/org/svc/pull/7")!);
    expect(openGhe).toEqual({
      state: "open",
      canonicalWebUrl: "https://ghe.corp.io/org/svc/pull/7",
    });

    const closed = await prober(parseCanonicalPrUrl("https://github.com/acme/closed/pull/9")!);
    expect(closed).toEqual({
      state: "closed",
      canonicalWebUrl: "https://github.com/acme/closed/pull/9",
    });

    expect(calls[0]?.file).toBe("/usr/local/bin/gh");
    expect(calls[0]?.args).toEqual([
      "pr",
      "view",
      "42",
      "--repo",
      "acme/web",
      "--json",
      "state,mergedAt,url",
    ]);
    expect(calls[1]?.args).toEqual([
      "pr",
      "view",
      "7",
      "--repo",
      "ghe.corp.io/org/svc",
      "--json",
      "state,mergedAt,url",
    ]);
    for (const call of calls) {
      expect(call.env.GIT_TERMINAL_PROMPT).toBe("0");
      expect(call.env.GH_PROMPT_DISABLED).toBe("1");
      expect(call.timeout).toBe(10_000);
      expect(call.maxBuffer).toBe(256 * 1024);
    }
  });

  it("distinguishes Gitea merged:true vs merged:false closed states and fails closed on ambiguity", async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const responses = [
      { state: "closed", merged: true, merged_at: "2026-12-20T09:15:00Z" },
      { state: "open", merged: false, merged_at: null },
      { state: "closed", merged: false, merged_at: null },
      { state: "closed" },
    ];
    let idx = 0;
    const execFileFn: PrProbeExecFileFn = async (file, args) => {
      calls.push({ file, args });
      const payload = responses[idx]!;
      idx += 1;
      return { stdout: JSON.stringify(payload) };
    };

    const prober = createPrStateProber({
      execFileFn,
      resolveCliBinary: (name) => (name === "gt" ? "/opt/homebrew/bin/gt" : null),
    });
    const pr = parseCanonicalPrUrl("https://gitea.corp.io/team/repo/pulls/12")!;

    expect(await prober(pr)).toEqual({
      state: "merged",
      mergedAt: "2026-12-20T09:15:00Z",
      canonicalWebUrl: pr.canonicalWebUrl,
    });
    expect(await prober(pr)).toEqual({
      state: "open",
      canonicalWebUrl: pr.canonicalWebUrl,
    });
    expect(await prober(pr)).toEqual({
      state: "closed",
      canonicalWebUrl: pr.canonicalWebUrl,
    });
    const ambiguous = await prober(pr);
    expect(ambiguous.state).toBe("unknown");

    expect(calls[0]).toEqual({
      file: "/opt/homebrew/bin/gt",
      args: [
        "pr",
        "view",
        "12",
        "--repo",
        "gitea.corp.io/team/repo",
        "--json",
        "state,merged,merged_at,url",
        "--no-input",
      ],
    });
  });

  it("fails closed for GitLab, CLI errors, timeouts, missing binaries, invalid JSON, and unsafe args", async () => {
    const execSpy = vi.fn<PrProbeExecFileFn>();

    // GitLab never invokes CLI
    const gitlabRes = await probePrMergeState("https://gitlab.com/org/proj/-/merge_requests/5", {
      execFileFn: execSpy,
      resolveCliBinary: () => "/usr/local/bin/gh",
    });
    expect(gitlabRes.state).toBe("unknown");
    expect(execSpy).not.toHaveBeenCalled();

    // Missing binary
    const missingBin = await probePrMergeState("https://github.com/acme/web/pull/1", {
      execFileFn: execSpy,
      resolveCliBinary: () => null,
    });
    expect(missingBin.state).toBe("unknown");
    expect(execSpy).not.toHaveBeenCalled();

    // Leading dash / injection defense
    const unsafeHost = await probePrMergeState(
      {
        forgeKind: "github",
        host: "-evil.com",
        owner: "acme",
        repo: "web",
        repoPath: "acme/web",
        number: 1,
        canonicalWebUrl: "https://-evil.com/acme/web/pull/1",
        canonicalKey: "-evil.com:acme/web#1",
      },
      {
        execFileFn: execSpy,
        resolveCliBinary: () => "/usr/local/bin/gh",
      },
    );
    expect(unsafeHost.state).toBe("unknown");
    expect(execSpy).not.toHaveBeenCalled();

    const unsafeRepo = await probePrMergeState(
      {
        forgeKind: "github",
        host: "github.com",
        owner: "--flag",
        repo: "web",
        repoPath: "--flag/web",
        number: 1,
        canonicalWebUrl: "https://github.com/--flag/web/pull/1",
        canonicalKey: "github.com:--flag/web#1",
      },
      {
        execFileFn: execSpy,
        resolveCliBinary: () => "/usr/local/bin/gh",
      },
    );
    expect(unsafeRepo.state).toBe("unknown");
    expect(execSpy).not.toHaveBeenCalled();

    // Invalid JSON
    const badJson = await probePrMergeState("https://github.com/acme/web/pull/2", {
      execFileFn: async () => ({ stdout: "not-json" }),
      resolveCliBinary: () => "/usr/local/bin/gh",
    });
    expect(badJson.state).toBe("unknown");

    // Timeout / non-zero exit with secret redaction
    const failed = await probePrMergeState("https://github.com/acme/web/pull/3", {
      execFileFn: async () => {
        throw new Error("ETIMEDOUT with token ghp_1234567890abcdefghij1234567890abcdef");
      },
      resolveCliBinary: () => "/usr/local/bin/gh",
    });
    expect(failed.state).toBe("unknown");
    if (failed.state === "unknown") {
      expect(failed.error).not.toContain("ghp_1234567890abcdefghij1234567890abcdef");
    }
  });

  it("skips plugin shim directories when resolving real gh/gt binaries", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tc-cli-bin-"));
    tempDirs.push(root);

    const dataDir = path.join(root, "data");
    const customShimDir = path.join(dataDir, "shims");
    const pluginShimDir = path.join(root, "plugin-data", "team-collab", "shims");
    const realDir = path.join(root, "real-bin");
    for (const dir of [customShimDir, pluginShimDir, realDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const writeExec = (dir: string, name: string) => {
      const fullPath = path.join(dir, name);
      fs.writeFileSync(fullPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      return fullPath;
    };

    writeExec(customShimDir, "gh");
    writeExec(pluginShimDir, "gh");
    const realGh = writeExec(realDir, "gh");

    const resolved = resolveHostRealCliBinary("gh", {
      excludeDataDir: dataDir,
      pathEnv: [customShimDir, pluginShimDir, realDir].join(path.delimiter),
    });
    expect(resolved).toBe(realGh);
  });
});
