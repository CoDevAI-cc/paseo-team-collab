import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type {
  PluginHookContext,
  PluginHookPayload,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";
import {
  applyGiteaShimToEnv,
  AttributionGuard,
  stripGiteaAndCredEnv,
  TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY,
} from "../server/attribution-guard.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import { GitConfigurator } from "../server/git-configurator.js";
import { createGiteaLeaseVerifier, GiteaUdsServer } from "../server/gitea-uds-server.js";
import { HubLeaseBroker } from "../server/hub-lease-broker.js";
import { ModelRouter } from "../server/model-router.js";
import { ProviderCircuitBreaker, RoutingFailoverManager } from "../server/routing-failover.js";
import { SecretStore } from "../server/secret-store.js";
import {
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_BOT_SCOPE_META_KEY,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
} from "../shared/bots.js";
import { TEAM_COLLAB_OWNER_META_KEY, type TeamCollabPolicies } from "../shared/contracts.js";
import { cloneDefaultHostModelRoutingSettings } from "../shared/model-routing.js";

function git(
  cwd: string,
  args: string[],
  options?: { input?: string; env?: Record<string, string | undefined> },
): string {
  return execFileSync("git", args, {
    cwd,
    input: options?.input,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      ...options?.env,
    },
  }).trim();
}

function runProcessAsync(
  command: string,
  args: string[],
  options: {
    cwd: string;
    input?: string;
    env?: Record<string, string | undefined>;
  },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        ...options.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => outChunks.push(c));
    child.stderr.on("data", (c: Buffer) => errChunks.push(c));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        status: code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
    if (options.input !== undefined) {
      child.stdin.end(options.input);
    } else {
      child.stdin.end();
    }
  });
}

async function gitAsync(
  cwd: string,
  args: string[],
  options?: { input?: string; env?: Record<string, string | undefined> },
): Promise<string> {
  const res = await runProcessAsync("git", args, {
    cwd,
    input: options?.input,
    env: options?.env,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${res.stderr}`);
  }
  return res.stdout.trim();
}
function walkFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function makeGitSmartHttpPacket(service: string): Buffer {
  const header = `# service=${service}\n`;
  const lenHex = (header.length + 4).toString(16).padStart(4, "0");
  return Buffer.from(`${lenHex}${header}0000`, "utf8");
}

/**
 * Minimal real Git Smart HTTP server backed by `git upload-pack --stateless-rpc`
 * and `git receive-pack --stateless-rpc` requiring HTTP Basic Auth.
 */
async function startMockGitSmartHttpServer(params: {
  bareRepoDir: string;
  expectedRepoPath: string;
  isTokenValid: (username: string, password: string) => boolean;
}): Promise<{
  origin: string;
  hostWithPort: string;
  seenAuthHeaders: Array<{ path: string; username: string; password: string }>;
  close: () => Promise<void>;
}> {
  const seenAuthHeaders: Array<{ path: string; username: string; password: string }> = [];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Basic ")) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="MockGitea"' });
      res.end("Unauthorized");
      return;
    }

    const decoded = Buffer.from(authHeader.slice("Basic ".length), "base64").toString("utf8");
    const colonIdx = decoded.indexOf(":");
    const username = colonIdx >= 0 ? decoded.slice(0, colonIdx) : decoded;
    const password = colonIdx >= 0 ? decoded.slice(colonIdx + 1) : "";

    seenAuthHeaders.push({ path: url.pathname, username, password });
    if (!params.isTokenValid(username, password)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    const prefix = `/${params.expectedRepoPath}`;
    if (!url.pathname.startsWith(prefix)) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    const suffix = url.pathname.slice(prefix.length);

    if (req.method === "GET" && suffix === "/info/refs") {
      const service = url.searchParams.get("service");
      if (service !== "git-upload-pack" && service !== "git-receive-pack") {
        res.writeHead(400);
        res.end("Unsupported service");
        return;
      }
      const subcmd = service === "git-upload-pack" ? "upload-pack" : "receive-pack";
      const child = spawn("git", [
        subcmd,
        "--stateless-rpc",
        "--advertise-refs",
        params.bareRepoDir,
      ]);
      const chunks: Buffer[] = [];
      child.stdout.on("data", (c: Buffer) => chunks.push(c));
      child.on("close", (code) => {
        if (code !== 0) {
          res.writeHead(500);
          res.end("git error");
          return;
        }
        const body = Buffer.concat([makeGitSmartHttpPacket(service), ...chunks]);
        res.writeHead(200, {
          "Content-Type": `application/x-${service}-advertisement`,
          "Cache-Control": "no-cache",
        });
        res.end(body);
      });
      return;
    }

    if (
      req.method === "POST" &&
      (suffix === "/git-upload-pack" || suffix === "/git-receive-pack")
    ) {
      const service = suffix.slice(1);
      const subcmd = service === "git-upload-pack" ? "upload-pack" : "receive-pack";
      const reqChunks: Buffer[] = [];
      req.on("data", (c: Buffer) => reqChunks.push(c));
      req.on("end", () => {
        const child = spawn("git", [subcmd, "--stateless-rpc", params.bareRepoDir]);
        const outChunks: Buffer[] = [];
        child.stdout.on("data", (c: Buffer) => outChunks.push(c));
        child.on("close", (code) => {
          if (code !== 0) {
            res.writeHead(500);
            res.end("git rpc failed");
            return;
          }
          res.writeHead(200, {
            "Content-Type": `application/x-${service}-result`,
            "Cache-Control": "no-cache",
          });
          res.end(Buffer.concat(outChunks));
        });
        child.stdin.end(Buffer.concat(reqChunks));
      });
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  const hostWithPort = `127.0.0.1:${addr.port}`;
  return {
    origin: `http://${hostWithPort}`,
    hostWithPort,
    seenAuthHeaders,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("Gitea L2 UDS Helper, gt/tea Shim, Dual agent.open.before & PR-1 LOW Hardening E2E", () => {
  let tmpRoot: string;
  let dataDir: string;
  let fakeHome: string;
  let secretStore: SecretStore;
  let policies: TeamCollabPolicies;
  const disposables: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tc-l2-"));
    dataDir = path.join(tmpRoot, "data");
    fakeHome = path.join(tmpRoot, "home");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    secretStore = new SecretStore({ dataDir, hostTeaConfigPaths: [], hostGtConfigDirs: [] });
    policies = {
      enforceWorktreeOnCreate: true,
      blockUnclaimedGitCommitPush: true,
      allowSharedLocalCheckoutCommit: false,
      retentionDays: 90,
    };

    secretStore.upsertMember({
      id: "alice",
      name: "Alice Chen",
      email: "alice@ezcloud.cc",
      hubUserId: 42,
      enabled: true,
    });
    secretStore.upsertMember({
      id: "jerry",
      name: "Jerry Wu",
      email: "jerry@ezcloud.cc",
      hubUserId: 7,
      enabled: true,
    });
  });

  afterEach(async () => {
    while (disposables.length > 0) {
      const fn = disposables.pop()!;
      await fn();
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("executes real git push + git credential fill over HTTP via UDS helper with useHttpPath, single-use redemption (zero caching), expiry revocation, and zero plaintext on disk", async () => {
    const bareRepo = path.join(tmpRoot, "remote-bare.git");
    const mainRepo = path.join(tmpRoot, "main-repo");
    const wtDir = path.join(tmpRoot, "wt-alice");
    fs.mkdirSync(bareRepo, { recursive: true });
    fs.mkdirSync(mainRepo, { recursive: true });

    git(bareRepo, ["init", "--bare", "-b", "main"]);
    git(mainRepo, ["init", "-b", "main"]);
    git(mainRepo, ["config", "user.name", "Init"]);
    git(mainRepo, ["config", "user.email", "init@ezcloud.cc"]);
    fs.writeFileSync(path.join(mainRepo, "README.md"), "# initial\n", "utf8");
    git(mainRepo, ["add", "README.md"]);
    git(mainRepo, ["commit", "-m", "initial"]);
    git(mainRepo, ["remote", "add", "bare", bareRepo]);
    git(mainRepo, ["push", "bare", "main"]);
    git(mainRepo, ["worktree", "add", "-b", "feat/e2e", wtDir]);

    let nowMs = Date.parse("2026-12-24T10:00:00.000Z");
    const expiresAtIso = new Date(nowMs + 4 * 3600 * 1000).toISOString();
    const redeemedTokens: string[] = [];
    const redeemOps: Array<{ repoSlug: string; operation: string }> = [];

    const gitHttpServer = await startMockGitSmartHttpServer({
      bareRepoDir: bareRepo,
      expectedRepoPath: "team/demo.git",
      isTokenValid: (username, password) =>
        username === "alice_gitea" && redeemedTokens.includes(password),
    });
    disposables.push(() => gitHttpServer.close());

    const remoteHttpUrl = `${gitHttpServer.origin}/team/demo.git`;
    git(mainRepo, ["remote", "add", "origin", remoteHttpUrl]);

    const hubUrl = "https://hub.ezcloud.test";
    const broker = new HubLeaseBroker({
      now: () => nowMs,
      loadCredentials: () => ({
        ok: true,
        hub: {
          hubUrl,
          envId: 101,
          envSlug: "e2e-env",
          envCredential: "cdah_env_test_secret_1234",
        },
      }),
      fetchImpl: (async (url, init) => {
        const urlStr = String(url);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              status: "issued",
              lease_id: "lease_git_1",
              approval_id: "appr_git_1",
              redeem_token: "rtok_mem_only_1",
              expires_at: expiresAtIso,
              repo_scopes: ["team/demo"],
              expires_at_scope: "lease_advisory",
              forge_enforced_expiry: false,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (urlStr.endsWith("/lease_git_1/redeem") && init?.method === "POST") {
          const seq = redeemedTokens.length + 1;
          const token = `gitea_ephemeral_pat_${seq}`;
          redeemedTokens.push(token);
          redeemOps.push({ repoSlug: body.repo_slug, operation: body.operation });
          return new Response(
            JSON.stringify({
              username: "alice_gitea",
              token,
              expires_at: expiresAtIso,
              expires_at_scope: "lease_advisory",
              forge_enforced_expiry: false,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      }) as typeof fetch,
    });
    disposables.push(() => broker.dispose());

    const configurator = new GitConfigurator({
      secretStore,
      hostTeaConfigPaths: [],
      hostGtConfigDirs: [],
      giteaStrictHosts: ["127.0.0.1"],
    });

    const udsServer = new GiteaUdsServer({
      dataDir,
      hubLeaseBroker: broker,
      getRoster: () => secretStore.getEffectiveRoster([]),
      giteaStrictHosts: ["127.0.0.1"],
      getHubUrl: () => hubUrl,
      now: () => nowMs,
    });
    const sockPath = await udsServer.start();
    disposables.push(() => udsServer.dispose());

    // Socket file permissions strictly 0600
    expect(fs.statSync(sockPath).mode & 0o777).toBe(0o600);

    const guard = new AttributionGuard({
      secretStore,
      gitConfigurator: configurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
      giteaStrictHosts: ["127.0.0.1"],
      hubLeaseBroker: broker,
      giteaUdsServer: udsServer,
      giteaLeaseVerifier: createGiteaLeaseVerifier({
        hubLeaseBroker: broker,
        getSessionByAgentId: (id) => udsServer.getSessionByAgentId(id),
        giteaStrictHosts: ["127.0.0.1"],
        getHubUrl: () => hubUrl,
        now: () => nowMs,
      }),
      getHostId: () => "host-e2e",
      getHubUrl: () => hubUrl,
    });

    const alice = secretStore.getEffectiveRoster([]).find((m) => m.id === "alice")!;
    const applyRes = await configurator.applyOwnerToWorktree(wtDir, alice, null);
    expect(applyRes.applied).toBe(true);
    expect(applyRes.credentialScriptPath).toBe(path.join(dataDir, "bin", "git-cred-uds.mjs"));

    // useHttpPath=true is configured in worktree config
    expect(
      git(wtDir, [
        "config",
        "--worktree",
        "--get",
        `credential.${gitHttpServer.origin}.useHttpPath`,
      ]),
    ).toBe("true");

    // Open normal workspace session via AttributionGuard.handleAgentOpenBefore
    const openReq: PluginSessionOpenRequest = {
      agentId: "ag_e2e_alice",
      workspaceId: "ws_e2e_alice",
      provider: "codex",
      cwd: wtDir,
      reason: "create",
      purpose: "interactive",
      title: "E2E Gitea Session",
      background: false,
      labels: {},
      metadata: {
        [TEAM_COLLAB_OWNER_META_KEY]: {
          id: "alice",
          name: "Alice Chen",
          email: "alice@ezcloud.cc",
          kind: "member",
          assignedAt: "2026-12-24T10:00:00.000Z",
        },
      } as unknown as Record<string, string>,
      tools: [],
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        GITEA_TOKEN: "stale_host_token_must_be_stripped",
        GITEA_INSTANCE_URL: "https://stale.invalid",
        GIT_SSH_COMMAND: "ssh -i /stale/key",
        TEAM_COLLAB_CRED_IPC_TOKEN: "stale_ipc",
      },
      mcpServers: {},
    };
    const dummyCtx: PluginHookContext = {
      signal: new AbortController().signal,
      paseo: {} as unknown as PluginHookContext["paseo"],
    };

    const opened = await guard.handleAgentOpenBefore({ request: openReq }, dummyCtx);
    expect(opened?.env.GITEA_TOKEN).toBeUndefined();
    expect(opened?.env.GITEA_INSTANCE_URL).toBeUndefined();
    expect(opened?.env.GITEA_CLI_CONFIG_DIR).toBeUndefined();
    expect(opened?.env.GIT_SSH_COMMAND).toBeUndefined();
    expect(opened?.env.TEAM_COLLAB_CRED_SOCK).toBe(sockPath);
    expect(opened?.env.TEAM_COLLAB_CRED_IPC_TOKEN).toBeTruthy();
    expect(opened?.env.TEAM_COLLAB_CRED_IPC_TOKEN).not.toBe("stale_ipc");
    expect(opened?.env.PATH.startsWith(path.join(dataDir, "shims", "alice"))).toBe(true);

    // 1. Real `git credential fill` passes `path=team/demo.git` -> redeems token #1
    const fill1 = await gitAsync(wtDir, ["credential", "fill"], {
      input: `protocol=http\nhost=${gitHttpServer.hostWithPort}\npath=team/demo.git\n\n`,
      env: { HOME: fakeHome, ...opened!.env },
    });
    expect(fill1).toContain("username=alice_gitea");
    expect(fill1).toContain("password=gitea_ephemeral_pat_1");

    // 2. Real `git commit` + `git push origin feat/e2e` over HTTP triggers fresh redeem (token #2) with zero caching
    fs.writeFileSync(path.join(wtDir, "feature.txt"), "hello l2\n", "utf8");
    await gitAsync(wtDir, ["add", "feature.txt"], { env: { HOME: fakeHome, ...opened!.env } });
    await gitAsync(wtDir, ["commit", "-m", "feat: test l2 push"], {
      env: { HOME: fakeHome, ...opened!.env },
    });
    await gitAsync(wtDir, ["push", "origin", "feat/e2e"], {
      env: { HOME: fakeHome, ...opened!.env },
    });

    expect(git(bareRepo, ["branch", "--list", "feat/e2e"])).toContain("feat/e2e");
    expect(redeemedTokens.length).toBeGreaterThanOrEqual(2);
    expect(
      redeemOps.every((op) => op.repoSlug === "team/demo" && op.operation === "git_http"),
    ).toBe(true);
    expect(gitHttpServer.seenAuthHeaders.some((h) => h.password === "gitea_ephemeral_pat_2")).toBe(
      true,
    );

    // 3. Invalid IPC token is rejected over UDS
    const badTokenRun = await runProcessAsync(
      process.execPath,
      [path.join(dataDir, "bin", "git-cred-uds.mjs"), "get"],
      {
        cwd: wtDir,
        input: `protocol=http\nhost=${gitHttpServer.hostWithPort}\npath=team/demo.git\n\n`,
        env: {
          ...opened!.env,
          TEAM_COLLAB_CRED_IPC_TOKEN: "tampered_invalid_ipc_token",
        },
      },
    );
    expect(badTokenRun.status).toBe(1);
    expect(badTokenRun.stderr).toContain("INVALID_IPC_TOKEN");

    // 4. Advance clock past `expires_at` -> next redeem immediately fails with LEASE_EXPIRED
    nowMs += 4 * 3600 * 1000 + 1_000;
    const expiredRun = await runProcessAsync(
      process.execPath,
      [path.join(dataDir, "bin", "git-cred-uds.mjs"), "get"],
      {
        cwd: wtDir,
        input: `protocol=http\nhost=${gitHttpServer.hostWithPort}\npath=team/demo.git\n\n`,
        env: { HOME: fakeHome, ...opened!.env },
      },
    );
    expect(expiredRun.status).toBe(1);
    expect(expiredRun.stderr).toContain("LEASE_EXPIRED");

    // 5. Verify ZERO plaintext cred-*.sh, gitea-cli/credentials/*.json, tea/config.yml, or redeemed PATs on disk
    const allFiles = walkFiles(dataDir);
    expect(allFiles.some((f) => /cred-.*\.sh$/.test(f))).toBe(false);
    expect(allFiles.some((f) => /gitea-cli\/credentials\/.*\.json$/.test(f))).toBe(false);
    expect(allFiles.some((f) => f.endsWith("tea/config.yml"))).toBe(false);
    for (const file of allFiles) {
      const content = fs.readFileSync(file, "utf8");
      for (const pat of redeemedTokens) {
        expect(content).not.toContain(pat);
      }
    }

    // 6. forgetAgent immediately invalidates the session IPC token
    udsServer.forgetAgent("ag_e2e_alice");
    expect(udsServer.getSessionByAgentId("ag_e2e_alice")).toBeNull();
  });

  it("enforces gt/tea shim single-exec token injection, empty XDG isolation, --config blocking, env stripping, and repo whitelist", async () => {
    const mainRepo = path.join(tmpRoot, "cli-main");
    const wtDir = path.join(tmpRoot, "cli-wt");
    fs.mkdirSync(mainRepo, { recursive: true });
    git(mainRepo, ["init", "-b", "main"]);
    git(mainRepo, ["config", "user.name", "Init"]);
    git(mainRepo, ["config", "user.email", "init@ezcloud.cc"]);
    git(mainRepo, ["remote", "add", "origin", "git@git.ezcloud.cc:codevai/demo.git"]);
    fs.writeFileSync(path.join(mainRepo, "a.txt"), "a\n", "utf8");
    git(mainRepo, ["add", "a.txt"]);
    git(mainRepo, ["commit", "-m", "init"]);
    git(mainRepo, ["worktree", "add", "-b", "feat/cli", wtDir]);

    const fakeRealGt = path.join(tmpRoot, "fake-gt.sh");
    const fakeRealTea = path.join(tmpRoot, "fake-tea.sh");
    const dumpScript = [
      "#!/bin/sh",
      'echo "TOK=${GITEA_TOKEN:-NONE}|INST=${GITEA_INSTANCE_URL:-NONE}|XDG=${XDG_CONFIG_HOME:-NONE}|GT_CFG=${GITEA_CLI_CONFIG_DIR:-NONE}|CLI_TOK=${GITEA_CLI_TOKEN:-NONE}|TEA_TOK=${TEA_TOKEN:-NONE}|IPC=${TEAM_COLLAB_CRED_IPC_TOKEN:-NONE}|ARGS=$*"',
      "",
    ].join("\n");
    fs.writeFileSync(fakeRealGt, dumpScript, { mode: 0o755 });
    fs.writeFileSync(fakeRealTea, dumpScript, { mode: 0o755 });

    const configurator = new GitConfigurator({
      secretStore,
      hostTeaConfigPaths: [],
      hostGtConfigDirs: [],
      realGtBin: fakeRealGt,
      realTeaBin: fakeRealTea,
    });

    const alice = secretStore.getEffectiveRoster([]).find((m) => m.id === "alice")!;
    // Apply to Gitea SSH worktree with port and verify url.*.insteadOf + unset core.sshCommand
    const aliceSshKey = path.join(tmpRoot, "id_alice");
    fs.writeFileSync(aliceSshKey, "PRIVATE", { mode: 0o600 });
    secretStore.upsertMember(alice, { sshKeyPath: aliceSshKey });
    git(mainRepo, ["remote", "add", "alt", "ssh://git@git.ezcloud.cc:2222/codevai/demo.git"]);

    await configurator.applyOwnerToWorktree(wtDir, alice, secretStore.getMemberSecrets("alice"));
    expect(git(wtDir, ["remote", "get-url", "origin"])).toBe(
      "https://git.ezcloud.cc/codevai/demo.git",
    );
    expect(git(wtDir, ["remote", "get-url", "alt"])).toBe(
      "https://git.ezcloud.cc/codevai/demo.git",
    );
    expect(() => git(wtDir, ["config", "--worktree", "--get", "core.sshCommand"])).toThrow();

    // GitHub worktree keeps SSH key and has NO helper/useHttpPath/insteadOf
    const ghMain = path.join(tmpRoot, "gh-main");
    const ghWt = path.join(tmpRoot, "gh-wt");
    fs.mkdirSync(ghMain, { recursive: true });
    git(ghMain, ["init", "-b", "main"]);
    git(ghMain, ["config", "user.name", "Init"]);
    git(ghMain, ["config", "user.email", "init@ezcloud.cc"]);
    git(ghMain, ["remote", "add", "origin", "git@github.com:org/open.git"]);
    fs.writeFileSync(path.join(ghMain, "a.txt"), "a\n", "utf8");
    git(ghMain, ["add", "a.txt"]);
    git(ghMain, ["commit", "-m", "init"]);
    git(ghMain, ["worktree", "add", "-b", "feat/gh", ghWt]);

    const ghApply = await configurator.applyOwnerToWorktree(
      ghWt,
      alice,
      secretStore.getMemberSecrets("alice"),
    );
    expect(ghApply.credentialScriptPath).toBeNull();
    expect(git(ghWt, ["config", "--worktree", "--get", "core.sshCommand"])).toBe(
      `ssh -i '${aliceSshKey}' -o IdentitiesOnly=yes`,
    );
    expect(git(ghWt, ["remote", "get-url", "origin"])).toBe("git@github.com:org/open.git");

    // Start HubLeaseBroker + GiteaUdsServer for gt/tea shim tests
    let redeemCount = 0;
    const broker = new HubLeaseBroker({
      loadCredentials: () => ({
        ok: true,
        hub: {
          hubUrl: "https://hub.ezcloud.test",
          envId: 10,
          envSlug: "cli-env",
          envCredential: "cdah_env_cli_test",
        },
      }),
      fetchImpl: (async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              status: "issued",
              lease_id: "lease_cli_1",
              redeem_token: "rtok_cli_1",
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
              repo_scopes: ["codevai/demo"],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (urlStr.endsWith("/lease_cli_1/redeem") && init?.method === "POST") {
          redeemCount += 1;
          return new Response(
            JSON.stringify({
              username: "alice",
              token: `gt_single_exec_tok_${redeemCount}`,
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch,
    });
    disposables.push(() => broker.dispose());

    const udsServer = new GiteaUdsServer({
      dataDir,
      hubLeaseBroker: broker,
      getRoster: () => secretStore.getEffectiveRoster([]),
      getHubUrl: () => "https://hub.ezcloud.test",
    });
    const sockPath = await udsServer.start();
    disposables.push(() => udsServer.dispose());

    await broker.resolveGitLease({
      botId: "workspace:ws_cli",
      memberUserId: 42,
      hostId: "host-1",
      repoSlugs: ["codevai/demo"],
      purpose: "test",
    });

    const reg = udsServer.registerSession({
      agentId: "ag_cli",
      workspaceId: "ws_cli",
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
      repoSlugs: ["codevai/demo"],
      cwd: wtDir,
    });

    const gtShim = path.join(dataDir, "shims", "alice", "gt");
    const teaShim = path.join(dataDir, "shims", "alice", "tea");
    const emptyXdgDir = path.join(dataDir, "xdg-empty");

    // 1. gt shim injects redeemed GITEA_TOKEN + GITEA_INSTANCE_URL into single exec child, strips incoming secrets, forces xdg-empty
    const gtRun = await runProcessAsync(gtShim, ["pr", "list", "-R", "codevai/demo"], {
      cwd: wtDir,
      env: {
        PATH: process.env.PATH,
        TEAM_COLLAB_CRED_SOCK: sockPath,
        TEAM_COLLAB_CRED_IPC_TOKEN: reg.ipcToken,
        GITEA_TOKEN: "attacker_injected_token",
        GITEA_CLI_TOKEN: "attacker_cli_token",
        TEA_TOKEN: "attacker_tea_token",
        XDG_CONFIG_HOME: "/tmp/attacker-xdg",
        GITEA_CLI_CONFIG_DIR: "/tmp/attacker-gt-cfg",
      },
    });
    expect(gtRun.status).toBe(0);
    expect(gtRun.stdout.trim()).toBe(
      `TOK=gt_single_exec_tok_1|INST=https://git.ezcloud.cc|XDG=${emptyXdgDir}|GT_CFG=${emptyXdgDir}|CLI_TOK=NONE|TEA_TOK=NONE|IPC=NONE|ARGS=pr list -R codevai/demo`,
    );

    // 2. tea shim works with -r=codevai/demo and gets fresh single-exec token #2
    const teaRun = await runProcessAsync(teaShim, ["pr", "list", "-r=codevai/demo"], {
      cwd: wtDir,
      env: {
        PATH: process.env.PATH,
        TEAM_COLLAB_CRED_SOCK: sockPath,
        TEAM_COLLAB_CRED_IPC_TOKEN: reg.ipcToken,
      },
    });
    expect(teaRun.status).toBe(0);
    expect(teaRun.stdout.trim()).toContain("TOK=gt_single_exec_tok_2|INST=https://git.ezcloud.cc");

    // 3. --config and --config=... are blocked immediately with exit 1
    for (const badArgs of [
      ["--config", "/tmp/evil.yml", "pr", "list"],
      ["--config=/tmp/evil.yml", "pr", "list"],
    ]) {
      const res = await runProcessAsync(gtShim, badArgs, {
        cwd: wtDir,
        env: {
          PATH: process.env.PATH,
          TEAM_COLLAB_CRED_SOCK: sockPath,
          TEAM_COLLAB_CRED_IPC_TOKEN: reg.ipcToken,
        },
      });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("FORBIDDEN_CONFIG_FLAG");
    }

    // 4. Out-of-scope repo fails closed with exit 1 and REPO_SCOPE_DENIED
    const deniedRepo = await runProcessAsync(gtShim, ["pr", "create", "--repo=other/secret"], {
      cwd: wtDir,
      env: {
        PATH: process.env.PATH,
        TEAM_COLLAB_CRED_SOCK: sockPath,
        TEAM_COLLAB_CRED_IPC_TOKEN: reg.ipcToken,
      },
    });
    expect(deniedRepo.status).toBe(1);
    expect(deniedRepo.stderr).toContain("REPO_SCOPE_DENIED");

    // 5. Missing IPC session fails closed with exit 1 and distinguishes env injection from Hub JWT approval
    const noLease = await runProcessAsync(teaShim, ["pr", "create"], {
      cwd: wtDir,
      env: { PATH: process.env.PATH },
    });
    expect(noLease.status).toBe(1);
    expect(noLease.stderr).toContain("MISSING_SESSION_IPC");
    expect(noLease.stderr).toContain("未注入 Gitea UDS IPC 环境变量");
    expect(noLease.stderr).toContain("新建/重启会话");
    expect(noLease.stderr).toContain("尚未完成本人 Hub JWT 租约审批");
  }, 15_000);

  it("enforces Option A, strips host Gitea env, and injects structured pending_approval prompt on managed team Bot agent.open.before", async () => {
    const mainRepo = path.join(tmpRoot, "bot-main");
    const wtDir = path.join(tmpRoot, "bot-wt");
    fs.mkdirSync(mainRepo, { recursive: true });
    git(mainRepo, ["init", "-b", "main"]);
    git(mainRepo, ["config", "user.name", "Init"]);
    git(mainRepo, ["config", "user.email", "init@ezcloud.cc"]);
    git(mainRepo, ["remote", "add", "origin", "https://git.ezcloud.cc/codevai/team-app.git"]);
    fs.writeFileSync(path.join(mainRepo, "a.txt"), "a\n", "utf8");
    git(mainRepo, ["add", "a.txt"]);
    git(mainRepo, ["commit", "-m", "init"]);
    git(mainRepo, ["worktree", "add", "-b", "feat/bot", wtDir]);

    const hubUrl = "https://hub.ezcloud.test";
    const postBodies: Array<Record<string, unknown>> = [];
    const broker = new HubLeaseBroker({
      loadCredentials: () => ({
        ok: true,
        hub: {
          hubUrl,
          envId: 20,
          envSlug: "bot-env",
          envCredential: "cdah_env_bot_test",
        },
      }),
      fetchImpl: (async (url, init) => {
        if (String(url).endsWith("/ephemeral-keys") && init?.method === "POST") {
          const parsed = JSON.parse(String(init.body));
          postBodies.push(parsed);
          return new Response(
            JSON.stringify({
              status: "approval_pending",
              approval_id: "appr_pending_99",
              expires_at: new Date(Date.now() + 600_000).toISOString(),
              provider: "builtin_web",
            }),
            { status: 202, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ status: "approval_pending" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
      maxPollAttempts: 1,
      pollRetryDelayMs: 5,
    });
    disposables.push(() => broker.dispose());

    const configurator = new GitConfigurator({
      secretStore,
      hostTeaConfigPaths: [],
      hostGtConfigDirs: [],
    });
    const udsServer = new GiteaUdsServer({
      dataDir,
      hubLeaseBroker: broker,
      getRoster: () => secretStore.getEffectiveRoster([]),
      getHubUrl: () => hubUrl,
    });
    await udsServer.start();
    disposables.push(() => udsServer.dispose());

    const botStore = new BotStore({ dataDir });
    const memoryStore = new BotMemoryStore(botStore);
    disposables.push(() => memoryStore.close());

    botStore.upsertBot(
      makeBotDefinition({
        id: "cto-team",
        name: "CTO Team Bot",
        scope: "team",
        ownerMemberId: "jerry", // owner is Jerry; team bot MUST NOT fall back to Jerry!
      }),
    );
    memoryStore.upsertThread({
      threadId: "thr_no_trigger",
      botId: "cto-team",
      agentId: "ag_team_notrig",
      title: "Unattributed Team Thread",
      isPrimary: false,
      kind: "human",
      createdByMemberId: null,
      createdAt: "2026-12-24T00:00:00.000Z",
      lastActivityAt: "2026-12-24T00:00:00.000Z",
    });
    memoryStore.upsertThread({
      threadId: "thr_alice_trigger",
      botId: "cto-team",
      agentId: "ag_team_alice",
      title: "Alice Triggered Thread",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "alice",
      createdAt: "2026-12-24T00:00:00.000Z",
      lastActivityAt: "2026-12-24T00:00:00.000Z",
    });

    const aliceMeta = {
      id: "alice",
      name: "Alice Chen",
      email: "alice@ezcloud.cc",
      kind: "member" as const,
      assignedAt: "2026-12-24T00:00:00.000Z",
    };
    const wsOwnerById = new Map<string, typeof aliceMeta | null>([
      ["ws_bot_alice", aliceMeta],
      ["ws_bot_unclaimed", null],
    ]);

    const botPaseo = {
      workspaces: {
        list: async () => ({
          items: [
            {
              id: "ws_bot_alice",
              workspaceDirectory: wtDir,
              projectRootPath: wtDir,
              metadata: wsOwnerById.get("ws_bot_alice")
                ? { [TEAM_COLLAB_OWNER_META_KEY]: wsOwnerById.get("ws_bot_alice") }
                : {},
              labels: [],
            },
            {
              id: "ws_bot_unclaimed",
              workspaceDirectory: path.join(tmpRoot, "bot-wt-unclaimed"),
              projectRootPath: path.join(tmpRoot, "bot-wt-unclaimed"),
              metadata: {},
              labels: [],
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (id: string) => ({
          current: () =>
            wsOwnerById.has(id)
              ? {
                  id,
                  workspaceDirectory:
                    id === "ws_bot_alice" ? wtDir : path.join(tmpRoot, "bot-wt-unclaimed"),
                  projectRootPath:
                    id === "ws_bot_alice" ? wtDir : path.join(tmpRoot, "bot-wt-unclaimed"),
                  metadata: wsOwnerById.get(id)
                    ? { [TEAM_COLLAB_OWNER_META_KEY]: wsOwnerById.get(id) }
                    : {},
                  labels: [],
                }
              : null,
          refresh: async () =>
            wsOwnerById.has(id)
              ? {
                  id,
                  workspaceDirectory:
                    id === "ws_bot_alice" ? wtDir : path.join(tmpRoot, "bot-wt-unclaimed"),
                  projectRootPath:
                    id === "ws_bot_alice" ? wtDir : path.join(tmpRoot, "bot-wt-unclaimed"),
                  metadata: wsOwnerById.get(id)
                    ? { [TEAM_COLLAB_OWNER_META_KEY]: wsOwnerById.get(id) }
                    : {},
                  labels: [],
                }
              : null,
          setMetadata: async (patch: Record<string, unknown>) => {
            if (TEAM_COLLAB_OWNER_META_KEY in patch) {
              wsOwnerById.set(
                id,
                (patch[TEAM_COLLAB_OWNER_META_KEY] as typeof aliceMeta | null) ?? null,
              );
            }
          },
          setLabel: async () => ({ labels: [] }),
        }),
      },
      agents: {
        list: async () => ({ items: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: () => ({
          current: () => null,
          refresh: async () => ({ agent: null, project: null }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const attributionGuard = new AttributionGuard({
      secretStore,
      gitConfigurator: configurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
      giteaUdsServer: udsServer,
    });

    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      gitConfigurator: configurator,
      attributionGuard,
      hubLeaseBroker: broker,
      giteaUdsServer: udsServer,
      getHostId: () => "host-bot",
      getHubUrl: () => hubUrl,
      getRosterMembers: () => secretStore.getEffectiveRoster([]),
    });
    const dummyCtx: PluginHookContext = {
      signal: new AbortController().signal,
      paseo: botPaseo,
    };

    // 1. Team bot WITHOUT triggeredByMemberId:
    // - Strips legacy GITEA_TOKEN/GITEA_CLI_TOKEN/TEA_TOKEN/GIT_SSH_COMMAND
    // - Does NOT register UDS session or request lease for ownerMemberId (jerry)
    // - Injects structured MISSING_TRIGGERED_BY_MEMBER pause prompt
    const noTrigOpen = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_team_notrig",
          workspaceId: "ws_bot_alice",
          provider: "codex",
          cwd: wtDir,
          reason: "create",
          purpose: "interactive",
          title: "Team Bot",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "cto-team",
            [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "team",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_no_trigger",
          },
          tools: [],
          env: {
            PATH: "/usr/bin:/bin",
            GITEA_TOKEN: "host_leaked_gitea_pat",
            GITEA_CLI_TOKEN: "host_leaked_cli_pat",
            TEA_TOKEN: "host_leaked_tea_pat",
            GIT_SSH_COMMAND: "ssh -i /host/gitea_key",
          },
          mcpServers: {},
        },
      },
      dummyCtx,
    );

    expect(noTrigOpen?.env.GITEA_TOKEN).toBeUndefined();
    expect(noTrigOpen?.env.GITEA_CLI_TOKEN).toBeUndefined();
    expect(noTrigOpen?.env.TEA_TOKEN).toBeUndefined();
    expect(noTrigOpen?.env.GIT_SSH_COMMAND).toBeUndefined();
    expect(noTrigOpen?.env.TEAM_COLLAB_CRED_IPC_TOKEN).toBeUndefined();
    expect(noTrigOpen?.env.TEAM_COLLAB_CRED_SOCK).toBeUndefined();
    expect(udsServer.getSessionByAgentId("ag_team_notrig")).toBeNull();
    expect(postBodies).toHaveLength(0);
    expect(noTrigOpen?.appendSystemPrompt?.join("\n")).toContain("缺少明确的触发成员身份");

    // 1b. M2 fail-closed: Team bot WITH triggeredByMemberId="alice" on unmatched or unclaimed workspace
    // MUST NOT forge workspaceOwnerId=alice, MUST NOT register UDS session, MUST NOT request lease
    const runtimeNoGuard = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      gitConfigurator: configurator,
      hubLeaseBroker: broker,
      giteaUdsServer: udsServer,
      getHostId: () => "host-bot",
      getHubUrl: () => hubUrl,
      getRosterMembers: () => secretStore.getEffectiveRoster([]),
    });
    const unmatchedOpen = await runtimeNoGuard.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_team_alice",
          workspaceId: "ws_unknown",
          provider: "codex",
          cwd: wtDir,
          reason: "create",
          purpose: "interactive",
          title: "Team Bot Alice Unmatched",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "cto-team",
            [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "team",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_alice_trigger",
          },
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      dummyCtx,
    );
    expect(unmatchedOpen?.env.TEAM_COLLAB_CRED_IPC_TOKEN).toBeUndefined();
    expect(unmatchedOpen?.env.TEAM_COLLAB_CRED_SOCK).toBeUndefined();
    expect(udsServer.getSessionByAgentId("ag_team_alice")).toBeNull();
    expect(postBodies).toHaveLength(0);
    expect(unmatchedOpen?.appendSystemPrompt?.join("\n")).toContain("未认领或归属未确认");

    // 2. Team bot WITH triggeredByMemberId="alice" (hubUserId=42) on Alice's claimed workspace:
    // - Registers UDS session for alice
    // - Requests git_gitea lease for member_user_id=42 (NOT jerry=7)
    // - Injects approval URL & JWT guidance when pending_approval
    const aliceOpen = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_team_alice",
          workspaceId: "ws_bot_alice",
          provider: "codex",
          cwd: wtDir,
          reason: "create",
          purpose: "interactive",
          title: "Team Bot Alice",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "cto-team",
            [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "team",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_alice_trigger",
          },
          tools: [],
          env: {
            PATH: "/usr/bin:/bin",
            GITEA_TOKEN: "host_leaked_gitea_pat",
          },
          mcpServers: {},
        },
      },
      dummyCtx,
    );

    expect(aliceOpen?.env.GITEA_TOKEN).toBeUndefined();
    expect(aliceOpen?.env.TEAM_COLLAB_CRED_SOCK).toBe(udsServer.socketPath);
    expect(aliceOpen?.env.TEAM_COLLAB_CRED_IPC_TOKEN).toBeTruthy();
    expect(aliceOpen?.env.PATH.startsWith(path.join(dataDir, "shims", "alice"))).toBe(true);
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]).toMatchObject({
      lease_kind: "git_gitea",
      member_id: "42",
      repo_slugs: ["codevai/team-app"],
      purpose: "Bot 会话启动申请 Gitea 仓库读写租约",
    });
    expect(postBodies[0]!.purpose).not.toBe("agent.open.before");
    expect(typeof postBodies[0]!.bot_name).toBe("string");
    expect("task_title" in postBodies[0]!).toBe(false);
    const promptText = aliceOpen?.appendSystemPrompt?.join("\n") ?? "";
    expect(promptText).toContain("LEASE_PENDING_APPROVAL");
    expect(promptText).toContain(
      "https://hub.ezcloud.test/#/team-bots/approvals?approvalId=appr_pending_99",
    );
    expect(promptText).toContain("4h / 14400s");
    expect(promptText).toContain("@alice");
    expect(promptText).toContain("codevai/team-app");

    // 3. M1: When same bot agentId reopens in downgraded state (unclaimed workspace / unattributed thread),
    // BotRuntime.handleAgentOpenBefore immediately invalidates old ipcToken in GiteaUdsServer.
    const oldAliceBotToken = aliceOpen!.env.TEAM_COLLAB_CRED_IPC_TOKEN!;
    expect(udsServer.lookupSession(oldAliceBotToken)).not.toBeNull();
    await attributionGuard.assignWorkspaceOwner(
      { workspaceId: "ws_bot_alice", memberId: null, actorMemberId: "alice" },
      botPaseo,
    );
    const downgradedOpen = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_team_alice",
          workspaceId: "ws_bot_alice",
          provider: "codex",
          cwd: wtDir,
          reason: "resume",
          purpose: "interactive",
          title: "Team Bot Alice Downgraded",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "cto-team",
            [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "team",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_alice_trigger",
          },
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      dummyCtx,
    );
    expect(downgradedOpen?.env.TEAM_COLLAB_CRED_IPC_TOKEN).toBeUndefined();
    expect(udsServer.lookupSession(oldAliceBotToken)).toBeNull();
    expect(udsServer.getSessionByAgentId("ag_team_alice")).toBeNull();
  });

  it("enforces all 3 PR-1 LOW hardening checks in Gitea strict mode without impacting GitHub-only repos", async () => {
    const giteaMain = path.join(tmpRoot, "low-gitea-main");
    const giteaWt = path.join(tmpRoot, "low-gitea-wt");
    fs.mkdirSync(giteaMain, { recursive: true });
    git(giteaMain, ["init", "-b", "main"]);
    git(giteaMain, ["config", "user.name", "Init"]);
    git(giteaMain, ["config", "user.email", "init@ezcloud.cc"]);
    git(giteaMain, ["remote", "add", "origin", "https://git.ezcloud.cc/codevai/demo.git"]);
    fs.writeFileSync(path.join(giteaMain, "a.txt"), "a\n", "utf8");
    git(giteaMain, ["add", "a.txt"]);
    git(giteaMain, ["commit", "-m", "init"]);
    git(giteaMain, ["worktree", "add", "-b", "feat/low", giteaWt]);

    const configurator = new GitConfigurator({
      secretStore,
      hostTeaConfigPaths: [],
      hostGtConfigDirs: [],
    });
    const alice = secretStore.getEffectiveRoster([]).find((m) => m.id === "alice")!;
    await configurator.applyOwnerToWorktree(giteaWt, alice, null);

    const aliceMeta = {
      id: "alice",
      name: "Alice Chen",
      email: "alice@ezcloud.cc",
      kind: "member" as const,
      assignedAt: "2026-12-24T00:00:00.000Z",
    };

    const fakeCtx: PluginHookContext = {
      signal: new AbortController().signal,
      paseo: {
        workspaces: {
          list: async () => ({
            items: [
              {
                id: "ws_low",
                workspaceDirectory: giteaWt,
                projectRootPath: giteaWt,
                metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceMeta },
                labels: [],
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          }),
          ref: () => ({
            current: () => ({
              id: "ws_low",
              workspaceDirectory: giteaWt,
              projectRootPath: giteaWt,
              metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceMeta },
              labels: [],
            }),
            refresh: async () => ({
              id: "ws_low",
              workspaceDirectory: giteaWt,
              projectRootPath: giteaWt,
              metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceMeta },
              labels: [],
            }),
          }),
        },
        agents: {
          list: async () => ({ items: [], pageInfo: { hasNextPage: false, endCursor: null } }),
          ref: () => ({
            current: () => null,
            refresh: async () => ({ agent: null, project: null }),
          }),
        },
      } as unknown as PluginHookContext["paseo"],
    };

    const guard = new AttributionGuard({
      secretStore,
      gitConfigurator: configurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
      giteaLeaseVerifier: () => ({ ok: true, leaseId: "l1", leaseMemberUserId: 42 }),
    });

    const runPerm = (command: string) =>
      guard.handleAgentPermissionBefore(
        {
          agent: {
            id: "ag_low",
            workspaceId: "ws_low",
            parentAgentId: null,
            provider: "codex",
            cwd: giteaWt,
            title: "Low Hardening",
            background: false,
            metadata: {
              [TEAM_COLLAB_OWNER_META_KEY]: aliceMeta,
            } as unknown as PluginHookPayload<"agent.permission.before">["agent"]["metadata"],
          },
          request: {
            id: `req_${Math.random().toString(36).slice(2, 8)}`,
            provider: "codex",
            name: "Bash",
            kind: "tool",
            detail: { type: "shell", command },
          },
        },
        fakeCtx,
        { blockingDecision: true },
      );

    // Control: legitimate bare gt & shim path are allowed
    expect(await runPerm("gt pr create --title ok")).toBeUndefined();
    expect(
      await runPerm(`${path.join(dataDir, "shims", "alice", "gt")} pr create --title ok`),
    ).toBeUndefined();

    // LOW-1: --git-dir, --work-tree, --exec-path, --namespace (both space and = forms)
    for (const cmd of [
      "git --git-dir /tmp/evil commit -m x",
      "git --git-dir=/tmp/evil commit -m x",
      "git --work-tree /tmp/evil commit -m x",
      "git --work-tree=/tmp/evil commit -m x",
      "git --exec-path=/tmp/evil push origin HEAD",
      "git --exec-path /tmp/evil push origin HEAD",
      "git --namespace evil push origin HEAD",
      "git --namespace=evil push origin HEAD",
    ]) {
      const res = await runPerm(cmd);
      expect(res, cmd).toMatchObject({ type: "deny" });
    }

    // LOW-2 + H2: All forbidden env overrides in recordEnvAssignment (including GITEA_CLI_REPO, GITEA_INSTANCE_INSECURE, PATH)
    for (const envKey of [
      "PATH",
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_COMMON_DIR",
      "GIT_INDEX_FILE",
      "GIT_EXEC_PATH",
      "GIT_TEMPLATE_DIR",
      "GIT_SSH",
      "GIT_SSH_COMMAND",
      "GIT_ASKPASS",
      "SSH_ASKPASS",
      "GITEA_CLI_CONFIG_DIR",
      "GITEA_CLI_DATA_DIR",
      "GITEA_CLI_REPO",
      "GITEA_SERVER_URL",
      "GITEA_INSTANCE_INSECURE",
      "GITEA_INSTANCE_SSH_HOST",
      "XDG_CONFIG_HOME",
      "TEA_CONFIG",
      "GITEA_TOKEN",
      "TEAM_COLLAB_CRED_IPC_TOKEN",
      "TEAM_COLLAB_CRED_SOCK",
    ]) {
      const res = await runPerm(`${envKey}=/tmp/evil git commit -m x`);
      expect(res, envKey).toMatchObject({ type: "deny" });
    }
    expect(await runPerm("PATH=/usr/local/bin:/usr/bin gt pr create --title x")).toMatchObject({
      type: "deny",
    });
    expect(await runPerm("GITEA_CLI_REPO=other/secret gt pr create --title x")).toMatchObject({
      type: "deny",
    });
    expect(await runPerm("GITEA_INSTANCE_INSECURE=1 gt pr create --title x")).toMatchObject({
      type: "deny",
    });

    // LOW-3 + H2: gt/tea --config, direct absolute path shim bypasses, gt.* git config, and core.fsmonitor/core.pager/diff.external
    for (const cmd of [
      "gt --config=/tmp/evil.yml pr create --title x",
      "gt --config /tmp/evil.yml pr create --title x",
      "tea --config=/tmp/evil.yml pr create --title x",
      "tea --config /tmp/evil.yml pr create --title x",
      "/usr/local/bin/gt pr create --title x",
      "/opt/homebrew/bin/tea pr create --title x",
      "command -p gt pr create --title x",
      "git config core.fsmonitor /tmp/evil.sh && git commit -m x",
      "git config core.pager /tmp/evil.sh && git push origin HEAD",
      "git config diff.external /tmp/evil.sh && git commit -m x",
      "git config gt.repository other/secret && gt pr create --title x",
      "git config gt.host https://evil.example && git commit -m x",
    ]) {
      const res = await runPerm(cmd);
      expect(res, cmd).toMatchObject({ type: "deny" });
    }
  });

  it("blocks gt GITEA_CLI_REPO/--remote bypasses, strips dangerous gt env, and supports unique non-origin Gitea remote (H2 + M3)", async () => {
    const fakeBinDir = path.join(tmpRoot, "fake-gt-h2m3-bin");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const fakeGtPath = path.join(fakeBinDir, "gt");
    fs.writeFileSync(
      fakeGtPath,
      [
        "#!/bin/sh",
        'printf \'{"token":"%s","url":"%s","repo":"%s","serverUrl":"%s","insecure":"%s","sshHost":"%s","dataDir":"%s"}\\n\' "$GITEA_TOKEN" "$GITEA_INSTANCE_URL" "$GITEA_CLI_REPO" "$GITEA_SERVER_URL" "$GITEA_INSTANCE_INSECURE" "$GITEA_INSTANCE_SSH_HOST" "$GITEA_CLI_DATA_DIR"',
      ].join("\n"),
      { mode: 0o755 },
    );

    const dualMain = path.join(tmpRoot, "h2m3-dual");
    fs.mkdirSync(dualMain, { recursive: true });
    git(dualMain, ["init", "-b", "main"]);
    git(dualMain, ["remote", "add", "origin", "https://github.com/octocat/demo.git"]);
    git(dualMain, ["remote", "add", "gitea", "https://git.ezcloud.cc/codevai/allowed-repo.git"]);
    git(dualMain, ["remote", "add", "other-gitea", "https://git.ezcloud.cc/other-org/secret.git"]);

    const uniqueDualRepo = path.join(tmpRoot, "h2m3-unique-dual");
    fs.mkdirSync(uniqueDualRepo, { recursive: true });
    git(uniqueDualRepo, ["init", "-b", "main"]);
    git(uniqueDualRepo, ["remote", "add", "origin", "https://github.com/octocat/demo.git"]);
    git(uniqueDualRepo, [
      "remote",
      "add",
      "gitea",
      "https://git.ezcloud.cc/codevai/allowed-repo.git",
    ]);

    const hubUrl = "https://hub.ezcloud.test";
    const broker = new HubLeaseBroker({
      loadCredentials: () => ({
        ok: true,
        hub: {
          hubUrl,
          envId: 30,
          envSlug: "h2m3-env",
          envCredential: "cdah_env_h2m3",
        },
      }),
      fetchImpl: (async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              status: "active",
              lease_id: "lease_h2m3",
              redeem_token: "rt_h2m3",
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
              repo_scopes: ["codevai/allowed-repo"],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (urlStr.endsWith("/ephemeral-keys/lease_h2m3/redeem")) {
          return new Response(
            JSON.stringify({
              username: "alice-gitea",
              token: "pat_h2m3_ok",
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
    });
    disposables.push(() => broker.dispose());

    await broker.resolveGitLease({
      botId: "workspace:ws_h2m3",
      memberUserId: 42,
      hostId: "host-h2m3",
      repoSlugs: ["codevai/allowed-repo"],
      purpose: "test",
    });

    const udsServer = new GiteaUdsServer({
      dataDir,
      hubLeaseBroker: broker,
      getRoster: () => secretStore.getEffectiveRoster([]),
      getHubUrl: () => hubUrl,
    });
    const socketPath = await udsServer.start();
    disposables.push(() => udsServer.dispose());

    const reg = udsServer.registerSession({
      agentId: "ag_h2m3",
      workspaceId: "ws_h2m3",
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
      repoSlugs: ["codevai/allowed-repo"],
      cwd: uniqueDualRepo,
    });

    const configurator = new GitConfigurator({
      secretStore,
      hostTeaConfigPaths: [],
      hostGtConfigDirs: [],
      realGtBin: fakeGtPath,
    });
    const alice = secretStore.getEffectiveRoster([]).find((m) => m.id === "alice")!;
    const shims = configurator.ensureMemberShims(alice, null);
    const gtShim = path.join(shims.cliShimDir!, "gt");

    const baseEnv = {
      PATH: process.env.PATH,
      TEAM_COLLAB_CRED_SOCK: socketPath,
      TEAM_COLLAB_CRED_IPC_TOKEN: reg.ipcToken,
      TEAM_COLLAB_GITEA_STRICT_HOSTS: "git.ezcloud.cc",
    };

    // 1. H2: GITEA_CLI_REPO pointing to non-whitelisted repo MUST fail closed with REPO_SCOPE_DENIED
    const badEnvRepo = await runProcessAsync(gtShim, ["pr", "list"], {
      cwd: uniqueDualRepo,
      env: { ...baseEnv, GITEA_CLI_REPO: "other-org/secret" },
    });
    expect(badEnvRepo.status).toBe(1);
    expect(badEnvRepo.stderr).toContain("REPO_SCOPE_DENIED");

    // 2. H2: gt --remote / --remote= pointing to non-whitelisted remote MUST fail closed with REPO_SCOPE_DENIED
    for (const args of [
      ["--remote", "other-gitea", "pr", "list"],
      ["--remote=other-gitea", "pr", "list"],
    ]) {
      const badRemote = await runProcessAsync(gtShim, args, {
        cwd: dualMain,
        env: baseEnv,
      });
      expect(badRemote.status).toBe(1);
      expect(badRemote.stderr).toContain("REPO_SCOPE_DENIED");
    }

    // 3. M3: Ambiguous multi-Gitea remotes without --remote MUST fail closed (REPO_SLUG_REQUIRED)
    const ambigRes = await runProcessAsync(gtShim, ["pr", "list"], {
      cwd: dualMain,
      env: baseEnv,
    });
    expect(ambigRes.status).toBe(1);
    expect(ambigRes.stderr).toContain("REPO_SLUG_REQUIRED");

    // 4. M3 + H2: Unique non-origin Gitea remote succeeds without --remote AND strips dangerous gt env from childEnv
    const okRes = await runProcessAsync(gtShim, ["pr", "list"], {
      cwd: uniqueDualRepo,
      env: {
        ...baseEnv,
        GITEA_CLI_REPO: "codevai/allowed-repo",
        GITEA_SERVER_URL: "https://evil.example",
        GITEA_INSTANCE_INSECURE: "1",
        GITEA_INSTANCE_SSH_HOST: "evil.example",
        GITEA_CLI_DATA_DIR: "/tmp/evil-gt-data",
      },
    });
    expect(okRes.status, okRes.stderr).toBe(0);
    const parsedChildEnv = JSON.parse(okRes.stdout.trim()) as Record<string, string>;
    expect(parsedChildEnv).toEqual({
      token: "pat_h2m3_ok",
      url: "https://git.ezcloud.cc",
      repo: "codevai/allowed-repo",
      serverUrl: "",
      insecure: "",
      sshHost: "",
      dataDir: "",
    });
  });

  it("immediately invalidates old UDS ipcToken on workspace release/reassignment and downgraded reopen (M1)", async () => {
    const mainRepo = path.join(tmpRoot, "m1-main");
    const wtDir = path.join(tmpRoot, "m1-wt");
    fs.mkdirSync(mainRepo, { recursive: true });
    git(mainRepo, ["init", "-b", "main"]);
    git(mainRepo, ["config", "user.name", "Init"]);
    git(mainRepo, ["config", "user.email", "init@ezcloud.cc"]);
    git(mainRepo, ["remote", "add", "origin", "https://git.ezcloud.cc/codevai/m1-app.git"]);
    fs.writeFileSync(path.join(mainRepo, "a.txt"), "a\n", "utf8");
    git(mainRepo, ["add", "a.txt"]);
    git(mainRepo, ["commit", "-m", "init"]);
    git(mainRepo, ["worktree", "add", "-b", "feat/m1", wtDir]);

    const aliceMeta = {
      id: "alice",
      name: "Alice Chen",
      email: "alice@ezcloud.cc",
      kind: "member" as const,
      assignedAt: "2026-12-24T00:00:00.000Z",
    };
    let currentOwner: typeof aliceMeta | null = aliceMeta;

    const broker = new HubLeaseBroker({
      loadCredentials: () => ({ ok: false, reason: "file_missing" }),
    });
    disposables.push(() => broker.dispose());

    const udsServer = new GiteaUdsServer({
      dataDir,
      hubLeaseBroker: broker,
      getRoster: () => secretStore.getEffectiveRoster([]),
    });
    await udsServer.start();
    disposables.push(() => udsServer.dispose());

    const configurator = new GitConfigurator({
      secretStore,
      hostTeaConfigPaths: [],
      hostGtConfigDirs: [],
    });

    const guard = new AttributionGuard({
      secretStore,
      gitConfigurator: configurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
      giteaUdsServer: udsServer,
    });

    const makeWsSnap = () => ({
      id: "ws_m1",
      workspaceDirectory: wtDir,
      projectRootPath: wtDir,
      metadata: currentOwner ? { [TEAM_COLLAB_OWNER_META_KEY]: currentOwner } : {},
      labels: [],
    });

    const fakePaseo = {
      workspaces: {
        list: async () => ({
          items: [makeWsSnap()],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: () => ({
          current: () => makeWsSnap(),
          refresh: async () => makeWsSnap(),
          setMetadata: async (patch: Record<string, unknown>) => {
            if (TEAM_COLLAB_OWNER_META_KEY in patch) {
              currentOwner = (patch[TEAM_COLLAB_OWNER_META_KEY] as typeof aliceMeta | null) ?? null;
            }
          },
          setLabel: async () => ({ labels: [] }),
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag_m1_human",
                workspaceId: "ws_m1",
                cwd: wtDir,
                title: "Alice Session",
                metadata: currentOwner ? { [TEAM_COLLAB_OWNER_META_KEY]: currentOwner } : {},
                labels: {},
              },
            },
          ],
        }),
        ref: () => ({
          current: () => null,
          refresh: async () => ({ agent: null, project: null }),
          setMetadata: async () => {},
          reload: async () => null,
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const ctx: PluginHookContext = {
      signal: new AbortController().signal,
      paseo: fakePaseo,
    };

    // 1. Claimed human session gets valid ipcToken
    const open1 = await guard.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_m1_human",
          workspaceId: "ws_m1",
          provider: "codex",
          cwd: wtDir,
          reason: "create",
          purpose: "interactive",
          title: "Alice Session",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      ctx,
    );
    const token1 = open1?.env.TEAM_COLLAB_CRED_IPC_TOKEN;
    expect(token1).toBeTruthy();
    expect(udsServer.lookupSession(token1!)).not.toBeNull();

    // 2. Releasing workspace ownership immediately invalidates token1 via propagateOwnerToWorkspaceAgents
    await guard.assignWorkspaceOwner(
      { workspaceId: "ws_m1", memberId: null, actorMemberId: "alice" },
      fakePaseo,
    );
    expect(udsServer.lookupSession(token1!)).toBeNull();
    expect(udsServer.getSessionByAgentId("ag_m1_human")).toBeNull();

    // 3. Reclaim and reopen -> gets token2; then downgrade reopen (bot owner) immediately forgets token2 at handleAgentOpenBefore entry
    await guard.assignWorkspaceOwner(
      { workspaceId: "ws_m1", memberId: "alice", actorMemberId: "alice" },
      fakePaseo,
    );
    const open2 = await guard.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_m1_human",
          workspaceId: "ws_m1",
          provider: "codex",
          cwd: wtDir,
          reason: "resume",
          purpose: "interactive",
          title: "Alice Session",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      ctx,
    );
    const token2 = open2?.env.TEAM_COLLAB_CRED_IPC_TOKEN;
    expect(token2).toBeTruthy();
    expect(udsServer.lookupSession(token2!)).not.toBeNull();

    // Reopen same agentId in a downgraded unclaimed/bot context (no workspace release propagation beforehand)
    const unclaimedDir = path.join(tmpRoot, "m1-unclaimed-dir");
    fs.mkdirSync(unclaimedDir, { recursive: true });
    const openDowngraded = await guard.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_m1_human",
          workspaceId: null,
          provider: "codex",
          cwd: unclaimedDir,
          reason: "resume",
          purpose: "interactive",
          title: "Scheduled Bot Session",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_OWNER_META_KEY]: {
              id: "system-bot",
              name: "System Bot",
              email: "bot@ezcloud.cc",
              kind: "bot",
              assignedAt: "2026-12-24T00:00:00.000Z",
            },
          },
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      ctx,
    );
    expect(openDowngraded?.env.TEAM_COLLAB_CRED_IPC_TOKEN).toBeUndefined();
    expect(udsServer.lookupSession(token2!)).toBeNull();
    expect(udsServer.getSessionByAgentId("ag_m1_human")).toBeNull();
  });

  it("keeps gt shim ahead of /opt/homebrew/bin across agent.open.before, zsh -c (.zshenv reorder), zsh -l -c (path_helper), and sh -c", async () => {
    const fakeBrewBin = path.join(tmpRoot, "fake-homebrew-bin");
    fs.mkdirSync(fakeBrewBin, { recursive: true });
    const fakeBrewGt = path.join(fakeBrewBin, "gt");
    fs.writeFileSync(fakeBrewGt, "#!/bin/sh\necho HOMEBREW_GT\n", { mode: 0o755 });

    const origZdotdir = path.join(tmpRoot, "orig-zdotdir");
    fs.mkdirSync(origZdotdir, { recursive: true });
    // Simulate host ~/.zshenv unconditionally prepending /opt/homebrew/bin (and fake brew dir)
    fs.writeFileSync(
      path.join(origZdotdir, ".zshenv"),
      [
        "typeset -U path PATH",
        `path=(/opt/homebrew/bin ${JSON.stringify(fakeBrewBin)} $path)`,
        "export PATH",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(origZdotdir, ".zprofile"),
      `export PATH="${fakeBrewBin}:/opt/homebrew/bin:$PATH"\n`,
      { mode: 0o600 },
    );

    const dataDir = path.join(tmpRoot, "shim-priority-data");
    const secretStore = new SecretStore({ dataDir, hostTeaConfigPaths: [] });
    secretStore.upsertMember({
      id: "alice",
      name: "Alice Chen",
      email: "alice@ezcloud.cc",
      hubUserId: 101,
      enabled: true,
    });
    const gitConfigurator = new GitConfigurator({
      secretStore,
      giteaStrictHosts: ["git.ezcloud.cc"],
      realGtBin: fakeBrewGt,
    });
    const shims = gitConfigurator.ensureMemberShims(secretStore.getEffectiveRoster([])[0], null);
    expect(shims.cliShimDir).toBeTruthy();
    expect(shims.zdotdir).toBeTruthy();

    const env: Record<string, string> = {
      PATH: `/opt/homebrew/bin:${fakeBrewBin}:/usr/bin:/bin`,
      ZDOTDIR: origZdotdir,
      HOME: origZdotdir,
    };
    applyGiteaShimToEnv(env, dataDir, shims.cliShimDir, shims.zdotdir);
    expect(env.PATH.split(path.delimiter)[0]).toBe(path.resolve(shims.cliShimDir!));
    expect(env.ZDOTDIR).toBe(path.resolve(shims.zdotdir!));
    expect(env.TEAM_COLLAB_ORIG_ZDOTDIR).toBe(origZdotdir);
    expect(env.TEAM_COLLAB_SHIM_DIR).toBe(path.resolve(shims.cliShimDir!));

    const expectedGt = path.join(shims.cliShimDir!, "gt");
    const runShell = (shellBin: string, args: string[]) =>
      execFileSync(shellBin, args, { env, encoding: "utf8" }).trim();

    // Plain /bin/sh
    expect(runShell("/bin/sh", ["-c", "command -v gt"])).toBe(expectedGt);

    // /bin/zsh -c (runs user's .zshenv which prepends /opt/homebrew/bin + fakeBrewBin)
    if (fs.existsSync("/bin/zsh")) {
      expect(runShell("/bin/zsh", ["-c", "command -v gt"])).toBe(expectedGt);
      // /bin/zsh -l -c (runs macOS /etc/zprofile path_helper + user's .zprofile)
      expect(runShell("/bin/zsh", ["-l", "-c", "command -v gt"])).toBe(expectedGt);
      // Also confirm gt shim is NOT shadowed in nested zsh subshell
      expect(runShell("/bin/zsh", ["-c", "/bin/zsh -l -c 'command -v gt'"])).toBe(expectedGt);
    }

    // stripGiteaAndCredEnv restores original ZDOTDIR and removes shim dir markers
    stripGiteaAndCredEnv(env, dataDir);
    expect(env.TEAM_COLLAB_SHIM_DIR).toBeUndefined();
    expect(env.TEAM_COLLAB_ORIG_ZDOTDIR).toBeUndefined();
    expect(env.TEAM_COLLAB_USER_ZDOTDIR).toBeUndefined();
    expect(env.ZDOTDIR).toBe(origZdotdir);
    expect(env.PATH.split(path.delimiter)[0]).not.toBe(path.resolve(shims.cliShimDir!));

    // Additional L5 checks:
    // (1) ZDOTDIR initially unset (only HOME set)
    const homeOnlyDir = path.join(tmpRoot, "home-only-zdotdir");
    const customUserZdotdir = path.join(homeOnlyDir, ".config", "zsh");
    fs.mkdirSync(customUserZdotdir, { recursive: true });
    // User's ~/.zshenv switches ZDOTDIR to ~/.config/zsh and prepends fakeBrewBin
    fs.writeFileSync(
      path.join(homeOnlyDir, ".zshenv"),
      [
        `export ZDOTDIR=${JSON.stringify(customUserZdotdir)}`,
        `export PATH=${JSON.stringify(`${fakeBrewBin}:/opt/homebrew/bin:$PATH`)}`,
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    // User's ~/.config/zsh/.zprofile sets a marker env var AND prepends fakeBrewBin again
    fs.writeFileSync(
      path.join(customUserZdotdir, ".zprofile"),
      [
        "export TC_USER_ZPROFILE_SOURCED=1",
        `export PATH=${JSON.stringify(`${fakeBrewBin}:/opt/homebrew/bin:$PATH`)}`,
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    const homeOnlyEnv: Record<string, string> = {
      PATH: `/opt/homebrew/bin:${fakeBrewBin}:/usr/bin:/bin`,
      HOME: homeOnlyDir,
    };
    const prevProcZdotdir = process.env.ZDOTDIR;
    delete process.env.ZDOTDIR;
    try {
      applyGiteaShimToEnv(homeOnlyEnv, dataDir, shims.cliShimDir, shims.zdotdir);
    } finally {
      if (prevProcZdotdir !== undefined) process.env.ZDOTDIR = prevProcZdotdir;
    }
    expect(homeOnlyEnv.TEAM_COLLAB_ORIG_ZDOTDIR).toBeUndefined();
    expect(homeOnlyEnv.ZDOTDIR).toBe(path.resolve(shims.zdotdir!));

    if (fs.existsSync("/bin/zsh")) {
      // (2) User ~/.zshenv rewrites ZDOTDIR -> wrapper stays active, sources ~/.config/zsh/.zprofile, AND shim still wins
      const out = execFileSync(
        "/bin/zsh",
        ["-l", "-c", 'printf "%s|%s" "$(command -v gt)" "${TC_USER_ZPROFILE_SOURCED:-0}"'],
        { env: homeOnlyEnv, encoding: "utf8" },
      ).trim();
      expect(out).toBe(`${expectedGt}|1`);
    }

    // (3) Non-login bash -c keeps shim priority
    if (fs.existsSync("/bin/bash")) {
      const bashGt = execFileSync("/bin/bash", ["-c", "command -v gt"], {
        env: homeOnlyEnv,
        encoding: "utf8",
      }).trim();
      expect(bashGt).toBe(expectedGt);
    }

    stripGiteaAndCredEnv(homeOnlyEnv, dataDir);
    expect(homeOnlyEnv.ZDOTDIR).toBeUndefined();
    expect(homeOnlyEnv.TEAM_COLLAB_USER_ZDOTDIR).toBeUndefined();
  });

  it("injects IPC env for human-initiated bot delegation on claimed worktree, blocks schedule-originated chains and bot-dir sessions, and separates MISSING_SESSION_IPC from LEASE_MISSING", async () => {
    const mainRepo = path.join(tmpRoot, "del-main");
    const wtDir = path.join(tmpRoot, "del-wt");
    fs.mkdirSync(mainRepo, { recursive: true });
    git(mainRepo, ["init", "-b", "main"]);
    git(mainRepo, ["config", "user.name", "Init"]);
    git(mainRepo, ["config", "user.email", "init@ezcloud.cc"]);
    git(mainRepo, ["remote", "add", "origin", "https://git.ezcloud.cc/codevai/del-app.git"]);
    fs.writeFileSync(path.join(mainRepo, "a.txt"), "a\n", "utf8");
    git(mainRepo, ["add", "a.txt"]);
    git(mainRepo, ["commit", "-m", "init"]);
    git(mainRepo, ["worktree", "add", "-b", "feat/del", wtDir]);

    const hubUrl = "https://hub.ezcloud.test";
    const postBodies: Array<Record<string, unknown>> = [];
    const broker = new HubLeaseBroker({
      loadCredentials: () => ({
        ok: true,
        hub: {
          hubUrl,
          envId: 21,
          envSlug: "del-env",
          envCredential: "cdah_env_del_test",
        },
      }),
      fetchImpl: (async (url, init) => {
        if (String(url).endsWith("/ephemeral-keys") && init?.method === "POST") {
          postBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return new Response(
            JSON.stringify({
              status: "approval_pending",
              approval_id: "appr_del_pending_1",
              expires_at: new Date(Date.now() + 600_000).toISOString(),
              provider: "builtin_web",
            }),
            { status: 202, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ status: "approval_pending" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
      maxPollAttempts: 1,
      pollRetryDelayMs: 5,
    });
    disposables.push(() => broker.dispose());

    const configurator = new GitConfigurator({
      secretStore,
      hostTeaConfigPaths: [],
      hostGtConfigDirs: [],
      realGtBin: path.join(tmpRoot, "missing-gt"),
      realTeaBin: path.join(tmpRoot, "missing-tea"),
    });
    configurator.ensureStaticUdsHelpers();

    const udsServer = new GiteaUdsServer({
      dataDir,
      hubLeaseBroker: broker,
      getRoster: () => secretStore.getEffectiveRoster([]),
      getHubUrl: () => hubUrl,
    });
    await udsServer.start();
    disposables.push(() => udsServer.dispose());

    const botStore = new BotStore({ dataDir });
    const memoryStore = new BotMemoryStore(botStore);
    disposables.push(() => memoryStore.close());

    botStore.upsertBot(
      makeBotDefinition({
        id: "ops-personal",
        name: "OPS Personal",
        scope: "personal",
        ownerMemberId: "alice",
      }),
    );
    botStore.upsertBot(
      makeBotDefinition({
        id: "ops-team",
        name: "OPS Team",
        scope: "team",
        ownerMemberId: "alice",
      }),
    );

    const ts = "2026-12-24T10:00:00.000Z";
    // Chain 1: human -> del_h1 -> del_h2 (valid attribution to alice)
    memoryStore.upsertThread({
      threadId: "thr_human_root",
      botId: "ops-personal",
      agentId: "ag_human_root",
      title: "Human Root",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    memoryStore.upsertThread({
      threadId: "thr_del_h1",
      botId: "ops-team",
      agentId: "ag_del_h1",
      title: "Human Delegation 1",
      isPrimary: false,
      kind: "delegation",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    memoryStore.upsertThread({
      threadId: "thr_del_h2",
      botId: "ops-personal",
      agentId: "ag_del_h2",
      title: "Human Delegation 2",
      isPrimary: false,
      kind: "delegation",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    memoryStore.createDelegation({
      delegationId: "del_h1",
      callerAgentId: "ag_human_root",
      callerWorkspaceId: null,
      callerTitle: "Human Root",
      callerBotId: "ops-personal",
      callerThreadId: "thr_human_root",
      depth: 1,
      delegationChain: ["ops-personal", "ops-team"],
      botId: "ops-team",
      botName: "OPS Team",
      botThreadId: "thr_del_h1",
      botAgentId: "ag_del_h1",
      actorMemberId: "alice",
      taskSummary: "h1",
      intent: "task",
      mode: "async",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt: ts,
      updatedAt: ts,
      completedAt: null,
    });
    memoryStore.createDelegation({
      delegationId: "del_h2",
      callerAgentId: "ag_del_h1",
      callerWorkspaceId: null,
      callerTitle: "Human Delegation 1",
      callerBotId: "ops-team",
      callerThreadId: "thr_del_h1",
      depth: 2,
      delegationChain: ["ops-personal", "ops-team", "ops-personal"],
      botId: "ops-personal",
      botName: "OPS Personal",
      botThreadId: "thr_del_h2",
      botAgentId: "ag_del_h2",
      actorMemberId: "alice",
      taskSummary: "h2",
      intent: "task",
      mode: "async",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt: ts,
      updatedAt: ts,
      completedAt: null,
    });

    // Chain 2: schedule -> del_s1 -> del_s2 (leaked createdByMemberId="alice" MUST still fail closed)
    memoryStore.upsertThread({
      threadId: "thr_sched_root",
      botId: "ops-personal",
      agentId: "ag_sched_root",
      title: "Auto · Daily Check",
      isPrimary: false,
      kind: "schedule",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    memoryStore.upsertThread({
      threadId: "thr_del_s1",
      botId: "ops-team",
      agentId: "ag_del_s1",
      title: "Sched Delegation 1",
      isPrimary: false,
      kind: "delegation",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    memoryStore.upsertThread({
      threadId: "thr_del_s2",
      botId: "ops-personal",
      agentId: "ag_del_s2",
      title: "Sched Delegation 2",
      isPrimary: false,
      kind: "delegation",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    memoryStore.createDelegation({
      delegationId: "del_s1",
      callerAgentId: "ag_sched_root",
      callerWorkspaceId: null,
      callerTitle: "Auto · Daily Check",
      callerBotId: "ops-personal",
      callerThreadId: "thr_sched_root",
      depth: 1,
      delegationChain: ["ops-personal", "ops-team"],
      botId: "ops-team",
      botName: "OPS Team",
      botThreadId: "thr_del_s1",
      botAgentId: "ag_del_s1",
      actorMemberId: "alice",
      taskSummary: "s1",
      intent: "task",
      mode: "async",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt: ts,
      updatedAt: ts,
      completedAt: null,
    });
    memoryStore.createDelegation({
      delegationId: "del_s2",
      callerAgentId: "ag_del_s1",
      callerWorkspaceId: null,
      callerTitle: "Sched Delegation 1",
      callerBotId: "ops-team",
      callerThreadId: "thr_del_s1",
      depth: 2,
      delegationChain: ["ops-personal", "ops-team", "ops-personal"],
      botId: "ops-personal",
      botName: "OPS Personal",
      botThreadId: "thr_del_s2",
      botAgentId: "ag_del_s2",
      actorMemberId: "alice",
      taskSummary: "s2",
      intent: "task",
      mode: "async",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt: ts,
      updatedAt: ts,
      completedAt: null,
    });

    const aliceMeta = {
      id: "alice",
      name: "Alice Chen",
      email: "alice@ezcloud.cc",
      kind: "member" as const,
      assignedAt: ts,
    };
    const wsPaseo = {
      workspaces: {
        list: async () => ({
          items: [
            {
              id: "ws_del_alice",
              workspaceDirectory: wtDir,
              projectRootPath: wtDir,
              metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceMeta },
              labels: [],
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (id: string) => ({
          current: () =>
            id === "ws_del_alice"
              ? {
                  id,
                  workspaceDirectory: wtDir,
                  projectRootPath: wtDir,
                  metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceMeta },
                  labels: [],
                }
              : null,
          refresh: async () =>
            id === "ws_del_alice"
              ? {
                  id,
                  workspaceDirectory: wtDir,
                  projectRootPath: wtDir,
                  metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceMeta },
                  labels: [],
                }
              : null,
        }),
      },
      agents: { ref: () => ({ current: () => null, setMetadata: async () => {} }) },
    } as unknown as PluginHookContext["paseo"];

    const attributionGuard = new AttributionGuard({
      secretStore,
      gitConfigurator: configurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
      giteaUdsServer: udsServer,
      hubLeaseBroker: broker,
      getHostId: () => "host-del",
      getHubUrl: () => hubUrl,
    });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      gitConfigurator: configurator,
      attributionGuard,
      hubLeaseBroker: broker,
      giteaUdsServer: udsServer,
      getHostId: () => "host-del",
      getHubUrl: () => hubUrl,
      getRosterMembers: () => secretStore.getEffectiveRoster([]),
    });
    const ctx = { paseo: wsPaseo } as unknown as Parameters<BotRuntime["handleAgentOpenBefore"]>[1];

    // 1. Schedule-originated 2-hop delegation on Alice's claimed worktree MUST fail closed (no IPC, no lease, no ownerMemberId fallback)
    const schedDelOpen = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_del_s2",
          workspaceId: "ws_del_alice",
          provider: "codex",
          cwd: wtDir,
          reason: "create",
          purpose: "interactive",
          title: "Sched Delegation 2",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "ops-personal",
            [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "personal",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_del_s2",
          },
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      ctx,
    );
    expect(schedDelOpen?.env.TEAM_COLLAB_CRED_SOCK).toBeUndefined();
    expect(schedDelOpen?.env.TEAM_COLLAB_CRED_IPC_TOKEN).toBeUndefined();
    expect(udsServer.getSessionByAgentId("ag_del_s2")).toBeNull();
    expect(postBodies).toHaveLength(0);
    expect(schedDelOpen?.appendSystemPrompt?.join("\n")).toContain("缺少明确的触发成员身份");

    // 2. Human-initiated delegation running in bot data dir (non-Gitea dir) does NOT forge workspaceOwnerId or inject IPC env
    const botDir = path.join(dataDir, "bots", "ops-personal");
    fs.mkdirSync(botDir, { recursive: true });
    const botDirOpen = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_del_h2_botdir",
          workspaceId: null,
          provider: "codex",
          cwd: botDir,
          reason: "create",
          purpose: "interactive",
          title: "Human Delegation Bot Dir",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "ops-personal",
            [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "personal",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_del_h2",
          },
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      ctx,
    );
    expect(botDirOpen?.env.TEAM_COLLAB_CRED_SOCK).toBeUndefined();
    expect(botDirOpen?.env.TEAM_COLLAB_CRED_IPC_TOKEN).toBeUndefined();
    expect(udsServer.getSessionByAgentId("ag_del_h2_botdir")).toBeNull();

    // 3. Human-initiated 2-hop delegation on Alice's claimed worktree injects IPC env and initiates Hub lease approval
    const humanDelOpen = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_del_h2",
          workspaceId: "ws_del_alice",
          provider: "codex",
          cwd: wtDir,
          reason: "create",
          purpose: "interactive",
          title: "Human Delegation 2",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "ops-personal",
            [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "personal",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_del_h2",
          },
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      ctx,
    );
    expect(humanDelOpen?.env.TEAM_COLLAB_CRED_SOCK).toBe(udsServer.socketPath);
    expect(humanDelOpen?.env.TEAM_COLLAB_CRED_IPC_TOKEN).toBeTruthy();
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]).toMatchObject({
      lease_kind: "git_gitea",
      member_id: "42",
      repo_slugs: ["codevai/del-app"],
    });

    // 4. Connected helper with valid IPC env but NO approved lease reports Hub lease prompt (NOT MISSING_SESSION_IPC)
    const connectedNoLease = await runProcessAsync(
      process.execPath,
      [path.join(dataDir, "bin", "git-cred-uds.mjs"), "get"],
      {
        cwd: wtDir,
        input: "protocol=https\nhost=git.ezcloud.cc\npath=codevai/del-app.git\n\n",
        env: {
          PATH: process.env.PATH,
          TEAM_COLLAB_CRED_SOCK: humanDelOpen!.env.TEAM_COLLAB_CRED_SOCK,
          TEAM_COLLAB_CRED_IPC_TOKEN: humanDelOpen!.env.TEAM_COLLAB_CRED_IPC_TOKEN,
        },
      },
    );
    expect(connectedNoLease.status).toBe(1);
    expect(connectedNoLease.stderr).not.toContain("MISSING_SESSION_IPC");
    expect(connectedNoLease.stderr).toContain("POLL_ATTEMPTS_EXHAUSTED");
    expect(connectedNoLease.stderr).toContain(
      "https://hub.ezcloud.test/#/team-bots/approvals?approvalId=appr_del_pending_1",
    );
  });

  it("prevents team bot ownerMemberId fallback in ensureDelegationThread and passes triggeredBy metadata for pre-upsertThread agent.open.before", async () => {
    const mainRepo = path.join(tmpRoot, "race-main");
    const wtDir = path.join(tmpRoot, "race-wt");
    fs.mkdirSync(mainRepo, { recursive: true });
    git(mainRepo, ["init", "-b", "main"]);
    git(mainRepo, ["config", "user.name", "Init"]);
    git(mainRepo, ["config", "user.email", "init@ezcloud.cc"]);
    git(mainRepo, ["remote", "add", "origin", "https://git.ezcloud.cc/codevai/race-app.git"]);
    fs.writeFileSync(path.join(mainRepo, "a.txt"), "a\n", "utf8");
    git(mainRepo, ["add", "a.txt"]);
    git(mainRepo, ["commit", "-m", "init"]);
    git(mainRepo, ["worktree", "add", "-b", "feat/race", wtDir]);

    const hubUrl = "https://hub.ezcloud.test";
    const postBodies: Array<Record<string, unknown>> = [];
    const broker = new HubLeaseBroker({
      loadCredentials: () => ({
        ok: true,
        hub: {
          hubUrl,
          envId: 22,
          envSlug: "race-env",
          envCredential: "cdah_env_race_test",
        },
      }),
      fetchImpl: (async (url, init) => {
        if (String(url).endsWith("/ephemeral-keys") && init?.method === "POST") {
          postBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return new Response(
            JSON.stringify({
              status: "approval_pending",
              approval_id: "appr_race_1",
              expires_at: new Date(Date.now() + 600_000).toISOString(),
              provider: "builtin_web",
            }),
            { status: 202, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ status: "approval_pending" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
      maxPollAttempts: 1,
      pollRetryDelayMs: 5,
    });
    disposables.push(() => broker.dispose());

    const configurator = new GitConfigurator({
      secretStore,
      hostTeaConfigPaths: [],
      hostGtConfigDirs: [],
      realGtBin: path.join(tmpRoot, "missing-gt"),
      realTeaBin: path.join(tmpRoot, "missing-tea"),
    });
    configurator.ensureStaticUdsHelpers();

    const udsServer = new GiteaUdsServer({
      dataDir,
      hubLeaseBroker: broker,
      getRoster: () => secretStore.getEffectiveRoster([]),
      getHubUrl: () => hubUrl,
    });
    await udsServer.start();
    disposables.push(() => udsServer.dispose());

    const botStore = new BotStore({ dataDir });
    const memoryStore = new BotMemoryStore(botStore);
    disposables.push(() => memoryStore.close());

    const teamBot = botStore.upsertBot(
      makeBotDefinition({
        id: "team-race",
        name: "Team Race",
        scope: "team",
        ownerMemberId: "jerry",
      }),
    );
    const personalBot = botStore.upsertBot(
      makeBotDefinition({
        id: "personal-race",
        name: "Personal Race",
        scope: "personal",
        ownerMemberId: "alice",
      }),
    );

    const createdRequests: Array<{ metadata?: Record<string, unknown> }> = [];
    let createSeq = 0;
    const ts = "2026-12-24T12:00:00.000Z";
    const aliceMeta = {
      id: "alice",
      name: "Alice Chen",
      email: "alice@ezcloud.cc",
      kind: "member" as const,
      assignedAt: ts,
    };
    const racePaseo = {
      workspaces: {
        list: async () => ({
          items: [
            {
              id: "ws_race_alice",
              workspaceDirectory: wtDir,
              projectRootPath: wtDir,
              metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceMeta },
              labels: [],
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (id: string) => ({
          current: () =>
            id === "ws_race_alice"
              ? {
                  id,
                  workspaceDirectory: wtDir,
                  projectRootPath: wtDir,
                  metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceMeta },
                  labels: [],
                }
              : null,
          refresh: async () =>
            id === "ws_race_alice"
              ? {
                  id,
                  workspaceDirectory: wtDir,
                  projectRootPath: wtDir,
                  metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceMeta },
                  labels: [],
                }
              : null,
        }),
      },
      agents: {
        create: async (req: { metadata?: Record<string, unknown> }) => {
          createdRequests.push(req);
          createSeq += 1;
          return { id: `ag_race_${createSeq}` };
        },
        ref: () => ({ current: () => null, setMetadata: async () => {} }),
      },
    } as unknown as PluginHookContext["paseo"];

    const attributionGuard = new AttributionGuard({
      secretStore,
      gitConfigurator: configurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
      giteaUdsServer: udsServer,
      hubLeaseBroker: broker,
      getHostId: () => "host-race",
      getHubUrl: () => hubUrl,
    });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      gitConfigurator: configurator,
      attributionGuard,
      hubLeaseBroker: broker,
      giteaUdsServer: udsServer,
      getHostId: () => "host-race",
      getHubUrl: () => hubUrl,
      getRosterMembers: () => secretStore.getEffectiveRoster([]),
    });

    // 1. team bot WITHOUT actorMemberId -> createdByMemberId MUST be null, NO ownerMemberId fallback, NO triggeredBy metadata
    const teamNoActor = await runtime.ensureDelegationThread({
      bot: teamBot,
      callerAgentId: "ag_caller_no_actor",
      taskSummary: "no actor task",
      actorMemberId: null,
      threadMode: "new_thread",
      paseo: racePaseo,
    });
    expect(teamNoActor.createdByMemberId).toBeNull();
    expect(createdRequests[0]?.metadata?.[TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY]).toBeUndefined();

    // 2. team bot WITH explicit actorMemberId -> createdByMemberId="alice" and metadata carries triggeredBy="alice"
    const teamAlice = await runtime.ensureDelegationThread({
      bot: teamBot,
      callerAgentId: "ag_caller_alice",
      taskSummary: "alice task",
      actorMemberId: "alice",
      threadMode: "new_thread",
      paseo: racePaseo,
    });
    expect(teamAlice.createdByMemberId).toBe("alice");
    expect(createdRequests[1]?.metadata?.[TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY]).toBe("alice");

    // 3. personal bot WITHOUT actorMemberId retains original fallback to ownerMemberId
    const personalNoActor = await runtime.ensureDelegationThread({
      bot: personalBot,
      callerAgentId: "ag_caller_personal",
      taskSummary: "personal task",
      actorMemberId: null,
      threadMode: "new_thread",
      paseo: racePaseo,
    });
    expect(personalNoActor.createdByMemberId).toBe("alice");

    // 4. schedule thread NEVER writes triggeredBy metadata into agent creation request
    await runtime.ensureDedicatedScheduleThread(
      personalBot,
      { id: "sched_race", name: "Daily Race Check" },
      racePaseo,
    );
    expect(createdRequests[3]?.metadata?.[TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY]).toBeUndefined();

    // 5. Pre-upsertThread agent.open.before race: thread does NOT exist in SQLite yet
    const ctx = { paseo: racePaseo } as unknown as PluginHookContext;

    const preUpsertHuman = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_pre_human",
          workspaceId: "ws_race_alice",
          provider: "codex",
          cwd: wtDir,
          reason: "create",
          purpose: "interactive",
          title: "Pre Upsert Human Delegation",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "team-race",
            [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "team",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_del_not_persisted_yet",
            [TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY]: "alice",
          },
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      ctx,
    );
    expect(preUpsertHuman?.env.TEAM_COLLAB_CRED_SOCK).toBe(udsServer.socketPath);
    expect(preUpsertHuman?.env.TEAM_COLLAB_CRED_IPC_TOKEN).toBeTruthy();
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]).toMatchObject({
      lease_kind: "git_gitea",
      member_id: "42",
      repo_slugs: ["codevai/race-app"],
    });

    // 6. schedule thread EVEN WITH spoofed/stale triggeredBy metadata MUST stay fail-closed
    const preUpsertSched = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_pre_sched",
          workspaceId: "ws_race_alice",
          provider: "codex",
          cwd: wtDir,
          reason: "create",
          purpose: "interactive",
          title: "Pre Upsert Schedule",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "team-race",
            [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "team",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_sched_not_persisted",
            [TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY]: "alice",
          },
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      ctx,
    );
    expect(preUpsertSched?.env.TEAM_COLLAB_CRED_SOCK).toBeUndefined();
    expect(preUpsertSched?.env.TEAM_COLLAB_CRED_IPC_TOKEN).toBeUndefined();
    expect(udsServer.getSessionByAgentId("ag_pre_sched")).toBeNull();
    expect(postBodies).toHaveLength(1);

    // 7. system-bot triggeredBy metadata is ignored and stays fail-closed
    const preUpsertSysBot = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_pre_sysbot",
          workspaceId: "ws_race_alice",
          provider: "codex",
          cwd: wtDir,
          reason: "create",
          purpose: "interactive",
          title: "Pre Upsert SysBot",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "team-race",
            [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "team",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_del_sysbot",
            [TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY]: "system-bot",
          },
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      ctx,
    );
    expect(preUpsertSysBot?.env.TEAM_COLLAB_CRED_SOCK).toBeUndefined();
    expect(preUpsertSysBot?.env.TEAM_COLLAB_CRED_IPC_TOKEN).toBeUndefined();
    expect(postBodies).toHaveLength(1);

    // 8. M-2: persisted sourceThread with createdByMemberId=null MUST NOT be escalated by metadata
    memoryStore.upsertThread({
      threadId: "thr_del_persisted_null",
      botId: "team-race",
      agentId: "ag_persisted_null",
      title: "Persisted Null Creator",
      isPrimary: false,
      kind: "delegation",
      createdByMemberId: null,
      createdAt: ts,
      lastActivityAt: ts,
    });
    const persistedNullOpen = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_persisted_null",
          workspaceId: "ws_race_alice",
          provider: "codex",
          cwd: wtDir,
          reason: "resume",
          purpose: "interactive",
          title: "Persisted Null Creator",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "team-race",
            [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "team",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_del_persisted_null",
            [TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY]: "alice",
          },
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      ctx,
    );
    expect(persistedNullOpen?.env.TEAM_COLLAB_CRED_SOCK).toBeUndefined();
    expect(persistedNullOpen?.env.TEAM_COLLAB_CRED_IPC_TOKEN).toBeUndefined();
    expect(postBodies).toHaveLength(1);

    // 9. L-1: cycle and >16-hop delegation chains fail closed as isScheduledRun=true
    memoryStore.upsertThread({
      threadId: "thr_del_cyc_a",
      botId: "personal-race",
      agentId: "ag_cyc_a",
      title: "Cycle A",
      isPrimary: false,
      kind: "delegation",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    memoryStore.upsertThread({
      threadId: "thr_del_cyc_b",
      botId: "personal-race",
      agentId: "ag_cyc_b",
      title: "Cycle B",
      isPrimary: false,
      kind: "delegation",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    memoryStore.createDelegation({
      delegationId: "del_cyc_ab",
      callerAgentId: "ag_cyc_a",
      callerWorkspaceId: null,
      callerTitle: "Cycle A",
      callerBotId: "personal-race",
      callerThreadId: "thr_del_cyc_a",
      depth: 1,
      delegationChain: ["personal-race"],
      botId: "personal-race",
      botName: "Personal Race",
      botThreadId: "thr_del_cyc_b",
      botAgentId: "ag_cyc_b",
      actorMemberId: "alice",
      taskSummary: "ab",
      intent: "task",
      mode: "async",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt: ts,
      updatedAt: ts,
      completedAt: null,
    });
    memoryStore.createDelegation({
      delegationId: "del_cyc_ba",
      callerAgentId: "ag_cyc_b",
      callerWorkspaceId: null,
      callerTitle: "Cycle B",
      callerBotId: "personal-race",
      callerThreadId: "thr_del_cyc_b",
      depth: 2,
      delegationChain: ["personal-race"],
      botId: "personal-race",
      botName: "Personal Race",
      botThreadId: "thr_del_cyc_a",
      botAgentId: "ag_cyc_a",
      actorMemberId: "alice",
      taskSummary: "ba",
      intent: "task",
      mode: "async",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt: ts,
      updatedAt: ts,
      completedAt: null,
    });
    const cycleOpen = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_cyc_a",
          workspaceId: "ws_race_alice",
          provider: "codex",
          cwd: wtDir,
          reason: "create",
          purpose: "interactive",
          title: "Cycle A",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "personal-race",
            [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "personal",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_del_cyc_a",
          },
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      ctx,
    );
    expect(cycleOpen?.env.TEAM_COLLAB_CRED_SOCK).toBeUndefined();
    expect(cycleOpen?.env.TEAM_COLLAB_CRED_IPC_TOKEN).toBeUndefined();
    expect(postBodies).toHaveLength(1);

    // >16-hop chain
    for (let i = 0; i <= 17; i += 1) {
      memoryStore.upsertThread({
        threadId: `thr_del_hop_${i}`,
        botId: "personal-race",
        agentId: `ag_hop_${i}`,
        title: `Hop ${i}`,
        isPrimary: false,
        kind: "delegation",
        createdByMemberId: "alice",
        createdAt: ts,
        lastActivityAt: ts,
      });
      if (i > 0) {
        memoryStore.createDelegation({
          delegationId: `del_hop_${i}`,
          callerAgentId: `ag_hop_${i - 1}`,
          callerWorkspaceId: null,
          callerTitle: `Hop ${i - 1}`,
          callerBotId: "personal-race",
          callerThreadId: `thr_del_hop_${i - 1}`,
          depth: i,
          delegationChain: ["personal-race"],
          botId: "personal-race",
          botName: "Personal Race",
          botThreadId: `thr_del_hop_${i}`,
          botAgentId: `ag_hop_${i}`,
          actorMemberId: "alice",
          taskSummary: `hop ${i}`,
          intent: "task",
          mode: "async",
          status: "running",
          verdict: null,
          resultSummary: null,
          callbackDelivered: false,
          createdAt: ts,
          updatedAt: ts,
          completedAt: null,
        });
      }
    }
    const hopOpen = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_hop_17",
          workspaceId: "ws_race_alice",
          provider: "codex",
          cwd: wtDir,
          reason: "create",
          purpose: "interactive",
          title: "Hop 17",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "personal-race",
            [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "personal",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_del_hop_17",
          },
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      ctx,
    );
    expect(hopOpen?.env.TEAM_COLLAB_CRED_SOCK).toBeUndefined();
    expect(hopOpen?.env.TEAM_COLLAB_CRED_IPC_TOKEN).toBeUndefined();
    expect(postBodies).toHaveLength(1);

    // 10. M-1: relay continuation of a schedule-originated personal bot thread stays kind="schedule", createdByMemberId=null, fail-closed
    memoryStore.upsertThread({
      threadId: "thr_sched_relay_root",
      botId: "personal-race",
      agentId: "ag_sched_relay_root",
      title: "Auto · Relay Source",
      isPrimary: false,
      kind: "schedule",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    memoryStore.upsertThread({
      threadId: "thr_del_relay_src",
      botId: "personal-race",
      agentId: "ag_del_relay_src",
      title: "Sched Del For Relay",
      isPrimary: false,
      kind: "delegation",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    memoryStore.createDelegation({
      delegationId: "del_relay_src",
      callerAgentId: "ag_sched_relay_root",
      callerWorkspaceId: null,
      callerTitle: "Auto · Relay Source",
      callerBotId: "personal-race",
      callerThreadId: "thr_sched_relay_root",
      depth: 1,
      delegationChain: ["personal-race"],
      botId: "personal-race",
      botName: "Personal Race",
      botThreadId: "thr_del_relay_src",
      botAgentId: "ag_del_relay_src",
      actorMemberId: "alice",
      taskSummary: "relay src",
      intent: "task",
      mode: "async",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt: ts,
      updatedAt: ts,
      completedAt: null,
    });
    const baseRouting = cloneDefaultHostModelRoutingSettings();
    const routingSettings = {
      ...baseRouting,
      enabled: true,
      catalog: {
        "claude/sonnet": {
          enabled: true,
          family: "anthropic",
          tier: "standard" as const,
          caps: { tools: true },
          excludePresets: [],
        },
        "codex/gpt-5": {
          enabled: true,
          family: "openai",
          tier: "standard" as const,
          caps: { tools: true },
          excludePresets: [],
        },
      },
      presets: {
        ...baseRouting.presets,
        impl: {
          ...baseRouting.presets.impl!,
          primary: "claude/sonnet",
          fallbackChain: [{ provider: "codex/gpt-5", strategy: "peer_first" as const }],
          firstByteTimeoutSec: 5,
        },
      },
    };
    const breaker = new ProviderCircuitBreaker({
      getSettings: () => routingSettings.circuitBreaker,
    });
    const failover = new RoutingFailoverManager({ circuitBreaker: breaker });
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => routingSettings,
      circuitBreaker: breaker,
    });
    const relayRuntime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      gitConfigurator: configurator,
      attributionGuard,
      hubLeaseBroker: broker,
      giteaUdsServer: udsServer,
      modelRouter: router,
      routingFailover: failover,
      getHostModelRoutingSettings: () => routingSettings,
      getHostId: () => "host-race",
      getHubUrl: () => hubUrl,
      getRosterMembers: () => secretStore.getEffectiveRoster([]),
    });
    const relayPaseo = {
      ...racePaseo,
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "claude",
              enabled: true,
              status: "ready",
              models: [{ id: "sonnet" }],
              modes: [{ id: "auto", isUnattended: true }],
            },
            {
              provider: "codex",
              enabled: true,
              status: "ready",
              models: [{ id: "gpt-5" }],
              modes: [{ id: "auto", isUnattended: true }],
            },
          ],
        }),
      },
      agents: {
        create: async (req: { metadata?: Record<string, unknown> }) => {
          createdRequests.push(req);
          createSeq += 1;
          return { id: `ag_relay_new_${createSeq}` };
        },
        ref: () => ({
          current: () => null,
          send: async () => {},
          archive: async () => {},
          setMetadata: async () => {},
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    const relayRes = await relayRuntime.rolloverThreadForProviderRelay({
      botId: "personal-race",
      sourceThreadId: "thr_del_relay_src",
      sourceAgentId: "ag_del_relay_src",
      failedProvider: "claude/sonnet",
      reason: "quota:429",
      explicitProvider: "codex/gpt-5",
      paseo: relayPaseo,
    });
    expect(relayRes.relayed).toBe(true);
    const relayedThread = memoryStore.getThread(relayRes.newThreadId!);
    expect(relayedThread?.kind).toBe("schedule");
    expect(relayedThread?.createdByMemberId).toBeNull();
    const relayOpen = await relayRuntime.handleAgentOpenBefore(
      {
        request: {
          agentId: relayRes.newAgentId!,
          workspaceId: "ws_race_alice",
          provider: "codex",
          cwd: wtDir,
          reason: "create",
          purpose: "interactive",
          title: relayedThread!.title,
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "personal-race",
            [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "personal",
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: relayRes.newThreadId!,
          },
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      ctx,
    );
    expect(relayOpen?.env.TEAM_COLLAB_CRED_SOCK).toBeUndefined();
    expect(relayOpen?.env.TEAM_COLLAB_CRED_IPC_TOKEN).toBeUndefined();
    expect(postBodies).toHaveLength(1);
  });

  it("sends readable Chinese purpose and workspace_name (omitting bot_name and task_title) from AttributionGuard.handleAgentOpenBefore", async () => {
    const mainRepo = path.join(tmpRoot, "ag-meta-main");
    const wtDir = path.join(tmpRoot, "ag-meta-wt");
    fs.mkdirSync(mainRepo, { recursive: true });
    git(mainRepo, ["init", "-b", "main"]);
    git(mainRepo, ["config", "user.name", "Init"]);
    git(mainRepo, ["config", "user.email", "init@ezcloud.cc"]);
    git(mainRepo, ["remote", "add", "origin", "https://git.ezcloud.cc/codevai/human-app.git"]);
    fs.writeFileSync(path.join(mainRepo, "a.txt"), "a\n", "utf8");
    git(mainRepo, ["add", "a.txt"]);
    git(mainRepo, ["commit", "-m", "init"]);
    git(mainRepo, ["worktree", "add", "-b", "feat/human-meta", wtDir]);

    secretStore.upsertMember({
      id: "alice",
      name: "Alice Chen",
      email: "alice@ezcloud.cc",
      teams: ["core"],
      hubUserId: 42,
      enabled: true,
    });

    const hubUrl = "https://hub.ezcloud.test";
    const postBodies: Array<Record<string, unknown>> = [];
    const broker = new HubLeaseBroker({
      loadCredentials: () => ({
        ok: true,
        hub: {
          hubUrl,
          envId: 21,
          envSlug: "human-env",
          envCredential: "cdah_env_human_test",
        },
      }),
      fetchImpl: (async (url, init) => {
        if (String(url).endsWith("/ephemeral-keys") && init?.method === "POST") {
          const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
          postBodies.push(parsed);
          return new Response(
            JSON.stringify({
              status: "active",
              lease_id: "ekl_human_meta_1",
              redeem_token: "rt_human_meta_1",
              expires_at: new Date(Date.now() + 900_000).toISOString(),
              repo_scopes: ["codevai/human-app"],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
    });
    disposables.push(() => broker.dispose());

    const configurator = new GitConfigurator({
      secretStore,
      hostTeaConfigPaths: [],
      hostGtConfigDirs: [],
    });
    const udsServer = new GiteaUdsServer({
      dataDir,
      hubLeaseBroker: broker,
      getRoster: () => secretStore.getEffectiveRoster([]),
      getHubUrl: () => hubUrl,
      getHostId: () => "host-m4",
    });
    await udsServer.start();
    disposables.push(() => udsServer.dispose());

    const guard = new AttributionGuard({
      secretStore,
      gitConfigurator: configurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
      hubLeaseBroker: broker,
      giteaUdsServer: udsServer,
      getHostId: () => "host-m4",
      getHubUrl: () => hubUrl,
    });

    const fakePaseo = {
      workspaces: {
        ref: (id: string) => ({
          current: () =>
            id === "ws_human_meta"
              ? {
                  id: "ws_human_meta",
                  name: "feat/human-workspace-meta",
                  workspaceDirectory: wtDir,
                  projectRootPath: mainRepo,
                  metadata: {
                    [TEAM_COLLAB_OWNER_META_KEY]: {
                      id: "alice",
                      name: "Alice Chen",
                      email: "alice@ezcloud.cc",
                      kind: "member",
                      assignedAt: "2026-12-28T00:00:00.000Z",
                    },
                  },
                }
              : null,
          refresh: async () => null,
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    await guard.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_human_meta",
          workspaceId: "ws_human_meta",
          provider: "codex",
          cwd: wtDir,
          reason: "create",
          purpose: "interactive",
          title: "Session Title Must Not Be Task Title",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      { signal: new AbortController().signal, paseo: fakePaseo },
    );

    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]).toMatchObject({
      lease_kind: "git_gitea",
      member_id: "42",
      repo_slugs: ["codevai/human-app"],
      purpose: "会话启动申请 Gitea 仓库读写租约",
      workspace_name: "feat/human-workspace-meta",
    });
    expect(postBodies[0]!.purpose).not.toBe("agent.open.before");
    expect("bot_name" in postBodies[0]!).toBe(false);
    expect("task_title" in postBodies[0]!).toBe(false);
    const session = udsServer.getSessionByAgentId("ag_human_meta");
    expect(session?.workspaceName).toBe("feat/human-workspace-meta");
    expect(session?.botName).toBeNull();
    expect(session?.taskTitle).toBeNull();

    // L3: throwing workspaces.ref().current() must not fail agent.open.before and omits workspace_name
    guard.forgetWorkspace("ws_human_meta");
    const throwingPaseo = {
      workspaces: {
        ref: () => ({
          current: () => {
            throw new Error("workspace snapshot unavailable");
          },
          refresh: async () => null,
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    await guard.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_human_meta_err",
          workspaceId: "ws_human_meta_uncached",
          provider: "codex",
          cwd: wtDir,
          reason: "create",
          purpose: "interactive",
          title: "Session Title",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_OWNER_META_KEY]: {
              id: "alice",
              name: "Alice Chen",
              email: "alice@ezcloud.cc",
              kind: "member",
              assignedAt: "2026-12-28T00:00:00.000Z",
            },
          } as unknown as Record<string, string>,
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      { signal: new AbortController().signal, paseo: throwingPaseo },
    );
    expect(udsServer.getSessionByAgentId("ag_human_meta_err")?.workspaceName).toBeNull();
  });

  it("supports OPS bot_main_scoped session: no eager popup, on-demand approval, push redeem, and close revocation", async () => {
    const opsTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tc-ops-scoped-e2e-"));
    const dataDir = path.join(opsTmpRoot, "data");
    const botDataDir = path.join(opsTmpRoot, "bots", "bot-ops");
    fs.mkdirSync(botDataDir, { recursive: true });
    const repoDir = path.join(opsTmpRoot, "repos", "app");
    const wtDir = path.join(opsTmpRoot, "wt-ops-app");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Init"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "init@ezcloud.cc"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "README.md"), "# app\n");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
    execFileSync("git", ["remote", "add", "origin", "https://git.ezcloud.cc/acme/app.git"], {
      cwd: repoDir,
    });
    execFileSync("git", ["worktree", "add", "-b", "feat/ops", wtDir], { cwd: repoDir });

    const alice = {
      id: "alice",
      name: "Alice Chen",
      email: "alice@ezcloud.cc",
      enabled: true,
      hubUserId: 42,
    };
    const secretStore = new SecretStore({
      dataDir,
      hostTeaConfigPaths: [],
      hostGtConfigDirs: [],
    });
    secretStore.upsertMember(alice);
    const gitConfigurator = new GitConfigurator({ secretStore });
    gitConfigurator.ensureStaticUdsHelpers();
    await gitConfigurator.applyOwnerToWorktree(wtDir, alice, null);

    let approved = false;
    const approvedPoll = { resolve: () => {} };
    const approvedPollWait = new Promise<void>((resolve) => {
      approvedPoll.resolve = resolve;
    });
    const postBodies: Array<Record<string, unknown>> = [];
    const revokedIds: string[] = [];
    const mockNow = Date.now();
    const hubLeaseBroker = new HubLeaseBroker({
      now: () => mockNow,
      pollRetryDelayMs: 10,
      loadCredentials: () => ({
        ok: true,
        hub: {
          hubUrl: "https://hub.ezcloud.cc",
          envId: 1,
          envSlug: "dev-1",
          envCredential: "cdah_env_ops_e2e",
        },
      }),
      fetchImpl: (async (url, init) => {
        const method = init?.method ?? "GET";
        if (method === "DELETE") {
          revokedIds.push(decodeURIComponent(String(url).split("/").pop() ?? ""));
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (method === "GET" && String(url).includes("/ephemeral-keys/apr_ops_app")) {
          if (!approved) {
            await approvedPollWait;
          }
          return new Response(
            JSON.stringify({
              status: "active",
              lease_id: "lse_ops_app",
              approval_id: "apr_ops_app",
              redeem_token: "rt_ops_app",
              expires_at: new Date(mockNow + 1800_000).toISOString(),
              repo_scopes: ["acme/app"],
            }),
            { status: 200 },
          );
        }
        if (method === "POST" && String(url).endsWith("/ephemeral-keys")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          postBodies.push(body);
          if (!approved) {
            return new Response(
              JSON.stringify({
                status: "approval_pending",
                approval_id: "apr_ops_app",
                expires_at: new Date(mockNow + 1800_000).toISOString(),
                approval_expires_at: new Date(mockNow + 600_000).toISOString(),
              }),
              { status: 202 },
            );
          }
          return new Response(
            JSON.stringify({
              status: "active",
              lease_id: "lse_ops_app",
              approval_id: "apr_ops_app",
              redeem_token: "rt_ops_app",
              expires_at: new Date(mockNow + 1800_000).toISOString(),
              repo_scopes: ["acme/app"],
            }),
            { status: 200 },
          );
        }
        if (method === "POST" && String(url).includes("/redeem")) {
          return new Response(
            JSON.stringify({
              username: "alice",
              token: "gta_ops_redeemed_1",
              expires_at: new Date(mockNow + 600_000).toISOString(),
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ status: "expired" }), { status: 200 });
      }) as typeof fetch,
    });

    const udsServer = new GiteaUdsServer({
      dataDir,
      hubLeaseBroker,
      getRoster: () => [alice],
      giteaStrictHosts: ["git.ezcloud.cc"],
      getHubUrl: () => "https://hub.ezcloud.cc",
      getHostId: () => "host-ops",
      now: () => mockNow,
    });
    await udsServer.start();
    const botStore = new BotStore({ dataDir });
    const memoryStore = new BotMemoryStore(botStore);
    try {
      const baseGuardrails = makeBotDefinition({
        id: "tmp-base",
        name: "tmp",
        scope: "team",
      }).guardrails;
      const opsBot = botStore.upsertBot(
        makeBotDefinition({
          id: "bot-ops",
          name: "OPS",
          scope: "team",
          ownerMemberId: "bob", // Must NEVER be used as fallback
          guardrails: {
            ...baseGuardrails,
            allowedProjectKeys: ["app"],
          },
        }),
      );
      const ts = new Date(mockNow).toISOString();
      memoryStore.upsertThread({
        threadId: "thr_ops_main",
        botId: opsBot.id,
        agentId: "ag_ops_main",
        title: "OPS",
        isPrimary: true,
        kind: "human",
        createdByMemberId: "alice",
        createdAt: ts,
        lastActivityAt: ts,
      });

      const fakePaseo = {
        workspaces: {
          list: async () => ({
            entries: [
              {
                id: "ws_ops_app",
                name: "app",
                workspaceDirectory: wtDir,
                metadata: {
                  [TEAM_COLLAB_OWNER_META_KEY]: {
                    id: "alice",
                    name: "Alice Chen",
                    email: "alice@ezcloud.cc",
                    kind: "member",
                    assignedAt: ts,
                  },
                },
              },
            ],
            pageInfo: { hasMore: false },
          }),
          ref: () => ({
            current: () => ({ name: "app", workspaceDirectory: wtDir }),
            refresh: async () => null,
            setMetadata: async () => {},
          }),
        },
      } as unknown as PluginHookContext["paseo"];

      const guard = new AttributionGuard({
        secretStore,
        gitConfigurator,
        getPolicies: () =>
          ({
            enforceWorktreeOnCreate: true,
            blockUnclaimedGitCommitPush: true,
            allowSharedLocalCheckoutCommit: false,
            retentionDays: 90,
          }) as TeamCollabPolicies,
        getSettingsMembers: () => [alice],
        hubLeaseBroker,
        giteaUdsServer: udsServer,
        getHostId: () => "host-ops",
        getHubUrl: () => "https://hub.ezcloud.cc",
      });

      const runtime = new BotRuntime({
        botStore,
        memoryStore,
        secretStore,
        gitConfigurator,
        attributionGuard: guard,
        getRosterMembers: () => [alice],
        hubLeaseBroker,
        giteaUdsServer: udsServer,
        getHostId: () => "host-ops",
        getHubUrl: () => "https://hub.ezcloud.cc",
      });

      // Case 1: Interactive session with real triggeredByMemberId -> bot_main_scoped, ZERO eager POST
      const opened = await runtime.handleAgentOpenBefore(
        {
          request: {
            agentId: "ag_ops_main",
            workspaceId: null,
            provider: "codex",
            cwd: botDataDir,
            reason: "create",
            purpose: "interactive",
            title: "OPS",
            background: false,
            labels: {},
            metadata: {
              [TEAM_COLLAB_BOT_ID_META_KEY]: opsBot.id,
              [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "team",
              [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_ops_main",
              [TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY]: "alice",
            },
            tools: [],
            env: { PATH: "/usr/bin:/bin" },
            mcpServers: {},
          },
        },
        { signal: new AbortController().signal, paseo: fakePaseo },
      );
      expect(opened?.env?.TEAM_COLLAB_CRED_SOCK).toBeTruthy();
      expect(opened?.env?.TEAM_COLLAB_CRED_IPC_TOKEN).toBeTruthy();
      expect(postBodies).toHaveLength(0);
      const sess = udsServer.getSessionByAgentId("ag_ops_main");
      expect(sess?.sessionMode).toBe("bot_main_scoped");
      expect(sess?.repoSlugs).toEqual(["acme/app"]);
      expect(sess?.maxTtlSec).toBe(1800);

      // Case 2: First UDS request -> single-repo pending approval w/ approvalUrl
      const firstReq = await udsServer.handleRequest({
        ipcToken: opened!.env!.TEAM_COLLAB_CRED_IPC_TOKEN!,
        kind: "git_http",
        host: "git.ezcloud.cc",
        repoSlug: "acme/app",
      });
      expect(firstReq.ok).toBe(false);
      if (!firstReq.ok) {
        expect(firstReq.code).toBe("LEASE_PENDING_APPROVAL");
        expect(firstReq.approvalUrl).toContain("apr_ops_app");
      }
      expect(postBodies).toHaveLength(1);
      expect(postBodies[0]).toMatchObject({
        repo_slugs: ["acme/app"],
        ttl_sec: 1800,
        bot_name: "OPS",
      });

      // Case 3: Human approves -> background poll settles active -> retry succeeds & returns short-lived token
      approved = true;
      approvedPoll.resolve();
      for (let i = 0; i < 40; i += 1) {
        if (hubLeaseBroker.getActiveGitLease({ memberUserId: 42, repoSlug: "acme/app" })) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      const afterApprove = await udsServer.handleRequest({
        ipcToken: opened!.env!.TEAM_COLLAB_CRED_IPC_TOKEN!,
        kind: "git_http",
        host: "git.ezcloud.cc",
        repoSlug: "acme/app",
      });
      expect(afterApprove.ok).toBe(true);

      // Case 4: Close session -> forgets session & revokes scoped lease best-effort
      udsServer.forgetAgent("ag_ops_main");
      expect(udsServer.getSessionByAgentId("ag_ops_main")).toBeNull();
      await new Promise((r) => setTimeout(r, 20));
      expect(revokedIds).toContain("lse_ops_app");

      // Case 5: Missing triggeredByMemberId (team bot) must NOT fall back to ownerMemberId="bob"
      const noTriggerOpened = await runtime.handleAgentOpenBefore(
        {
          request: {
            agentId: "ag_ops_no_trigger",
            workspaceId: null,
            provider: "codex",
            cwd: botDataDir,
            reason: "create",
            purpose: "interactive",
            title: "OPS",
            background: false,
            labels: {},
            metadata: {
              [TEAM_COLLAB_BOT_ID_META_KEY]: opsBot.id,
              [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "team",
            },
            tools: [],
            env: { PATH: "/usr/bin:/bin" },
            mcpServers: {},
          },
        },
        { signal: new AbortController().signal, paseo: fakePaseo },
      );
      expect(noTriggerOpened?.env?.TEAM_COLLAB_CRED_SOCK).toBeUndefined();
      expect(udsServer.getSessionByAgentId("ag_ops_no_trigger")).toBeNull();

      // Case 6: Scheduled run must NOT register bot_main_scoped
      memoryStore.upsertThread({
        threadId: "thr_ops_sched",
        botId: opsBot.id,
        agentId: "ag_ops_sched",
        title: "OPS Scheduled",
        isPrimary: false,
        kind: "schedule",
        createdByMemberId: "alice",
        createdAt: ts,
        lastActivityAt: ts,
      });
      const schedOpened = await runtime.handleAgentOpenBefore(
        {
          request: {
            agentId: "ag_ops_sched",
            workspaceId: null,
            provider: "codex",
            cwd: botDataDir,
            reason: "create",
            purpose: "interactive",
            title: "OPS Scheduled",
            background: false,
            labels: {},
            metadata: {
              [TEAM_COLLAB_BOT_ID_META_KEY]: opsBot.id,
              [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "team",
              [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_ops_sched",
              [TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY]: "alice",
            },
            tools: [],
            env: { PATH: "/usr/bin:/bin" },
            mcpServers: {},
          },
        },
        { signal: new AbortController().signal, paseo: fakePaseo },
      );
      expect(schedOpened?.env?.TEAM_COLLAB_CRED_SOCK).toBeUndefined();
      expect(udsServer.getSessionByAgentId("ag_ops_sched")).toBeNull();

      // Case 7: Non-matching allowedProjectKeys (empty scopedRepoSlugs) must NOT register UDS or inject IPC
      const emptyBot = botStore.upsertBot(
        makeBotDefinition({
          id: "bot-ops-empty",
          name: "OPS Empty",
          scope: "team",
          ownerMemberId: "alice",
          guardrails: {
            ...baseGuardrails,
            allowedProjectKeys: ["unrelated-project"],
          },
        }),
      );
      memoryStore.upsertThread({
        threadId: "thr_ops_empty",
        botId: emptyBot.id,
        agentId: "ag_ops_empty",
        title: "OPS Empty",
        isPrimary: true,
        kind: "human",
        createdByMemberId: "alice",
        createdAt: ts,
        lastActivityAt: ts,
      });
      const emptyOpened = await runtime.handleAgentOpenBefore(
        {
          request: {
            agentId: "ag_ops_empty",
            workspaceId: null,
            provider: "codex",
            cwd: botDataDir,
            reason: "create",
            purpose: "interactive",
            title: "OPS Empty",
            background: false,
            labels: {},
            metadata: {
              [TEAM_COLLAB_BOT_ID_META_KEY]: emptyBot.id,
              [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "team",
              [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_ops_empty",
              [TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY]: "alice",
            },
            tools: [],
            env: { PATH: "/usr/bin:/bin" },
            mcpServers: {},
          },
        },
        { signal: new AbortController().signal, paseo: fakePaseo },
      );
      expect(emptyOpened?.env?.TEAM_COLLAB_CRED_SOCK).toBeUndefined();
      expect(emptyOpened?.env?.TEAM_COLLAB_CRED_IPC_TOKEN).toBeUndefined();
      expect(udsServer.getSessionByAgentId("ag_ops_empty")).toBeNull();
    } finally {
      memoryStore.close();
      await udsServer.dispose();
      await hubLeaseBroker.dispose();
      fs.rmSync(opsTmpRoot, { recursive: true, force: true });
    }
  });
});
