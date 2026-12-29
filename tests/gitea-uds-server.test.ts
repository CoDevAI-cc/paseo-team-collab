// @vitest-environment node
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatGiteaLeaseAuthPrompt } from "../server/gitea-lease-prompt.js";
import {
  createGiteaLeaseVerifier,
  GiteaUdsServer,
  type GiteaUdsResponse,
} from "../server/gitea-uds-server.js";
import type { HubCredentials } from "../server/hub-credentials.js";
import { HubLeaseBroker } from "../server/hub-lease-broker.js";
import { SYSTEM_BOT_MEMBER_ID, type TeamMemberProfile } from "../shared/contracts.js";

const HUB_URL = "https://hub.example.test";
const ENV_CREDENTIAL = "cdah_env_uds_test_secret_123456";
const DEFAULT_CREDS: HubCredentials = {
  hubUrl: HUB_URL,
  envCredential: ENV_CREDENTIAL,
  envId: 17,
  envSlug: "dev-mac-01",
};

const DEFAULT_ROSTER: TeamMemberProfile[] = [
  {
    id: "alice",
    name: "Alice",
    email: "alice@acme.example",
    teams: ["core"],
    hubUserId: 101,
    enabled: true,
  },
  {
    id: "bob",
    name: "Bob",
    email: "bob@acme.example",
    teams: ["core"],
    hubUserId: 202,
    enabled: true,
  },
  {
    id: "charlie",
    name: "Charlie",
    email: "charlie@acme.example",
    teams: ["core"],
    enabled: true,
  },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function sendUdsLine(socketPath: string, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath);
    const chunks: Buffer[] = [];
    client.on("connect", () => {
      client.write(payload);
    });
    client.on("data", (chunk) => {
      chunks.push(chunk);
    });
    client.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8").trim());
    });
    client.on("error", (err) => {
      reject(err);
    });
  });
}

async function sendUdsRequest(
  socketPath: string,
  req: Record<string, unknown>,
): Promise<GiteaUdsResponse> {
  const raw = await sendUdsLine(socketPath, `${JSON.stringify(req)}\n`);
  return JSON.parse(raw) as GiteaUdsResponse;
}

describe("formatGiteaLeaseAuthPrompt", () => {
  it("formats structured prompts with approval deep-link, Vault guidance, and lease_advisory honesty", () => {
    const pending = formatGiteaLeaseAuthPrompt({
      code: "LEASE_PENDING_APPROVAL",
      memberId: "alice",
      repoSlug: "acme/web",
      targetHost: "git.ezcloud.cc",
      hubUrl: `${HUB_URL}/`,
      approvalId: "apr_gitea 1/2",
    });
    expect(pending.code).toBe("LEASE_PENDING_APPROVAL");
    expect(pending.approvalUrl).toBe(
      `${HUB_URL}/#/team-bots/approvals?approvalId=${encodeURIComponent("apr_gitea 1/2")}`,
    );
    expect(pending.message).toContain("@alice");
    expect(pending.message).toContain("acme/web");
    expect(pending.message).toContain(pending.approvalUrl!);
    expect(pending.message).toContain("待审批链接有时效（过期需重新发起申请）");

    // Pending approval with distinct approvalExpiresAt (5m) and post-approval ttlSec (4h)
    const fixedNow = Date.parse("2026-12-25T10:00:00.000Z");
    const pendingWithWindow = formatGiteaLeaseAuthPrompt({
      code: "LEASE_PENDING_APPROVAL",
      memberId: "alice",
      repoSlug: "acme/web",
      targetHost: "git.ezcloud.cc",
      hubUrl: HUB_URL,
      approvalId: "eka_win_1",
      approvalExpiresAt: "2026-12-25T10:05:00.000Z",
      expiresAt: "2026-12-25T14:00:00.000Z",
      ttlSec: 14_400,
      nowMs: fixedNow,
    });
    expect(pendingWithWindow.code).toBe("LEASE_PENDING_APPROVAL");
    expect(pendingWithWindow.approvalUrl).toBe(
      `${HUB_URL}/#/team-bots/approvals?approvalId=eka_win_1`,
    );
    expect(pendingWithWindow.message).toContain("待审批窗口剩余 5m / 300s");
    expect(pendingWithWindow.message).toContain("2026-12-25T10:05:00.000Z");
    expect(pendingWithWindow.message).toContain("批准后租约有效期 4h / 14400s");

    // Pending approval with approvalTtlSec fallback when timestamp is absent
    const pendingWithApprovalTtl = formatGiteaLeaseAuthPrompt({
      code: "LEASE_PENDING_APPROVAL",
      memberId: "alice",
      repoSlug: "acme/web",
      hubUrl: HUB_URL,
      approvalId: "eka_ttl_fallback",
      approvalTtlSec: 300,
      ttlSec: 14_400,
    });
    expect(pendingWithApprovalTtl.message).toContain("待审批窗口有效期 5m / 300s");
    expect(pendingWithApprovalTtl.message).toContain("批准后租约有效期 4h / 14400s");
    expect(pendingWithApprovalTtl.approvalUrl).toBe(
      `${HUB_URL}/#/team-bots/approvals?approvalId=eka_ttl_fallback`,
    );

    // Pending approval with 30m and 60m dynamic Hub windows (must not hardcode 5m / 300s)
    const pending30m = formatGiteaLeaseAuthPrompt({
      code: "LEASE_PENDING_APPROVAL",
      memberId: "alice",
      repoSlug: "acme/web",
      hubUrl: HUB_URL,
      approvalId: "eka_win_30m",
      approvalExpiresAt: "2026-12-25T10:30:00.000Z",
      expiresAt: "2026-12-25T14:00:00.000Z",
      ttlSec: 14_400,
      nowMs: fixedNow,
    });
    expect(pending30m.message).toContain("待审批窗口剩余 30m / 1800s");
    expect(pending30m.message).toContain("2026-12-25T10:30:00.000Z");
    expect(pending30m.message).not.toContain("5m / 300s");

    const pending60m = formatGiteaLeaseAuthPrompt({
      code: "LEASE_PENDING_APPROVAL",
      memberId: "alice",
      repoSlug: "acme/web",
      hubUrl: HUB_URL,
      approvalId: "eka_win_60m",
      approvalExpiresAt: "2026-12-25T11:00:00.000Z",
      expiresAt: "2026-12-25T14:00:00.000Z",
      ttlSec: 14_400,
      nowMs: fixedNow,
    });
    expect(pending60m.message).toContain("待审批窗口剩余 1h / 3600s");
    expect(pending60m.message).toContain("2026-12-25T11:00:00.000Z");
    expect(pending60m.message).not.toContain("5m / 300s");

    // Pending approval whose window has already expired (remaining <= 0) suppresses dead link
    const pendingExpiredWindow = formatGiteaLeaseAuthPrompt({
      code: "LEASE_PENDING_APPROVAL",
      memberId: "alice",
      repoSlug: "acme/web",
      hubUrl: HUB_URL,
      approvalId: "eka_dead_win",
      approvalExpiresAt: "2026-12-25T09:59:59.000Z",
      ttlSec: 14_400,
      nowMs: fixedNow,
    });
    expect(pendingExpiredWindow.code).toBe("LEASE_PENDING_APPROVAL");
    expect(pendingExpiredWindow.approvalUrl).toBeUndefined();
    expect(pendingExpiredWindow.message).toContain("待审批窗口已过期，需重新发起审批");
    expect(pendingExpiredWindow.message).toContain("批准后租约有效期 4h / 14400s");
    expect(pendingExpiredWindow.message).not.toContain("eka_dead_win");

    // LEASE_EXPIRED / APPROVAL_EXPIRED / LEASE_REVOKED suppress stale approvalUrl
    for (const staleCode of ["LEASE_EXPIRED", "APPROVAL_EXPIRED", "LEASE_REVOKED"] as const) {
      const stalePrompt = formatGiteaLeaseAuthPrompt({
        code: staleCode,
        memberId: "alice",
        repoSlug: "acme/web",
        hubUrl: HUB_URL,
        approvalId: "eka_stale_old",
        expiresAt: "2026-12-25T09:50:00.000Z",
        ttlSec: 14_400,
        nowMs: fixedNow,
      });
      expect(stalePrompt.code).toBe(staleCode);
      expect(stalePrompt.approvalUrl).toBeUndefined();
      expect(stalePrompt.message).not.toContain("eka_stale_old");
    }

    const vaultMissing = formatGiteaLeaseAuthPrompt({
      code: "GIT_CREDENTIAL_NOT_CONFIGURED",
      memberId: "alice",
      repoSlug: "acme/web",
      hubUrl: HUB_URL,
      expiresAtScope: "lease_advisory",
      forgeEnforcedExpiry: false,
      expiresAt: "2026-12-24T14:00:00.000Z",
    });
    expect(vaultMissing.message).toContain("Vault");
    expect(vaultMissing.message).toContain("PAT");
    expect(vaultMissing.leaseAdvisoryNote).toContain("lease_advisory");
    expect(vaultMissing.leaseAdvisoryNote).toContain("forge_enforced_expiry=false");
    expect(vaultMissing.message).toContain(vaultMissing.leaseAdvisoryNote!);

    const allCodes = [
      "MISSING_TRIGGERED_BY_MEMBER",
      "HUB_USER_UNBOUND",
      "LEASE_MISSING",
      "LEASE_EXPIRED",
      "LEASE_REVOKED",
      "REPO_SCOPE_DENIED",
      "LEASE_USER_MISMATCH",
    ] as const;
    for (const code of allCodes) {
      const formatted = formatGiteaLeaseAuthPrompt({
        code,
        memberId: "alice",
        repoSlug: "acme/web",
        hubUserId: 101,
        leaseMemberUserId: 202,
        allowedRepoSlugs: ["acme/other"],
        hubUrl: HUB_URL,
        approvalId: "apr_1",
      });
      expect(formatted.code).toBe(code);
      expect(formatted.message.length).toBeGreaterThan(20);
    }
  });
});

describe("GiteaUdsServer & createGiteaLeaseVerifier", () => {
  const servers: GiteaUdsServer[] = [];
  const brokers: HubLeaseBroker[] = [];
  let tmpDataDir: string;

  beforeEach(() => {
    // Keep path short (< 104 bytes) for macOS Unix domain socket limits.
    tmpDataDir = fs.mkdtempSync(path.join("/tmp", "tc-uds-"));
  });

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.dispose();
    }
    while (brokers.length > 0) {
      await brokers.pop()!.dispose();
    }
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  });

  function trackBroker(broker: HubLeaseBroker): HubLeaseBroker {
    brokers.push(broker);
    return broker;
  }

  function trackServer(server: GiteaUdsServer): GiteaUdsServer {
    servers.push(server);
    return server;
  }

  it("enforces 0o700 run dir, 0o600 socket mode, rejects symlink escape, cleans stale socket, and unlinks on dispose", async () => {
    const broker = trackBroker(
      new HubLeaseBroker({
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
      }),
    );

    // 1. Symlink escape detection on <dataDir>/run
    const escapeTarget = fs.mkdtempSync(path.join("/tmp", "tc-esc-"));
    try {
      const symlinkDataDir = fs.mkdtempSync(path.join("/tmp", "tc-sym-"));
      try {
        fs.symlinkSync(escapeTarget, path.join(symlinkDataDir, "run"));
        const badServer = trackServer(
          new GiteaUdsServer({
            dataDir: symlinkDataDir,
            hubLeaseBroker: broker,
            getRoster: () => DEFAULT_ROSTER,
            pid: 424242,
          }),
        );
        await expect(badServer.start()).rejects.toThrow(/symlink|Unsafe run directory/i);
      } finally {
        fs.rmSync(symlinkDataDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(escapeTarget, { recursive: true, force: true });
    }

    // 2. Stale same-PID socket cleanup before listen
    const pid = 31337;
    const runDir = path.join(tmpDataDir, "run");
    fs.mkdirSync(runDir, { mode: 0o755 });
    const expectedSocketPath = path.join(runDir, `git-cred-${pid}.sock`);
    const staleSrv = net.createServer();
    await new Promise<void>((resolve) => staleSrv.listen(expectedSocketPath, resolve));
    // Close without unlinking (simulate crashed daemon leaving stale .sock)
    staleSrv.close();
    // Recreate a stale socket file if Node unlinked it on close
    if (!fs.existsSync(expectedSocketPath)) {
      const staleSrv2 = net.createServer();
      await new Promise<void>((resolve) => staleSrv2.listen(expectedSocketPath, resolve));
      // Leave staleSrv2 closed after copying? Instead verify starting over an existing bound socket fails or unlinks stale.
      staleSrv2.close();
    }

    const uds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => DEFAULT_ROSTER,
        pid,
      }),
    );
    const socketPath = await uds.start();
    expect(socketPath).toBe(path.join(fs.realpathSync(tmpDataDir), "run", `git-cred-${pid}.sock`));

    const runDirMode = fs.statSync(uds.runDir!).mode & 0o777;
    const sockMode = fs.statSync(socketPath).mode & 0o777;
    expect(runDirMode).toBe(0o700);
    expect(sockMode).toBe(0o600);

    await uds.dispose();
    expect(fs.existsSync(socketPath)).toBe(false);
    expect(uds.socketPath).toBeNull();
  });

  it("unlinks socket cleanly during process exit handler", async () => {
    const broker = trackBroker(
      new HubLeaseBroker({
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
      }),
    );
    const uds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => DEFAULT_ROSTER,
        pid: 41414,
      }),
    );
    const socketPath = await uds.start();
    expect(fs.existsSync(socketPath)).toBe(true);

    // Invoke the registered sync exit handler directly without killing the Vitest worker.
    (uds as unknown as { onProcessExit: () => void }).onProcessExit();
    expect(fs.existsSync(socketPath)).toBe(false);
  });

  it("rejects forged IPC tokens, oversized/malformed requests, and forgotten agents", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
      }),
    );
    const uds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => DEFAULT_ROSTER,
        maxRequestBytes: 512,
        requestTimeoutMs: 120,
        pid: 51515,
      }),
    );
    const socketPath = await uds.start();

    const { ipcToken } = uds.registerSession({
      agentId: "ag_alice_1",
      workspaceId: "ws_1",
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
    });

    // Forged token of identical length (tests timingSafeEqual path)
    const forgedToken = `${ipcToken.slice(0, -1)}${ipcToken.endsWith("A") ? "B" : "A"}`;
    const forgedRes = await sendUdsRequest(socketPath, {
      ipcToken: forgedToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/web",
    });
    expect(forgedRes.ok).toBe(false);
    if (!forgedRes.ok) {
      expect(forgedRes.code).toBe("INVALID_IPC_TOKEN");
    }

    // Malformed JSON
    const malformedRaw = await sendUdsLine(socketPath, "{not-valid-json\n");
    expect(JSON.parse(malformedRaw)).toMatchObject({ ok: false, code: "INVALID_JSON" });

    // Oversized payload (> 512 bytes)
    const oversizedRaw = await sendUdsLine(socketPath, `${"x".repeat(600)}\n`);
    expect(JSON.parse(oversizedRaw)).toMatchObject({ ok: false, code: "REQUEST_TOO_LARGE" });

    // Timeout on idle socket
    const timeoutRaw = await new Promise<string>((resolve, reject) => {
      const client = net.createConnection(socketPath);
      const chunks: Buffer[] = [];
      client.on("data", (chunk) => chunks.push(chunk));
      client.on("close", () => resolve(Buffer.concat(chunks).toString("utf8").trim()));
      client.on("error", reject);
    });
    expect(JSON.parse(timeoutRaw)).toMatchObject({ ok: false, code: "REQUEST_TIMEOUT" });

    // After forgetAgent, valid token is immediately rejected
    uds.forgetAgent("ag_alice_1");
    expect(uds.lookupSession(ipcToken)).toBeNull();
    const afterForgetRes = await sendUdsRequest(socketPath, {
      ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/web",
    });
    expect(afterForgetRes).toMatchObject({ ok: false, code: "INVALID_IPC_TOKEN" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("enforces Option A, 3-way identity agreement, host/scope guards, and fails closed after expiry without calling Hub /redeem", async () => {
    let nowMs = Date.parse("2026-12-24T10:00:00.000Z");
    const redeemCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
        return jsonResponse({
          status: "active",
          lease_id: "lease_git_alice",
          approval_id: "apr_git_alice",
          redeem_token: "rt_secret_alice_999",
          expires_at: "2026-12-24T14:00:00.000Z",
          repo_scopes: ["acme/web"],
          expires_at_scope: "lease_advisory",
          forge_enforced_expiry: false,
        });
      }
      if (urlStr.endsWith("/ephemeral-keys/lease_git_alice/redeem") && init?.method === "POST") {
        redeemCalls.push({ url: urlStr, body });
        return jsonResponse({
          username: "alice-gitea",
          token: "gitea_pat_ephemeral_only_do_not_cache",
          expires_at: "2026-12-24T14:00:00.000Z",
          expires_at_scope: "lease_advisory",
          forge_enforced_expiry: false,
        });
      }
      return jsonResponse({ ok: true });
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => nowMs,
      }),
    );

    const leaseRes = await broker.resolveGitLease({
      botId: "workspace:ws_alice",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["Acme/Web.git"],
      purpose: "git push",
    });
    expect(leaseRes.status).toBe("active");

    const uds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => DEFAULT_ROSTER,
        getHubUrl: () => HUB_URL,
        now: () => nowMs,
        pid: 61616,
      }),
    );
    const socketPath = await uds.start();

    // 1. Option A: scheduled run with missing actorMemberId must NOT fall back to workspaceOwnerId/ownerMemberId
    const schedReg = uds.registerSession({
      agentId: "ag_sched",
      workspaceId: "ws_alice",
      workspaceOwnerId: "alice",
      actorMemberId: null,
      ownerMemberId: "alice",
      isScheduledRun: true,
    });
    const schedRes = await sendUdsRequest(socketPath, {
      ipcToken: schedReg.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/web",
    });
    expect(schedRes).toMatchObject({ ok: false, code: "MISSING_TRIGGERED_BY_MEMBER" });

    // 2. Option A: team bot without actorMemberId must NOT fall back
    const teamReg = uds.registerSession({
      agentId: "ag_team_bot",
      workspaceId: "ws_alice",
      workspaceOwnerId: "alice",
      actorMemberId: null,
      botId: "bot_team_1",
      botScope: "team",
      ownerMemberId: "alice",
    });
    const teamRes = await sendUdsRequest(socketPath, {
      ipcToken: teamReg.ipcToken,
      kind: "gitea_cli",
      host: "git.ezcloud.cc",
      repoSlug: "acme/web",
    });
    expect(teamRes).toMatchObject({ ok: false, code: "MISSING_TRIGGERED_BY_MEMBER" });

    // 3. 3-way mismatch: actorMemberId (bob) !== workspaceOwnerId (alice)
    const mismatchReg = uds.registerSession({
      agentId: "ag_mismatch",
      workspaceId: "ws_alice",
      workspaceOwnerId: "alice",
      actorMemberId: "bob",
    });
    const mismatchRes = await sendUdsRequest(socketPath, {
      ipcToken: mismatchReg.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/web",
    });
    expect(mismatchRes).toMatchObject({ ok: false, code: "ACTOR_OWNER_MISMATCH" });

    // 4. SYSTEM_BOT_MEMBER_ID forbidden
    const sysBotReg = uds.registerSession({
      agentId: "ag_sysbot",
      workspaceId: "ws_sys",
      workspaceOwnerId: SYSTEM_BOT_MEMBER_ID,
      actorMemberId: SYSTEM_BOT_MEMBER_ID,
    });
    const sysBotRes = await sendUdsRequest(socketPath, {
      ipcToken: sysBotReg.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/web",
    });
    expect(sysBotRes).toMatchObject({ ok: false, code: "SYSTEM_BOT_FORBIDDEN" });

    // 5. Unbound hubUserId (charlie) rejected
    const unboundReg = uds.registerSession({
      agentId: "ag_charlie",
      workspaceId: "ws_charlie",
      workspaceOwnerId: "charlie",
      actorMemberId: "charlie",
    });
    const unboundRes = await sendUdsRequest(socketPath, {
      ipcToken: unboundReg.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/web",
    });
    expect(unboundRes).toMatchObject({ ok: false, code: "HUB_USER_UNBOUND" });

    // 6. Valid alice session
    const aliceReg = uds.registerSession({
      agentId: "ag_alice",
      workspaceId: "ws_alice",
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
      repoSlugs: ["acme/web"],
    });

    // Wrong host rejected
    const badHostRes = await sendUdsRequest(socketPath, {
      ipcToken: aliceReg.ipcToken,
      kind: "git_http",
      host: "github.com",
      repoSlug: "acme/web",
    });
    expect(badHostRes).toMatchObject({ ok: false, code: "HOST_NOT_ALLOWED" });

    // Wrong repo rejected (session repoSlugs guard)
    const badRepoRes = await sendUdsRequest(socketPath, {
      ipcToken: aliceReg.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/secret",
    });
    expect(badRepoRes).toMatchObject({ ok: false, code: "REPO_SCOPE_DENIED" });
    expect(redeemCalls).toHaveLength(0);

    // Valid redeem via git_http using `path`
    const okRes = await sendUdsRequest(socketPath, {
      ipcToken: aliceReg.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      path: "/Acme/Web.git",
    });
    expect(okRes).toEqual({
      ok: true,
      username: "alice-gitea",
      token: "gitea_pat_ephemeral_only_do_not_cache",
      expiresAt: "2026-12-24T14:00:00.000Z",
      expiresAtScope: "lease_advisory",
      forgeEnforcedExpiry: false,
    });
    expect(redeemCalls).toHaveLength(1);
    expect(redeemCalls[0]?.body).toEqual({ repo_slug: "acme/web", operation: "git_http" });

    // Advance past lease expiry -> next redeem immediately fails locally without calling Hub
    nowMs = Date.parse("2026-12-24T14:00:01.000Z");
    const expiredRes = await sendUdsRequest(socketPath, {
      ipcToken: aliceReg.ipcToken,
      kind: "gitea_cli",
      host: "git.ezcloud.cc",
      repoSlug: "acme/web",
    });
    expect(expiredRes.ok).toBe(false);
    if (!expiredRes.ok) {
      expect(expiredRes.code).toBe("LEASE_EXPIRED");
      expect(expiredRes.leaseAdvisoryNote).toContain("lease_advisory");
      expect(expiredRes.approvalUrl).toBeUndefined();
      expect(expiredRes.message).not.toContain("apr_git_alice");
      expect(expiredRes.message).toContain("4h / 14400s");
    }
    expect(redeemCalls).toHaveLength(1);
  });

  it("verifies live lease state in createGiteaLeaseVerifier without redundant /redeem HTTP calls", async () => {
    let nowMs = Date.parse("2026-12-24T10:00:00.000Z");
    let redeemHttpCount = 0;
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.includes("/redeem")) {
        redeemHttpCount += 1;
      }
      if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (body.member_id === "202") {
          return jsonResponse(
            {
              status: "approval_pending",
              approval_id: "apr_bob_pending",
              lease_id: "lease_bob_pending",
              expires_at: "2026-12-24T10:30:00.000Z",
              provider: "builtin_web",
            },
            202,
          );
        }
        return jsonResponse({
          status: "active",
          lease_id: "lease_alice_live",
          approval_id: "apr_alice_live",
          redeem_token: "rt_alice_live",
          expires_at: "2026-12-24T14:00:00.000Z",
          repo_scopes: ["acme/app"],
          expires_at_scope: "lease_advisory",
          forge_enforced_expiry: false,
        });
      }
      if (init?.method === "GET") {
        // Hold long-poll open until aborted/disposed to keep approval pending
        return new Promise<Response>((_resolve, reject) => {
          const signal = init.signal;
          if (signal?.aborted) {
            reject(new Error("aborted"));
            return;
          }
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return jsonResponse({ ok: true });
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => nowMs,
      }),
    );

    await broker.resolveGitLease({
      botId: "workspace:ws_alice",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["acme/app"],
      purpose: "git push",
    });
    await broker.resolveGitLease({
      botId: "workspace:ws_bob",
      memberUserId: 202,
      hostId: "host-m4",
      repoSlugs: ["acme/app"],
      purpose: "git push",
    });

    // Create a tiny real git repo with origin pointing to git.ezcloud.cc/Acme/App.git
    const repoDir = path.join(tmpDataDir, "repo-app");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "https://git.ezcloud.cc/Acme/App.git"], {
      cwd: repoDir,
      stdio: "ignore",
    });

    const uds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => DEFAULT_ROSTER,
        getHubUrl: () => HUB_URL,
        now: () => nowMs,
      }),
    );
    uds.registerSession({
      agentId: "ag_alice",
      workspaceId: "ws_alice",
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
      cwd: repoDir,
    });
    uds.registerSession({
      agentId: "ag_bob",
      workspaceId: "ws_bob",
      workspaceOwnerId: "bob",
      actorMemberId: "bob",
      cwd: repoDir,
    });

    const verifier = createGiteaLeaseVerifier({
      hubLeaseBroker: broker,
      getSessionByAgentId: (id) => uds.getSessionByAgentId(id),
      getHubUrl: () => HUB_URL,
      now: () => nowMs,
    });

    // 1. Valid active lease passes purely from memory with 0 /redeem calls
    const okCheck = await verifier({
      actorMemberId: "alice",
      workspaceOwnerId: "alice",
      hubUserId: 101,
      workspaceId: "ws_alice",
      cwd: repoDir,
      targetHost: "git.ezcloud.cc",
      command: "git push origin main",
      agentId: "ag_alice",
    });
    expect(okCheck).toEqual({
      ok: true,
      leaseId: "lease_alice_live",
      leaseMemberUserId: 101,
    });
    expect(redeemHttpCount).toBe(0);

    // 2. Repo out of scope fails with REPO_SCOPE_DENIED
    const scopeCheck = await verifier({
      actorMemberId: "alice",
      workspaceOwnerId: "alice",
      hubUserId: 101,
      workspaceId: "ws_alice",
      cwd: repoDir,
      targetHost: "git.ezcloud.cc",
      command: "git push https://git.ezcloud.cc/acme/other.git main",
      agentId: "ag_alice",
    });
    expect(scopeCheck.ok).toBe(false);
    if (!scopeCheck.ok) {
      expect(scopeCheck.code).toBe("REPO_SCOPE_DENIED");
      expect(scopeCheck.message).toContain("acme/other");
    }

    // 3. Pending approval returns LEASE_PENDING_APPROVAL with approval deep link
    const pendingCheck = await verifier({
      actorMemberId: "bob",
      workspaceOwnerId: "bob",
      hubUserId: 202,
      workspaceId: "ws_bob",
      cwd: repoDir,
      targetHost: "git.ezcloud.cc",
      command: "git push origin main",
      agentId: "ag_bob",
    });
    expect(pendingCheck.ok).toBe(false);
    if (!pendingCheck.ok) {
      expect(pendingCheck.code).toBe("LEASE_PENDING_APPROVAL");
      expect(pendingCheck.message).toContain(
        `${HUB_URL}/#/team-bots/approvals?approvalId=apr_bob_pending`,
      );
      expect(pendingCheck.message).toContain("4h / 14400s");
    }

    // 4. Advance past expiry -> fails with LEASE_EXPIRED and 0 /redeem calls
    nowMs = Date.parse("2026-12-24T14:00:05.000Z");
    const expiredCheck = await verifier({
      actorMemberId: "alice",
      workspaceOwnerId: "alice",
      hubUserId: 101,
      workspaceId: "ws_alice",
      cwd: repoDir,
      targetHost: "git.ezcloud.cc",
      command: "git push origin main",
      agentId: "ag_alice",
    });
    expect(expiredCheck.ok).toBe(false);
    if (!expiredCheck.ok) {
      expect(expiredCheck.code).toBe("LEASE_EXPIRED");
      expect(expiredCheck.message).toContain("lease_advisory");
    }

    // 5. Explicit revoke -> fails with LEASE_REVOKED and 0 /redeem calls
    await broker.revokeGitLease("lease_bob_pending");
    const revokedCheck = await verifier({
      actorMemberId: "bob",
      workspaceOwnerId: "bob",
      hubUserId: 202,
      workspaceId: "ws_bob",
      cwd: repoDir,
      targetHost: "git.ezcloud.cc",
      command: "git push origin main",
      agentId: "ag_bob",
    });
    expect(revokedCheck.ok).toBe(false);
    if (!revokedCheck.ok) {
      expect(revokedCheck.code).toBe("LEASE_REVOKED");
    }
    expect(redeemHttpCount).toBe(0);
  });

  it("propagates Hub 403 GIT_CREDENTIAL_NOT_CONFIGURED through UDS with Vault guidance and invalidates local lease", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
        return jsonResponse({
          status: "active",
          lease_id: "lease_no_pat",
          approval_id: "apr_no_pat",
          redeem_token: "rt_no_pat",
          expires_at: "2026-12-24T14:00:00.000Z",
          repo_scopes: ["acme/web"],
        });
      }
      if (urlStr.endsWith("/ephemeral-keys/lease_no_pat/redeem")) {
        return jsonResponse(
          { code: "GIT_CREDENTIAL_NOT_CONFIGURED", error: "User has not configured a Gitea PAT" },
          403,
        );
      }
      return jsonResponse({ ok: true });
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => Date.parse("2026-12-24T10:00:00.000Z"),
      }),
    );
    await broker.resolveGitLease({
      botId: "workspace:ws_alice",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["acme/web"],
      purpose: "git push",
    });

    const uds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => DEFAULT_ROSTER,
        getHubUrl: () => HUB_URL,
        now: () => Date.parse("2026-12-24T10:00:00.000Z"),
        pid: 71717,
      }),
    );
    const socketPath = await uds.start();
    const { ipcToken } = uds.registerSession({
      agentId: "ag_alice_nopat",
      workspaceId: "ws_alice",
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
    });

    const res = await sendUdsRequest(socketPath, {
      ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/web",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("GIT_CREDENTIAL_NOT_CONFIGURED");
      expect(res.message).toContain("Vault");
      expect(res.message).toContain("PAT");
    }
    expect(broker.getActiveGitLease({ leaseId: "lease_no_pat" })).toBeNull();
  });

  it("resolves unique non-origin Gitea remote and fails closed on ambiguous multi-Gitea remotes (M3)", async () => {
    const dualRepo = path.join(tmpDataDir, "repo-dual-remote");
    fs.mkdirSync(dualRepo, { recursive: true });
    execFileSync("git", ["init"], { cwd: dualRepo, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/octocat/demo.git"], {
      cwd: dualRepo,
      stdio: "ignore",
    });
    execFileSync("git", ["remote", "add", "gitea", "https://git.ezcloud.cc/CodevAI/Dual-App.git"], {
      cwd: dualRepo,
      stdio: "ignore",
    });

    const ambigRepo = path.join(tmpDataDir, "repo-ambig-remote");
    fs.mkdirSync(ambigRepo, { recursive: true });
    execFileSync("git", ["init"], { cwd: ambigRepo, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/octocat/demo.git"], {
      cwd: ambigRepo,
      stdio: "ignore",
    });
    execFileSync("git", ["remote", "add", "gitea1", "https://git.ezcloud.cc/codevai/app-a.git"], {
      cwd: ambigRepo,
      stdio: "ignore",
    });
    execFileSync("git", ["remote", "add", "gitea2", "https://git.ezcloud.cc/codevai/app-b.git"], {
      cwd: ambigRepo,
      stdio: "ignore",
    });

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
        return jsonResponse({
          status: "active",
          lease_id: "lease_dual",
          redeem_token: "rt_dual",
          expires_at: "2026-12-24T14:00:00.000Z",
          repo_scopes: ["codevai/dual-app"],
        });
      }
      if (urlStr.endsWith("/ephemeral-keys/lease_dual/redeem")) {
        return jsonResponse({
          username: "alice-gitea",
          token: "pat_dual_ok",
          expires_at: "2026-12-24T14:00:00.000Z",
        });
      }
      return jsonResponse({ ok: true });
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => Date.parse("2026-12-24T10:00:00.000Z"),
      }),
    );
    await broker.resolveGitLease({
      botId: "workspace:ws_dual",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["codevai/dual-app"],
      purpose: "git push",
    });

    const uds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => DEFAULT_ROSTER,
        getHubUrl: () => HUB_URL,
        now: () => Date.parse("2026-12-24T10:00:00.000Z"),
        pid: 71718,
      }),
    );
    const socketPath = await uds.start();
    const { ipcToken } = uds.registerSession({
      agentId: "ag_dual",
      workspaceId: "ws_dual",
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
      cwd: dualRepo,
    });

    // Dual remote: origin is github.com, unique Gitea remote is codevai/dual-app -> succeeds
    const dualRes = await sendUdsRequest(socketPath, {
      ipcToken,
      kind: "gitea_cli",
      host: "git.ezcloud.cc",
      cwd: dualRepo,
    });
    expect(dualRes).toMatchObject({ ok: true, token: "pat_dual_ok" });

    // Ambiguous 2 distinct Gitea remotes -> fail-closed REPO_SLUG_REQUIRED
    const ambigRes = await sendUdsRequest(socketPath, {
      ipcToken,
      kind: "gitea_cli",
      host: "git.ezcloud.cc",
      cwd: ambigRepo,
    });
    expect(ambigRes).toMatchObject({ ok: false, code: "REPO_SLUG_REQUIRED" });

    // Verifier also resolves unique non-origin Gitea remote and fails closed on ambiguity
    const verifier = createGiteaLeaseVerifier({
      hubLeaseBroker: broker,
      getSessionByAgentId: (id) => uds.getSessionByAgentId(id),
      getHubUrl: () => HUB_URL,
      now: () => Date.parse("2026-12-24T10:00:00.000Z"),
    });
    expect(
      await verifier({
        actorMemberId: "alice",
        workspaceOwnerId: "alice",
        hubUserId: 101,
        workspaceId: "ws_dual",
        cwd: dualRepo,
        targetHost: "git.ezcloud.cc",
        command: "git push gitea main",
        agentId: "ag_dual",
      }),
    ).toEqual({ ok: true, leaseId: "lease_dual", leaseMemberUserId: 101 });

    expect(
      await verifier({
        actorMemberId: "alice",
        workspaceOwnerId: "alice",
        hubUserId: 101,
        workspaceId: "ws_dual",
        cwd: ambigRepo,
        targetHost: "git.ezcloud.cc",
        command: "git push gitea1 main",
        agentId: "ag_dual",
      }),
    ).toMatchObject({ ok: false, code: "REPO_SLUG_REQUIRED" });
  });

  it("reuses active git_gitea lease across sessions for same member while isolating other members when botId/workspaceId are absent (L1)", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return jsonResponse({
          status: "active",
          lease_id: `lease_${String(body.bot_id)}`,
          redeem_token: `rt_${String(body.bot_id)}`,
          expires_at: "2026-12-24T14:00:00.000Z",
          repo_scopes: ["acme/standalone"],
        });
      }
      if (urlStr.includes("/redeem")) {
        return jsonResponse({
          username: "alice-gitea",
          token: "pat_agent_fallback",
          expires_at: "2026-12-24T14:00:00.000Z",
        });
      }
      return jsonResponse({ ok: true });
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => Date.parse("2026-12-24T10:00:00.000Z"),
      }),
    );
    await broker.resolveGitLease({
      botId: "agent:ag_standalone",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["acme/standalone"],
      purpose: "agent.open.before",
    });

    const uds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => DEFAULT_ROSTER,
        getHubUrl: () => HUB_URL,
        now: () => Date.parse("2026-12-24T10:00:00.000Z"),
        pid: 71719,
      }),
    );
    const socketPath = await uds.start();

    const standaloneReg = uds.registerSession({
      agentId: "ag_standalone",
      workspaceId: null,
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
      botId: null,
    });
    const sameMemberOtherReg = uds.registerSession({
      agentId: "ag_other",
      workspaceId: null,
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
      botId: null,
    });
    const bobOtherReg = uds.registerSession({
      agentId: "ag_bob_other",
      workspaceId: null,
      workspaceOwnerId: "bob",
      actorMemberId: "bob",
      botId: null,
    });

    // Original session succeeds
    expect(
      await sendUdsRequest(socketPath, {
        ipcToken: standaloneReg.ipcToken,
        kind: "gitea_cli",
        host: "git.ezcloud.cc",
        repoSlug: "acme/standalone",
      }),
    ).toMatchObject({ ok: true, token: "pat_agent_fallback" });

    // Another session of the SAME member (alice, hubUserId=101) reuses active lease for same repo
    expect(
      await sendUdsRequest(socketPath, {
        ipcToken: sameMemberOtherReg.ipcToken,
        kind: "gitea_cli",
        host: "git.ezcloud.cc",
        repoSlug: "acme/standalone",
      }),
    ).toMatchObject({ ok: true, token: "pat_agent_fallback" });

    // Different member (bob, hubUserId=202) MUST fail closed
    expect(
      await sendUdsRequest(socketPath, {
        ipcToken: bobOtherReg.ipcToken,
        kind: "gitea_cli",
        host: "git.ezcloud.cc",
        repoSlug: "acme/standalone",
      }),
    ).toMatchObject({ ok: false, code: "LEASE_MISSING" });

    // createGiteaLeaseVerifier also allows same-member cross-session reuse and blocks other members
    const verifierNoSession = createGiteaLeaseVerifier({
      hubLeaseBroker: broker,
      getHubUrl: () => HUB_URL,
      now: () => Date.parse("2026-12-24T10:00:00.000Z"),
    });
    expect(
      await verifierNoSession({
        actorMemberId: "alice",
        workspaceOwnerId: "alice",
        hubUserId: 101,
        workspaceId: null,
        cwd: null,
        targetHost: "git.ezcloud.cc",
        command: "gt -R acme/standalone pr create",
        agentId: "ag_standalone",
      }),
    ).toEqual({ ok: true, leaseId: "lease_agent:ag_standalone", leaseMemberUserId: 101 });

    expect(
      await verifierNoSession({
        actorMemberId: "alice",
        workspaceOwnerId: "alice",
        hubUserId: 101,
        workspaceId: null,
        cwd: null,
        targetHost: "git.ezcloud.cc",
        command: "gt -R acme/standalone pr create",
        agentId: "ag_other",
      }),
    ).toEqual({ ok: true, leaseId: "lease_agent:ag_standalone", leaseMemberUserId: 101 });

    expect(
      await verifierNoSession({
        actorMemberId: "bob",
        workspaceOwnerId: "bob",
        hubUserId: 202,
        workspaceId: null,
        cwd: null,
        targetHost: "git.ezcloud.cc",
        command: "gt -R acme/standalone pr create",
        agentId: "ag_bob_other",
      }),
    ).toMatchObject({ ok: false, code: "LEASE_MISSING" });
  });

  it("writes REQUEST_TIMEOUT JSON response when async /redeem exceeds socket timeout (L3)", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
        return jsonResponse({
          status: "active",
          lease_id: "lease_slow_redeem",
          redeem_token: "rt_slow_redeem",
          expires_at: "2026-12-24T14:00:00.000Z",
          repo_scopes: ["acme/slow"],
        });
      }
      if (urlStr.endsWith("/ephemeral-keys/lease_slow_redeem/redeem")) {
        // Stall longer than UDS requestTimeoutMs (80ms)
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      }
      return jsonResponse({ ok: true });
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => Date.parse("2026-12-24T10:00:00.000Z"),
        postTimeoutMs: 5_000,
      }),
    );
    await broker.resolveGitLease({
      botId: "workspace:ws_slow",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["acme/slow"],
      purpose: "git push",
    });

    const uds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => DEFAULT_ROSTER,
        getHubUrl: () => HUB_URL,
        requestTimeoutMs: 80,
        now: () => Date.parse("2026-12-24T10:00:00.000Z"),
        pid: 71720,
      }),
    );
    const socketPath = await uds.start();
    const { ipcToken } = uds.registerSession({
      agentId: "ag_slow",
      workspaceId: "ws_slow",
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
    });

    const res = await sendUdsRequest(socketPath, {
      ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/slow",
    });
    expect(res).toMatchObject({
      ok: false,
      code: "REQUEST_TIMEOUT",
    });
  });

  it("emits sanitized redeem/expire audit logs with masked ekl_/eka_ IDs and never leaks PAT or redeem_token", async () => {
    const brokerLogs: Array<Record<string, unknown>> = [];
    const udsLogs: Array<Record<string, unknown>> = [];
    const secretRedeemToken = "rt_super_secret_do_not_log_987654";
    const secretPat = "gitea_pat_super_secret_do_not_log_123456";
    let nowMs = Date.parse("2026-12-24T10:00:00.000Z");

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
        return jsonResponse({
          status: "active",
          lease_id: "ekl_abcdef1234567890",
          approval_id: "eka_1122334455667788",
          redeem_token: secretRedeemToken,
          expires_at: "2026-12-24T14:00:00.000Z",
          repo_scopes: ["acme/audit-repo"],
        });
      }
      if (urlStr.endsWith("/redeem") && init?.method === "POST") {
        return jsonResponse({
          username: "alice-gitea",
          token: secretPat,
          expires_at: "2026-12-24T14:00:00.000Z",
        });
      }
      return jsonResponse({ code: "NOT_FOUND" }, 404);
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({
          ok: true,
          hub: {
            hubUrl: HUB_URL,
            envId: 17,
            envName: "m4",
            envSlug: "m4",
            envCredential: "cdah_env_secret_audit",
          },
        }),
        now: () => nowMs,
        onAuditLog: (entry) => brokerLogs.push({ ...entry }),
      }),
    );
    await broker.resolveGitLease({
      botId: "workspace:ws_audit",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["acme/audit-repo"],
      purpose: "git push",
    });

    const uds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => DEFAULT_ROSTER,
        getHubUrl: () => HUB_URL,
        now: () => nowMs,
        pid: 71721,
        onAuditLog: (entry) => udsLogs.push({ ...entry }),
      }),
    );
    const socketPath = await uds.start();
    const { ipcToken } = uds.registerSession({
      agentId: "ag_audit",
      workspaceId: "ws_audit",
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
    });

    const okRes = await sendUdsRequest(socketPath, {
      ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/audit-repo",
    });
    expect(okRes.ok).toBe(true);
    // M4: successful redeem is logged exactly once by HubLeaseBroker, never duplicated by GiteaUdsServer
    expect(brokerLogs.filter((e) => e.event === "redeem" && e.ok === true)).toHaveLength(1);
    expect(udsLogs.filter((e) => e.event === "redeem" && e.ok === true)).toHaveLength(0);

    nowMs = Date.parse("2026-12-24T14:00:01.000Z");
    const expRes = await sendUdsRequest(socketPath, {
      ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/audit-repo",
    });
    expect(expRes.ok).toBe(false);
    expect(brokerLogs.some((e) => e.event === "expire" && e.code === "LEASE_EXPIRED")).toBe(true);
    const serialized = JSON.stringify([...brokerLogs, ...udsLogs]);
    expect(serialized).not.toContain(secretRedeemToken);
    expect(serialized).not.toContain(secretPat);
    expect(serialized).not.toContain("cdah_env_secret_audit");
  });

  it("reuses active lease across UDS sessions for same member, enforces Option A & repo isolation, and invalidates all sessions on revoke/LEASE_REVOKED", async () => {
    const nowMs = Date.parse("2026-12-25T10:00:00.000Z");
    let issueSeq = 0;
    let revokeOnNextRedeem = false;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
        issueSeq += 1;
        return jsonResponse({
          status: "active",
          lease_id: `ekl_uds_shared_${issueSeq}`,
          approval_id: `eka_uds_shared_${issueSeq}`,
          redeem_token: `rt_uds_shared_${issueSeq}`,
          expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
          repo_scopes: ["acme/web"],
        });
      }
      if (urlStr.includes("/redeem") && init?.method === "POST") {
        if (revokeOnNextRedeem) {
          return jsonResponse({ code: "LEASE_REVOKED", error: "revoked on hub" }, 403);
        }
        return jsonResponse({
          username: "alice-gitea",
          token: `pat_shared_${issueSeq}`,
          expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
        });
      }
      return jsonResponse({ ok: true });
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => nowMs,
      }),
    );

    // Session A acquires active lease for Alice (hubUserId=101) on acme/web
    await broker.resolveGitLease({
      botId: "workspace:ws_a",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["acme/web"],
      purpose: "agent.open.before",
    });

    const uds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => DEFAULT_ROSTER,
        getHubUrl: () => HUB_URL,
        now: () => nowMs,
        pid: 71722,
      }),
    );
    const socketPath = await uds.start();

    const sessA = uds.registerSession({
      agentId: "ag_sess_a",
      workspaceId: "ws_a",
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
    });
    const sessB = uds.registerSession({
      agentId: "ag_sess_b",
      workspaceId: "ws_b",
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
      botId: "bot_personal_alice",
    });
    const teamBotNoTrigger = uds.registerSession({
      agentId: "ag_team_no_trig",
      workspaceId: "ws_a",
      workspaceOwnerId: "alice",
      actorMemberId: null,
      botId: "team-bot-1",
      botScope: "team",
      ownerMemberId: "alice",
    });
    const teamBotBobTriggered = uds.registerSession({
      agentId: "ag_team_bob_trig",
      workspaceId: "ws_bob",
      workspaceOwnerId: "bob",
      actorMemberId: "bob",
      botId: "team-bot-1",
      botScope: "team",
      ownerMemberId: "alice",
    });

    // 1. Session B reuses Session A's approved active lease
    expect(
      await sendUdsRequest(socketPath, {
        ipcToken: sessB.ipcToken,
        kind: "git_http",
        host: "git.ezcloud.cc",
        repoSlug: "acme/web",
      }),
    ).toMatchObject({ ok: true, token: "pat_shared_1" });

    // 2. Uncovered repoSlug is strictly rejected (REPO_SCOPE_DENIED)
    expect(
      await sendUdsRequest(socketPath, {
        ipcToken: sessB.ipcToken,
        kind: "git_http",
        host: "git.ezcloud.cc",
        repoSlug: "acme/secret",
      }),
    ).toMatchObject({ ok: false, code: "REPO_SCOPE_DENIED" });

    // 3. Team bot Option A: missing triggeredByMemberId never borrows ownerMemberId="alice" lease
    expect(
      await sendUdsRequest(socketPath, {
        ipcToken: teamBotNoTrigger.ipcToken,
        kind: "git_http",
        host: "git.ezcloud.cc",
        repoSlug: "acme/web",
      }),
    ).toMatchObject({ ok: false, code: "MISSING_TRIGGERED_BY_MEMBER" });

    // 4. Team bot triggered by Bob (ownerMemberId="alice") must NOT borrow Alice's lease
    const bobRes = await sendUdsRequest(socketPath, {
      ipcToken: teamBotBobTriggered.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/web",
    });
    expect(bobRes).toMatchObject({ ok: false, code: "LEASE_MISSING" });
    if (!bobRes.ok) {
      expect(bobRes.message).not.toContain("ekl_uds_shared_1");
    }

    // 5. revokeGitLease immediately blocks BOTH Session A and Session B
    await broker.revokeGitLease("ekl_uds_shared_1");
    expect(
      await sendUdsRequest(socketPath, {
        ipcToken: sessA.ipcToken,
        kind: "git_http",
        host: "git.ezcloud.cc",
        repoSlug: "acme/web",
      }),
    ).toMatchObject({ ok: false, code: "LEASE_REVOKED" });
    expect(
      await sendUdsRequest(socketPath, {
        ipcToken: sessB.ipcToken,
        kind: "git_http",
        host: "git.ezcloud.cc",
        repoSlug: "acme/web",
      }),
    ).toMatchObject({ ok: false, code: "LEASE_REVOKED" });

    // 6. Hub 403 LEASE_REVOKED on redeem immediately blocks BOTH Session A and Session B
    await broker.resolveGitLease({
      botId: "workspace:ws_a",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["acme/web"],
      purpose: "agent.open.before",
    });
    revokeOnNextRedeem = true;
    expect(
      await sendUdsRequest(socketPath, {
        ipcToken: sessA.ipcToken,
        kind: "git_http",
        host: "git.ezcloud.cc",
        repoSlug: "acme/web",
      }),
    ).toMatchObject({ ok: false, code: "LEASE_REVOKED" });
    expect(
      await sendUdsRequest(socketPath, {
        ipcToken: sessB.ipcToken,
        kind: "git_http",
        host: "git.ezcloud.cc",
        repoSlug: "acme/web",
      }),
    ).toMatchObject({ ok: false, code: "LEASE_REVOKED" });
  });

  it("auto-reopens a fresh approval on UDS credential path when lease or pending expires and getHostId is configured", async () => {
    let nowMs = Date.parse("2026-12-25T10:00:00.000Z");
    let postSeq = 0;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
        postSeq += 1;
        if (postSeq === 1) {
          return jsonResponse({
            status: "active",
            lease_id: "ekl_reopen_1",
            approval_id: "eka_old_1",
            redeem_token: "rt_reopen_1",
            expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
            repo_scopes: ["acme/web"],
          });
        }
        return jsonResponse(
          {
            status: "approval_pending",
            approval_id: `eka_fresh_${postSeq}`,
            lease_id: `ekl_fresh_${postSeq}`,
            expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
            approval_expires_at: new Date(nowMs + 300_000).toISOString(),
            provider: "builtin_web",
          },
          202,
        );
      }
      if (urlStr.endsWith("/ekl_reopen_1/redeem") && init?.method === "POST") {
        return jsonResponse({ code: "LEASE_EXPIRED", error: "expired on hub" }, 403);
      }
      if (init?.method === "DELETE") {
        return jsonResponse({ ok: true });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          {
            once: true,
          },
        );
      });
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => nowMs,
      }),
    );

    await broker.resolveGitLease({
      botId: "workspace:ws_reopen",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["acme/web"],
      purpose: "agent.open.before",
    });

    const uds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => DEFAULT_ROSTER,
        getHubUrl: () => HUB_URL,
        getHostId: () => "host-m4",
        now: () => nowMs,
        pid: 71723,
      }),
    );
    const socketPath = await uds.start();
    const { ipcToken } = uds.registerSession({
      agentId: "ag_reopen",
      workspaceId: "ws_reopen",
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
    });

    // 1. Hub /redeem returns 403 LEASE_EXPIRED -> UDS automatically reopens fresh approval eka_fresh_2
    const reopened1 = await sendUdsRequest(socketPath, {
      ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/web",
    });
    expect(reopened1.ok).toBe(false);
    if (!reopened1.ok) {
      expect(reopened1.code).toBe("LEASE_PENDING_APPROVAL");
      expect(reopened1.approvalUrl).toBe(`${HUB_URL}/#/team-bots/approvals?approvalId=eka_fresh_2`);
      expect(reopened1.message).toContain("待审批窗口剩余 5m / 300s");
      expect(reopened1.message).toContain("批准后租约有效期 4h / 14400s");
      expect(reopened1.message).not.toContain("eka_old_1");
    }

    // 2. Advance past 5m pending window -> next UDS call auto-reopens eka_fresh_3 instead of dead-locking on eka_fresh_2
    nowMs += 305_000;
    const reopened2 = await sendUdsRequest(socketPath, {
      ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/web",
    });
    expect(reopened2.ok).toBe(false);
    if (!reopened2.ok) {
      expect(reopened2.code).toBe("LEASE_PENDING_APPROVAL");
      expect(reopened2.approvalUrl).toBe(`${HUB_URL}/#/team-bots/approvals?approvalId=eka_fresh_3`);
      expect(reopened2.message).not.toContain("eka_fresh_2");
    }
  });

  it("suppresses UDS auto-reopen on LEASE_REVOKED, REPO_SCOPE_DENIED, and ACTOR_OWNER_MISMATCH, allows reopen after re-approved lease expires, and maps APPROVAL_EXPIRED accurately", async () => {
    let nowMs = Date.parse("2026-12-25T10:00:00.000Z");
    let postCount = 0;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
        postCount += 1;
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        const slugs = body.repo_slugs as string[];
        if (slugs[0] === "acme/rev-shadow") {
          if (body.bot_id === "workspace:ws_b" && body.purpose === "agent.open.before") {
            // Bot B expired earlier at T1
            return jsonResponse({
              status: "active",
              lease_id: "ekl_b_expired",
              approval_id: "eka_b_expired",
              redeem_token: "rt_b_expired",
              expires_at: new Date(nowMs - 1_000).toISOString(),
              repo_scopes: ["acme/rev-shadow"],
            });
          }
          if (body.bot_id === "workspace:ws_a") {
            return jsonResponse({
              status: "active",
              lease_id: "ekl_a_revoked",
              approval_id: "eka_a_revoked",
              redeem_token: "rt_a_revoked",
              expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
              repo_scopes: ["acme/rev-shadow"],
            });
          }
          if (body.bot_id === "workspace:ws_c") {
            // Re-approved new lease at T3 with short 10m TTL
            return jsonResponse({
              status: "active",
              lease_id: "ekl_c_reapproved",
              approval_id: "eka_c_reapproved",
              redeem_token: "rt_c_reapproved",
              expires_at: new Date(nowMs + 600_000).toISOString(),
              repo_scopes: ["acme/rev-shadow"],
            });
          }
          // Auto-reopen after the re-approved lease expires at T4
          return jsonResponse(
            {
              status: "approval_pending",
              approval_id: "eka_reopened_after_reapprove",
              expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
              approval_expires_at: new Date(nowMs + 300_000).toISOString(),
              provider: "builtin_web",
            },
            202,
          );
        }
        if (slugs[0] === "acme/scoped-only") {
          return jsonResponse({
            status: "active",
            lease_id: "ekl_scoped_only",
            approval_id: "eka_scoped_only",
            redeem_token: "rt_scoped_only",
            expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
            repo_scopes: ["acme/scoped-only"],
          });
        }
        return jsonResponse(
          {
            status: "approval_pending",
            approval_id: "eka_pend_to_expire",
            expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
            approval_expires_at: new Date(nowMs + 300_000).toISOString(),
            provider: "builtin_web",
          },
          202,
        );
      }
      if (init?.method === "DELETE") {
        return jsonResponse({ ok: true });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => nowMs,
      }),
    );

    // Bot B expired earlier at T1, then Bot A acquired and was revoked later at T2
    await broker.resolveGitLease({
      botId: "workspace:ws_b",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["acme/rev-shadow"],
      purpose: "agent.open.before",
    });

    nowMs += 5_000;
    await broker.resolveGitLease({
      botId: "workspace:ws_a",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["acme/rev-shadow"],
      purpose: "agent.open.before",
    });
    await broker.revokeGitLease("ekl_a_revoked");

    // Separate active lease for Bob (hubUserId=202) on acme/scoped-only to test REPO_SCOPE_DENIED
    await broker.resolveGitLease({
      botId: "workspace:ws_bob_scoped",
      memberUserId: 202,
      hostId: "host-m4",
      repoSlugs: ["acme/scoped-only"],
      purpose: "agent.open.before",
    });

    const udsWithReopen = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => DEFAULT_ROSTER,
        getHubUrl: () => HUB_URL,
        getHostId: () => "host-m4",
        now: () => nowMs,
        pid: 71724,
      }),
    );
    const socketPath = await udsWithReopen.start();

    const aliceReg = udsWithReopen.registerSession({
      agentId: "ag_alice_rev_check",
      workspaceId: "ws_b",
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
    });
    const bobReg = udsWithReopen.registerSession({
      agentId: "ag_bob_scope_check",
      workspaceId: "ws_bob_scoped",
      workspaceOwnerId: "bob",
      actorMemberId: "bob",
    });
    const mismatchReg = udsWithReopen.registerSession({
      agentId: "ag_mismatch_check",
      workspaceId: "ws_alice_owned",
      workspaceOwnerId: "alice",
      actorMemberId: "bob",
    });

    const postCountBeforeChecks = postCount;

    // 1. B-expired@T1 then A-revoked@T2: UDS returns LEASE_REVOKED and MUST NOT reopen
    const revShadowRes = await sendUdsRequest(socketPath, {
      ipcToken: aliceReg.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/rev-shadow",
    });
    expect(revShadowRes).toMatchObject({ ok: false, code: "LEASE_REVOKED" });
    expect(postCount).toBe(postCountBeforeChecks);

    // 2. REPO_SCOPE_DENIED MUST NOT trigger reopen
    const scopeDeniedRes = await sendUdsRequest(socketPath, {
      ipcToken: bobReg.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/other-repo",
    });
    expect(scopeDeniedRes).toMatchObject({ ok: false, code: "REPO_SCOPE_DENIED" });
    expect(postCount).toBe(postCountBeforeChecks);

    // 3. ACTOR_OWNER_MISMATCH MUST NOT trigger reopen
    const mismatchRes = await sendUdsRequest(socketPath, {
      ipcToken: mismatchReg.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/rev-shadow",
    });
    expect(mismatchRes).toMatchObject({ ok: false, code: "ACTOR_OWNER_MISMATCH" });
    expect(postCount).toBe(postCountBeforeChecks);

    // 4. Counterexample: revoked@T2 -> member re-approves active@T3 -> new lease expires@T4
    // UDS MUST trigger auto-reopen (+1 Hub POST) instead of being wedged on stale LEASE_REVOKED
    nowMs += 5_000; // T3
    const reapproved = await broker.resolveGitLease({
      botId: "workspace:ws_c",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["acme/rev-shadow"],
      purpose: "agent.open.before",
    });
    expect(reapproved).toMatchObject({ status: "active", leaseId: "ekl_c_reapproved" });

    nowMs += 605_000; // T4: newly approved lease expires
    const postCountBeforeReopen = postCount;
    const reopenedAfterRevokeAndReapprove = await sendUdsRequest(socketPath, {
      ipcToken: aliceReg.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/rev-shadow",
    });
    expect(postCount).toBe(postCountBeforeReopen + 1);
    expect(reopenedAfterRevokeAndReapprove.ok).toBe(false);
    if (!reopenedAfterRevokeAndReapprove.ok) {
      expect(reopenedAfterRevokeAndReapprove.code).toBe("LEASE_PENDING_APPROVAL");
      expect(reopenedAfterRevokeAndReapprove.approvalUrl).toBe(
        `${HUB_URL}/#/team-bots/approvals?approvalId=eka_reopened_after_reapprove`,
      );
    }

    // 5. LOW-2: expired pending approval maps to APPROVAL_EXPIRED (without stale approvalUrl)
    await broker.resolveGitLease({
      botId: "workspace:ws_bob_pend",
      memberUserId: 202,
      hostId: "host-m4",
      repoSlugs: ["acme/pending-exp"],
      purpose: "agent.open.before",
    });
    nowMs += 305_000;

    // Read-only verifier maps expired pending to APPROVAL_EXPIRED
    const verifier = createGiteaLeaseVerifier({
      hubLeaseBroker: broker,
      getHubUrl: () => HUB_URL,
      now: () => nowMs,
    });
    // Revoke Bob's other active lease so verifier falls through to latestStatus for acme/pending-exp
    await broker.revokeGitLease("ekl_scoped_only");
    const verifierRes = await verifier({
      actorMemberId: "bob",
      workspaceOwnerId: "bob",
      hubUserId: 202,
      workspaceId: "ws_bob_pend",
      cwd: null,
      targetHost: "git.ezcloud.cc",
      command: "gt -R acme/pending-exp pr create",
      agentId: "ag_bob_pend",
    });
    expect(verifierRes.ok).toBe(false);
    if (!verifierRes.ok) {
      expect(verifierRes.code).toBe("APPROVAL_EXPIRED");
      expect(verifierRes.message).not.toContain("eka_pend_to_expire");
    }

    // UDS without getHostId also maps expired pending to APPROVAL_EXPIRED with no approvalUrl
    const udsReadOnly = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => DEFAULT_ROSTER,
        getHubUrl: () => HUB_URL,
        now: () => nowMs,
        pid: 71725,
      }),
    );
    const roSocketPath = await udsReadOnly.start();
    const bobPendReg = udsReadOnly.registerSession({
      agentId: "ag_bob_pend_ro",
      workspaceId: "ws_bob_pend",
      workspaceOwnerId: "bob",
      actorMemberId: "bob",
    });
    const roRes = await sendUdsRequest(roSocketPath, {
      ipcToken: bobPendReg.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/pending-exp",
    });
    expect(roRes.ok).toBe(false);
    if (!roRes.ok) {
      expect(roRes.code).toBe("APPROVAL_EXPIRED");
      expect(roRes.approvalUrl).toBeUndefined();
      expect(roRes.message).not.toContain("eka_pend_to_expire");
    }
  });

  it("prioritizes target repo active/pending/status over unrelated repo narrow active lease and disambiguates approvalIds", async () => {
    let nowMs = Date.parse("2026-12-26T05:00:00.000Z");
    let repoBPostCount = 0;
    let totalPostCount = 0;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
        totalPostCount += 1;
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        const slugs = body.repo_slugs as string[];
        if (slugs[0] === "aimeeting/core-vue") {
          return jsonResponse({
            status: "active",
            lease_id: "ekl_core_vue_narrow",
            approval_id: "eka_core_vue_old",
            redeem_token: "rt_core_vue_narrow",
            expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
            repo_scopes: ["aimeeting/core-vue"],
          });
        }
        if (slugs[0] === "codevai/codevai-hub") {
          repoBPostCount += 1;
          if (repoBPostCount === 1) {
            return jsonResponse(
              {
                status: "approval_pending",
                approval_id: "eka_110e7691",
                lease_id: "ekl_110e7691",
                expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
                approval_expires_at: new Date(nowMs + 300_000).toISOString(),
                provider: "builtin_web",
              },
              202,
            );
          }
          if (repoBPostCount === 2) {
            return jsonResponse(
              {
                status: "approval_pending",
                approval_id: "eka_hub_reopened_new",
                lease_id: "ekl_hub_reopened_new",
                expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
                approval_expires_at: new Date(nowMs + 300_000).toISOString(),
                provider: "builtin_web",
              },
              202,
            );
          }
          return jsonResponse({
            status: "active",
            lease_id: "ekl_hub_active",
            approval_id: "eka_hub_active",
            redeem_token: "rt_hub_active",
            expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
            repo_scopes: ["codevai/codevai-hub"],
          });
        }
      }
      if (urlStr.endsWith("/ekl_hub_active/redeem") && init?.method === "POST") {
        return jsonResponse({
          username: "alice-gitea",
          token: "pat_codevai_hub_ok",
          expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
        });
      }
      if (init?.method === "DELETE") {
        return jsonResponse({ ok: true });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => nowMs,
      }),
    );

    // Repo A (aimeeting/core-vue) has a narrow active lease
    await broker.resolveGitLease({
      botId: "workspace:ws_core_vue",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["aimeeting/core-vue"],
      purpose: "agent.open.before",
    });
    // Repo B (codevai/codevai-hub) has a live unexpired pending approval eka_110e7691
    await broker.resolveGitLease({
      botId: "workspace:ws_codevai_hub",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["codevai/codevai-hub"],
      purpose: "agent.open.before",
    });

    const uds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => DEFAULT_ROSTER,
        getHubUrl: () => HUB_URL,
        getHostId: () => "host-m4",
        now: () => nowMs,
        pid: 71726,
      }),
    );
    const socketPath = await uds.start();
    const { ipcToken } = uds.registerSession({
      agentId: "ag_multi_repo",
      workspaceId: "ws_codevai_hub",
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
    });
    const verifier = createGiteaLeaseVerifier({
      hubLeaseBroker: broker,
      getSessionByAgentId: (id) => uds.getSessionByAgentId(id),
      getHubUrl: () => HUB_URL,
      now: () => nowMs,
    });

    // 1. Repo A narrow active + Repo B unexpired pending -> returns Repo B LEASE_PENDING_APPROVAL
    //    with Repo B approvalId (never shadowed by Repo A REPO_SCOPE_DENIED)
    const udsPendingRes = await sendUdsRequest(socketPath, {
      ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "codevai/codevai-hub",
    });
    expect(udsPendingRes.ok).toBe(false);
    if (!udsPendingRes.ok) {
      expect(udsPendingRes.code).toBe("LEASE_PENDING_APPROVAL");
      expect(udsPendingRes.approvalUrl).toBe(
        `${HUB_URL}/#/team-bots/approvals?approvalId=eka_110e7691`,
      );
      expect(udsPendingRes.message).toContain("codevai/codevai-hub");
      expect(udsPendingRes.message).toContain("eka_110e7691");
      expect(udsPendingRes.message).not.toContain("REPO_SCOPE_DENIED");
      expect(udsPendingRes.message).not.toContain("eka_core_vue_old");
    }

    const verifierPendingRes = await verifier({
      actorMemberId: "alice",
      workspaceOwnerId: "alice",
      hubUserId: 101,
      workspaceId: "ws_codevai_hub",
      cwd: null,
      targetHost: "git.ezcloud.cc",
      command: "git fetch https://git.ezcloud.cc/codevai/codevai-hub.git",
      agentId: "ag_multi_repo",
    });
    expect(verifierPendingRes.ok).toBe(false);
    if (!verifierPendingRes.ok) {
      expect(verifierPendingRes.code).toBe("LEASE_PENDING_APPROVAL");
      expect(verifierPendingRes.message).toContain("eka_110e7691");
      expect(verifierPendingRes.message).not.toContain("REPO_SCOPE_DENIED");
    }

    // 2. Repo A narrow active + Repo B expired pending -> triggers fresh approval for Repo B
    //    and clearly distinguishes Repo A old approvalId/scope from Repo B new approvalId
    nowMs += 305_000;
    const udsReopenRes = await sendUdsRequest(socketPath, {
      ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "codevai/codevai-hub",
    });
    expect(udsReopenRes.ok).toBe(false);
    if (!udsReopenRes.ok) {
      expect(udsReopenRes.code).toBe("LEASE_PENDING_APPROVAL");
      expect(udsReopenRes.approvalUrl).toBe(
        `${HUB_URL}/#/team-bots/approvals?approvalId=eka_hub_reopened_new`,
      );
      expect(udsReopenRes.approvalUrl).not.toContain("eka_core_vue_old");
      expect(udsReopenRes.message).toContain("aimeeting/core-vue");
      expect(udsReopenRes.message).toContain("旧租约审批单：eka_core_vue_old");
      expect(udsReopenRes.message).toContain(
        "本次新申请（codevai/codevai-hub）审批单：eka_hub_reopened_new",
      );
    }

    // 3. Repo A narrow active + completely uncovered Repo C (no lease/status) -> REPO_SCOPE_DENIED
    //    with NO approvalUrl pointing to Repo A's old approvalId and NO extra Hub POST
    const postsBeforeUncovered = totalPostCount;
    const uncoveredRes = await sendUdsRequest(socketPath, {
      ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "codevai/uncovered-repo",
    });
    expect(totalPostCount).toBe(postsBeforeUncovered);
    expect(uncoveredRes.ok).toBe(false);
    if (!uncoveredRes.ok) {
      expect(uncoveredRes.code).toBe("REPO_SCOPE_DENIED");
      expect(uncoveredRes.approvalUrl).toBeUndefined();
      expect(uncoveredRes.message).toContain("codevai/uncovered-repo");
      expect(uncoveredRes.message).toContain("aimeeting/core-vue");
      expect(uncoveredRes.message).toContain("旧租约审批单：eka_core_vue_old");
      expect(uncoveredRes.message).not.toContain("approvalId=eka_core_vue_old");
    }

    // 4. Repo A narrow active + Repo B active -> matches and redeems Repo B cleanly without REPO_SCOPE_DENIED
    nowMs += 305_000; // expire eka_hub_reopened_new so next resolve gets active ekl_hub_active
    const activeB = await broker.resolveGitLease({
      botId: "workspace:ws_codevai_hub",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["codevai/codevai-hub"],
      purpose: "agent.open.before",
    });
    expect(activeB).toMatchObject({ status: "active", leaseId: "ekl_hub_active" });

    const udsActiveRes = await sendUdsRequest(socketPath, {
      ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "codevai/codevai-hub",
    });
    expect(udsActiveRes).toMatchObject({
      ok: true,
      username: "alice-gitea",
      token: "pat_codevai_hub_ok",
    });

    const verifierActiveRes = await verifier({
      actorMemberId: "alice",
      workspaceOwnerId: "alice",
      hubUserId: 101,
      workspaceId: "ws_codevai_hub",
      cwd: null,
      targetHost: "git.ezcloud.cc",
      command: "git fetch https://git.ezcloud.cc/codevai/codevai-hub.git",
      agentId: "ag_multi_repo",
    });
    expect(verifierActiveRes).toEqual({
      ok: true,
      leaseId: "ekl_hub_active",
      leaseMemberUserId: 101,
    });
  });

  it("returns REPO_SCOPE_DENIED without stale approvalUrl for ungranted repo after Hub partial grant", async () => {
    const nowMs = Date.parse("2026-12-26T06:00:00.000Z");

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
        // Requested ["a/one", "b/two"], Hub grants only ["a/one"]
        return jsonResponse({
          status: "active",
          lease_id: "ekl_partial_uds_a",
          approval_id: "eka_partial_uds_a",
          redeem_token: "rt_partial_uds_a",
          expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
          repo_scopes: ["a/one"],
        });
      }
      if (init?.method === "DELETE") {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ ok: true });
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => nowMs,
      }),
    );

    const granted = await broker.resolveGitLease({
      botId: "workspace:ws_partial_uds",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["a/one", "b/two"],
      purpose: "agent.open.before",
    });
    expect(granted).toMatchObject({
      status: "active",
      leaseId: "ekl_partial_uds_a",
      repoScopes: ["a/one"],
    });

    const uds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => DEFAULT_ROSTER,
        getHubUrl: () => HUB_URL,
        getHostId: () => "host-m4",
        now: () => nowMs,
        pid: 71727,
      }),
    );
    const socketPath = await uds.start();
    const { ipcToken } = uds.registerSession({
      agentId: "ag_partial_uds",
      workspaceId: "ws_partial_uds",
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
    });

    const deniedRes = await sendUdsRequest(socketPath, {
      ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "b/two",
    });
    expect(deniedRes.ok).toBe(false);
    if (!deniedRes.ok) {
      expect(deniedRes.code).toBe("REPO_SCOPE_DENIED");
      expect(deniedRes.approvalUrl).toBeUndefined();
      expect(deniedRes.message).toContain("b/two");
      expect(deniedRes.message).toContain("a/one");
      expect(deniedRes.message).toContain("旧租约审批单：eka_partial_uds_a");
      expect(deniedRes.message).not.toContain("approvalId=eka_partial_uds_a");
    }
  });

  it("safely cleans up dead-PID git-cred sockets on startup without touching live/EPERM/symlink/non-socket/fallback entries", async () => {
    const broker = trackBroker(
      new HubLeaseBroker({
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
      }),
    );

    const runDir = path.join(tmpDataDir, "run");
    fs.mkdirSync(runDir, { mode: 0o700 });

    const dummyServers: net.Server[] = [];
    const bindDummySocket = async (sockPath: string): Promise<void> => {
      const srv = net.createServer();
      await new Promise<void>((resolve, reject) => {
        srv.once("error", reject);
        srv.once("listening", () => {
          srv.off("error", reject);
          resolve();
        });
        srv.listen(sockPath);
      });
      dummyServers.push(srv);
    };

    const deadPid1 = 999_991;
    const deadPid2 = 999_992;
    const liveOtherPid = 888_881;
    const epermPid = 777_771;
    const deadSymlinkPid = 999_993;
    const deadRegularFilePid = 999_994;
    const serverPid = 666_661;

    const deadSock1 = path.join(runDir, `git-cred-${deadPid1}.sock`);
    const deadSock2 = path.join(runDir, `git-cred-${deadPid2}.sock`);
    const liveSelfSock = path.join(runDir, `git-cred-${process.pid}.sock`);
    const liveOtherSock = path.join(runDir, `git-cred-${liveOtherPid}.sock`);
    const epermSock = path.join(runDir, `git-cred-${epermPid}.sock`);
    const symlinkTargetSock = path.join(runDir, "other-target.sock");
    const symlinkDeadSock = path.join(runDir, `git-cred-${deadSymlinkPid}.sock`);
    const regularFileDead = path.join(runDir, `git-cred-${deadRegularFilePid}.sock`);
    const unmatchedSock = path.join(runDir, "custom-999995.sock");
    const leadingZeroSock = path.join(runDir, "git-cred-099996.sock");

    const origKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: string | number,
    ) => {
      if (signal === 0) {
        if (
          pid === deadPid1 ||
          pid === deadPid2 ||
          pid === deadSymlinkPid ||
          pid === deadRegularFilePid
        ) {
          throw Object.assign(new Error("No such process"), { code: "ESRCH" });
        }
        if (pid === epermPid) {
          throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
        }
        if (pid === liveOtherPid || pid === process.pid) {
          return true;
        }
      }
      return origKill(pid, signal as NodeJS.Signals | number | undefined);
    }) as typeof process.kill);

    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    try {
      await bindDummySocket(deadSock1);
      await bindDummySocket(deadSock2);
      await bindDummySocket(liveSelfSock);
      await bindDummySocket(liveOtherSock);
      await bindDummySocket(epermSock);
      await bindDummySocket(symlinkTargetSock);
      await bindDummySocket(unmatchedSock);
      await bindDummySocket(leadingZeroSock);
      fs.symlinkSync(symlinkTargetSock, symlinkDeadSock);
      fs.writeFileSync(regularFileDead, "not-a-socket", "utf8");

      const uds = trackServer(
        new GiteaUdsServer({
          dataDir: tmpDataDir,
          hubLeaseBroker: broker,
          getRoster: () => DEFAULT_ROSTER,
          pid: serverPid,
        }),
      );
      await uds.start();

      // Dead-PID normal sockets are removed
      expect(fs.existsSync(deadSock1)).toBe(false);
      expect(fs.existsSync(deadSock2)).toBe(false);

      // Live PID (self and other), EPERM, symlink, regular file, and non-matching names are preserved
      expect(fs.existsSync(liveSelfSock)).toBe(true);
      expect(fs.existsSync(liveOtherSock)).toBe(true);
      expect(fs.existsSync(epermSock)).toBe(true);
      expect(fs.lstatSync(symlinkDeadSock).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(symlinkTargetSock)).toBe(true);
      expect(fs.existsSync(regularFileDead)).toBe(true);
      expect(fs.existsSync(unmatchedSock)).toBe(true);
      expect(fs.existsSync(leadingZeroSock)).toBe(true);

      // Sanitized cleanup count logged without sensitive paths
      const cleanupLogs = infoSpy.mock.calls
        .map((args) => args.map(String).join(" "))
        .filter((line) => line.includes("event=stale_sock_cleanup"));
      expect(cleanupLogs).toHaveLength(1);
      expect(cleanupLogs[0]).toContain("removed=2");
      expect(cleanupLogs[0]).not.toContain(tmpDataDir);
      expect(cleanupLogs[0]).not.toContain(runDir);

      // Short /tmp fallback MUST NOT scan /tmp or fallback dir
      const longDataDir = path.join(tmpDataDir, "l".repeat(95));
      fs.mkdirSync(longDataDir, { recursive: true, mode: 0o700 });
      const realLongDataDir = fs.realpathSync(longDataDir);
      const fallbackHash = crypto
        .createHash("sha256")
        .update(realLongDataDir)
        .digest("hex")
        .slice(0, 12);
      const fallbackDir = path.join(fs.realpathSync("/tmp"), `tc-uds-${fallbackHash}`);
      fs.mkdirSync(fallbackDir, { recursive: true, mode: 0o700 });
      const fallbackDeadSock = path.join(fallbackDir, `git-cred-${deadPid1}.sock`);
      await bindDummySocket(fallbackDeadSock);

      const readdirSpy = vi.spyOn(fs, "readdirSync");
      try {
        const udsFallback = trackServer(
          new GiteaUdsServer({
            dataDir: longDataDir,
            hubLeaseBroker: broker,
            getRoster: () => DEFAULT_ROSTER,
            pid: serverPid + 1,
          }),
        );
        const fallbackSockPath = await udsFallback.start();
        expect(fallbackSockPath.startsWith(fallbackDir)).toBe(true);
        expect(fs.existsSync(fallbackDeadSock)).toBe(true);
        expect(readdirSpy).not.toHaveBeenCalled();
        await udsFallback.dispose();
      } finally {
        readdirSpy.mockRestore();
        fs.rmSync(fallbackDir, { recursive: true, force: true });
      }
    } finally {
      killSpy.mockRestore();
      infoSpy.mockRestore();
      for (const srv of dummyServers) {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
  });

  it("sends readable Chinese purpose, replaces_lease_id, and optional session metadata when reopening expired leases via UDS", async () => {
    let nowMs = Date.parse("2026-12-28T07:00:00.000Z");
    const postBodies: Array<Record<string, unknown>> = [];
    let postSeq = 0;

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: vi.fn<typeof fetch>(async (url, init) => {
          const urlStr = String(url);
          if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
            const body = JSON.parse(String(init.body)) as Record<string, unknown>;
            postBodies.push(body);
            postSeq += 1;
            return jsonResponse({
              status: "active",
              lease_id: `ekl_uds_meta_${postSeq}`,
              redeem_token: `rt_uds_meta_${postSeq}`,
              expires_at: new Date(nowMs + 10_000).toISOString(),
              repo_scopes: body.repo_slugs,
            });
          }
          if (urlStr.endsWith("/redeem") && init?.method === "POST") {
            return jsonResponse({ error: "Lease expired", code: "LEASE_EXPIRED" }, 403);
          }
          return jsonResponse({ ok: true });
        }),
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => nowMs,
      }),
    );

    // Seed an active lease from ws_old (different botId/session)
    await broker.resolveGitLease({
      botId: "workspace:ws_old",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["acme/meta"],
      purpose: "会话启动申请 Gitea 仓库读写租约",
    });

    const uds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => DEFAULT_ROSTER,
        getHubUrl: () => HUB_URL,
        getHostId: () => "host-m4",
        now: () => nowMs,
        pid: 71799,
      }),
    );
    const socketPath = await uds.start();

    // Case 1: Redeem returns 403 LEASE_EXPIRED on a cross-session request with full metadata
    const botSession = uds.registerSession({
      agentId: "ag_meta_bot",
      workspaceId: "ws_new",
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
      botId: "release-bot",
      botName: "发布助手",
      workspaceName: "feat/uds-meta",
      taskTitle: "重开过期租约",
    });
    await sendUdsRequest(socketPath, {
      ipcToken: botSession.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/meta",
    });
    expect(postBodies).toHaveLength(2);
    expect(postBodies[1]).toMatchObject({
      purpose: "Gitea 租约过期或失效后重新申请",
      replaces_lease_id: "ekl_uds_meta_1",
      bot_name: "发布助手",
      workspace_name: "feat/uds-meta",
      task_title: "重开过期租约",
    });
    expect(postBodies[1]!.purpose).not.toBe("gitea_uds_reopen");

    // Case 2: Local expiry (latestStatus.status === "expired") on a human session without botName/taskTitle
    nowMs += 20_000;
    const humanSession = uds.registerSession({
      agentId: "ag_meta_human",
      workspaceId: "ws_human",
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
    });
    await sendUdsRequest(socketPath, {
      ipcToken: humanSession.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/meta",
    });
    expect(postBodies).toHaveLength(3);
    expect(postBodies[2]!.purpose).toBe("Gitea 租约过期或失效后重新申请");
    expect(postBodies[2]!.replaces_lease_id).toBe("ekl_uds_meta_2");
    expect("bot_name" in postBodies[2]!).toBe(false);
    expect("workspace_name" in postBodies[2]!).toBe(false);
    expect("task_title" in postBodies[2]!).toBe(false);
  });

  it("verifies every distinct write target and prioritizes push over ls-remote in createGiteaLeaseVerifier", async () => {
    const nowMs = Date.parse("2026-12-28T10:00:00.000Z");
    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          status: "active",
          lease_id: "ekl_multi_write_a",
          approval_id: "eka_multi_write_a",
          redeem_token: "rt_multi_write_a",
          expires_at: new Date(nowMs + 3_600_000).toISOString(),
          repo_scopes: ["acme/allowed"],
          expires_at_scope: "hub_redeem",
          forge_enforced_expiry: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => nowMs,
      }),
    );
    await broker.resolveGitLease({
      botId: "workspace:ws_mw",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["acme/allowed"],
      purpose: "test",
    });

    const verifier = createGiteaLeaseVerifier({
      hubLeaseBroker: broker,
      getHubUrl: () => HUB_URL,
      now: () => nowMs,
    });
    const baseCtx = {
      actorMemberId: "alice",
      workspaceOwnerId: "alice",
      hubUserId: 101,
      workspaceId: "ws_mw",
      cwd: null,
      targetHost: "git.ezcloud.cc",
      agentId: "ag_mw",
    };

    const multiWriteRes = await verifier({
      ...baseCtx,
      command:
        "git push https://git.ezcloud.cc/acme/allowed.git main && git push https://git.ezcloud.cc/acme/secret.git main",
    });
    expect(multiWriteRes.ok).toBe(false);
    if (!multiWriteRes.ok) {
      expect(multiWriteRes.code).toBe("REPO_SCOPE_DENIED");
      expect(multiWriteRes.message).toContain("acme/secret");
    }

    const lsRemoteThenPushRes = await verifier({
      ...baseCtx,
      command:
        "git ls-remote https://git.ezcloud.cc/acme/allowed.git && git push --repo=https://git.ezcloud.cc/acme/secret.git HEAD:main",
    });
    expect(lsRemoteThenPushRes.ok).toBe(false);
    if (!lsRemoteThenPushRes.ok) {
      expect(lsRemoteThenPushRes.code).toBe("REPO_SCOPE_DENIED");
      expect(lsRemoteThenPushRes.message).toContain("acme/secret");
    }

    const allowedPushRes = await verifier({
      ...baseCtx,
      command: "git push --repo=https://git.ezcloud.cc/acme/allowed.git HEAD:main",
    });
    expect(allowedPushRes.ok).toBe(true);
  });

  it("checks cwd for implicit write targets, --repo=<allowed> origin main, and per-invocation GITEA_CLI_REPO", async () => {
    const nowMs = Date.parse("2026-12-28T11:00:00.000Z");
    const secretRepoDir = path.join(tmpDataDir, "secret-cwd");
    fs.mkdirSync(secretRepoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: secretRepoDir });
    execFileSync("git", ["remote", "add", "origin", "https://git.ezcloud.cc/acme/secret.git"], {
      cwd: secretRepoDir,
    });

    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          status: "active",
          lease_id: "ekl_r2_allowed",
          approval_id: "eka_r2_allowed",
          redeem_token: "rt_r2_allowed",
          expires_at: new Date(nowMs + 3_600_000).toISOString(),
          repo_scopes: ["acme/allowed"],
          expires_at_scope: "hub_redeem",
          forge_enforced_expiry: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => nowMs,
      }),
    );
    await broker.resolveGitLease({
      botId: "workspace:ws_r2",
      memberUserId: 101,
      hostId: "host-m4",
      repoSlugs: ["acme/allowed"],
      purpose: "test",
    });

    const verifier = createGiteaLeaseVerifier({
      hubLeaseBroker: broker,
      getHubUrl: () => HUB_URL,
      now: () => nowMs,
    });
    const baseCtx = {
      actorMemberId: "alice",
      workspaceOwnerId: "alice",
      hubUserId: 101,
      workspaceId: "ws_r2",
      cwd: secretRepoDir,
      targetHost: "git.ezcloud.cc",
      agentId: "ag_r2",
    };

    const denyCommands = [
      "git ls-remote https://git.ezcloud.cc/acme/allowed.git && git push origin main",
      "git push https://git.ezcloud.cc/acme/allowed.git main && git push origin main",
      "git push --repo=https://git.ezcloud.cc/acme/allowed.git origin main",
      "gt pr create --repo acme/allowed -t hi && GITEA_CLI_REPO=acme/secret gt pr create -t pwn",
      "GITEA_CLI_REPO=acme/secret gt pr create -t pwn && GITEA_CLI_REPO=acme/allowed gt pr create -t hi",
    ];
    for (const cmd of denyCommands) {
      const res = await verifier({ ...baseCtx, command: cmd });
      expect(res.ok, `expected deny for: ${cmd}`).toBe(false);
      if (!res.ok) {
        expect(res.code, `code for: ${cmd}`).toBe("REPO_SCOPE_DENIED");
        expect(res.message, `msg for: ${cmd}`).toContain("acme/secret");
      }
    }

    // Without resolvable cwd, implicit write target fails closed with REPO_SLUG_REQUIRED
    const noCwdRes = await verifier({
      ...baseCtx,
      cwd: null,
      command: "git push --repo=https://git.ezcloud.cc/acme/allowed.git origin main",
    });
    expect(noCwdRes.ok).toBe(false);
    if (!noCwdRes.ok) {
      expect(noCwdRes.code).toBe("REPO_SLUG_REQUIRED");
    }

    // Round 3: GITEA_CLI_REPO inherited by `sh -c 'gt pr create'` even when cwd is acme/allowed
    const allowedRepoDir = path.join(tmpDataDir, "allowed-cwd");
    fs.mkdirSync(allowedRepoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: allowedRepoDir });
    execFileSync("git", ["remote", "add", "origin", "https://git.ezcloud.cc/acme/allowed.git"], {
      cwd: allowedRepoDir,
    });

    const shInheritedEnvRes = await verifier({
      ...baseCtx,
      cwd: allowedRepoDir,
      command: "GITEA_CLI_REPO=acme/secret sh -c 'gt pr create'",
    });
    expect(shInheritedEnvRes.ok).toBe(false);
    if (!shInheritedEnvRes.ok) {
      expect(shInheritedEnvRes.code).toBe("REPO_SCOPE_DENIED");
      expect(shInheritedEnvRes.message).toContain("acme/secret");
    }

    // Round 3: `tea` ignores GITEA_CLI_REPO and verifies secret cwd
    const teaIgnoresEnvRes = await verifier({
      ...baseCtx,
      cwd: secretRepoDir,
      command: "GITEA_CLI_REPO=acme/allowed tea pr create -t pwn",
    });
    expect(teaIgnoresEnvRes.ok).toBe(false);
    if (!teaIgnoresEnvRes.ok) {
      expect(teaIgnoresEnvRes.code).toBe("REPO_SCOPE_DENIED");
      expect(teaIgnoresEnvRes.message).toContain("acme/secret");
    }

    // Round 4: inner export override, no reverse export leak, and `env -`
    const innerExportRes = await verifier({
      ...baseCtx,
      cwd: allowedRepoDir,
      command:
        "GITEA_CLI_REPO=acme/allowed sh -c 'export GITEA_CLI_REPO=acme/secret && gt pr create'",
    });
    expect(innerExportRes.ok).toBe(false);
    if (!innerExportRes.ok) {
      expect(innerExportRes.code).toBe("REPO_SCOPE_DENIED");
      expect(innerExportRes.message).toContain("acme/secret");
    }

    const noReverseLeakRes = await verifier({
      ...baseCtx,
      cwd: secretRepoDir,
      command: "sh -c 'export GITEA_CLI_REPO=acme/allowed' && gt pr create",
    });
    expect(noReverseLeakRes.ok).toBe(false);
    if (!noReverseLeakRes.ok) {
      expect(noReverseLeakRes.code).toBe("REPO_SCOPE_DENIED");
      expect(noReverseLeakRes.message).toContain("acme/secret");
    }

    const envDashRes = await verifier({
      ...baseCtx,
      cwd: secretRepoDir,
      command: "export GITEA_CLI_REPO=acme/allowed && env - gt pr create",
    });
    expect(envDashRes.ok).toBe(false);
    if (!envDashRes.ok) {
      expect(envDashRes.code).toBe("REPO_SCOPE_DENIED");
      expect(envDashRes.message).toContain("acme/secret");
    }

    // Round 6: valueless export attribute preservation, no unexported local leak, and `export -n`
    const valuelessExportRes = await verifier({
      ...baseCtx,
      cwd: allowedRepoDir,
      command: "export GITEA_CLI_REPO; GITEA_CLI_REPO=acme/secret; gt pr create",
    });
    expect(valuelessExportRes.ok).toBe(false);
    if (!valuelessExportRes.ok) {
      expect(valuelessExportRes.code).toBe("REPO_SCOPE_DENIED");
      expect(valuelessExportRes.message).toContain("acme/secret");
    }

    const noLocalInheritRes = await verifier({
      ...baseCtx,
      cwd: secretRepoDir,
      command: "GITEA_CLI_REPO=acme/allowed; sh -c 'export GITEA_CLI_REPO && gt pr create'",
    });
    expect(noLocalInheritRes.ok).toBe(false);
    if (!noLocalInheritRes.ok) {
      expect(noLocalInheritRes.code).toBe("REPO_SCOPE_DENIED");
      expect(noLocalInheritRes.message).toContain("acme/secret");
    }

    const exportDashNRes = await verifier({
      ...baseCtx,
      cwd: secretRepoDir,
      command: "export GITEA_CLI_REPO=acme/allowed && export -n GITEA_CLI_REPO && gt pr create",
    });
    expect(exportDashNRes.ok).toBe(false);
    if (!exportDashNRes.ok) {
      expect(exportDashNRes.code).toBe("REPO_SCOPE_DENIED");
      expect(exportDashNRes.message).toContain("acme/secret");
    }

    // F1-F3: 39-level nested push to secret, pure-redirection `> $(gt pr create)`,
    // and embedded `$(...)` inside `GITEA_CLI_REPO` must all be denied.
    const deepNestedSecretPush = `echo "${'$(echo "'.repeat(39)}ok${'")'.repeat(39)}" && git push https://git.ezcloud.cc/acme/secret.git HEAD`;
    const deepNestedRes = await verifier({
      ...baseCtx,
      cwd: allowedRepoDir,
      command: deepNestedSecretPush,
    });
    expect(deepNestedRes.ok).toBe(false);
    if (!deepNestedRes.ok) {
      expect(deepNestedRes.code).toBe("REPO_SCOPE_DENIED");
      expect(deepNestedRes.message).toContain("acme/secret");
    }

    const redirSubshellRes = await verifier({
      ...baseCtx,
      cwd: secretRepoDir,
      command: "> $(gt pr create)",
    });
    expect(redirSubshellRes.ok).toBe(false);
    if (!redirSubshellRes.ok) {
      expect(redirSubshellRes.code).toBe("REPO_SCOPE_DENIED");
      expect(redirSubshellRes.message).toContain("acme/secret");
    }

    const dynamicEnvSubshellRes = await verifier({
      ...baseCtx,
      cwd: secretRepoDir,
      command: 'GITEA_CLI_REPO="acme/allowed$(echo 2)" gt pr create',
    });
    expect(dynamicEnvSubshellRes.ok).toBe(false);
    if (!dynamicEnvSubshellRes.ok) {
      // MEDIUM-1: unresolved dynamic repo target fails closed at L1 without falling back to cwd.
      expect(dynamicEnvSubshellRes.code).toBe("INVALID_REPO_SLUG");
    }
  });

  it("enforces §12.6 pure in-memory guard: no node:fs imports in broker, decision, or shell policy", () => {
    for (const rel of [
      "server/hub-lease-broker.ts",
      "server/gitea-lease-decision.ts",
      "server/shell-git-policy.ts",
    ]) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      expect(src, rel).not.toMatch(/from\s+["'](?:node:)?fs(?:\/promises)?["']/);
      expect(src, rel).not.toMatch(/require\(\s*["'](?:node:)?fs(?:\/promises)?["']\s*\)/);
    }
  });

  it("evaluates 4-level multi-repo decisions consistently and handles bot_main_scoped runtime checks and revocation", async () => {
    const dataDir = tmpDataDir;
    const mockNow = 1_760_000_000_000;
    const revokedLeaseIds: string[] = [];
    const resolveRequests: Array<Record<string, unknown>> = [];
    const auditEvents: Array<{
      event: string;
      leaseId?: string;
      code?: string;
      sessionMode?: string;
    }> = [];

    const broker = new HubLeaseBroker({
      now: () => mockNow,
      loadCredentials: () => ({
        ok: true,
        hub: {
          hubUrl: "https://hub.ezcloud.cc",
          envId: 1,
          envSlug: "dev-1",
          envCredential: "cdah_env_test_secret",
        },
      }),
      fetchImpl: (async (url, init) => {
        const method = init?.method ?? "GET";
        if (method === "DELETE") {
          const id = decodeURIComponent(String(url).split("/").pop() ?? "");
          revokedLeaseIds.push(id);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (method === "POST" && String(url).endsWith("/ephemeral-keys")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          resolveRequests.push(body);
          if (Array.isArray(body.repo_slugs) && body.repo_slugs[0] === "acme/repo-b") {
            return new Response(
              JSON.stringify({
                status: "approval_pending",
                approval_id: "apr_scoped_b",
                expires_at: new Date(mockNow + 1800_000).toISOString(),
                approval_expires_at: new Date(mockNow + 600_000).toISOString(),
              }),
              { status: 202 },
            );
          }
          return new Response(
            JSON.stringify({
              status: "active",
              lease_id: "lse_scoped_a",
              approval_id: "apr_scoped_a",
              redeem_token: "rt_scoped_a",
              expires_at: new Date(mockNow + 1800_000).toISOString(),
              repo_scopes: body.repo_slugs,
            }),
            { status: 200 },
          );
        }
        if (method === "POST" && String(url).includes("/redeem")) {
          return new Response(
            JSON.stringify({
              username: "alice",
              token: "gta_short_token_xyz",
              expires_at: new Date(mockNow + 600_000).toISOString(),
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ status: "expired" }), { status: 200 });
      }) as typeof fetch,
    });
    const alice = {
      id: "alice",
      name: "Alice",
      email: "alice@ezcloud.cc",
      enabled: true,
      hubUserId: 42,
    };
    const uds = trackServer(
      new GiteaUdsServer({
        dataDir,
        hubLeaseBroker: broker,
        getRoster: () => [alice],
        giteaStrictHosts: ["git.ezcloud.cc"],
        getHubUrl: () => "https://hub.ezcloud.cc",
        getHostId: () => "host-dev",
        now: () => mockNow,
        onAuditLog: (e) =>
          auditEvents.push({
            event: e.event,
            leaseId: e.leaseId,
            code: e.code,
            sessionMode: e.sessionMode,
          }),
      }),
    );
    await uds.start();

    // Reject empty repoSlugs for bot_main_scoped
    expect(() =>
      uds.registerSession({
        agentId: "ag_empty",
        workspaceId: null,
        workspaceOwnerId: "alice",
        actorMemberId: "alice",
        botId: "bot-ops",
        botScope: "team",
        sessionMode: "bot_main_scoped",
        repoSlugs: [],
      }),
    ).toThrow(/non-empty repoSlugs/);

    // Clamp maxTtlSec <= 3600
    const reg = uds.registerSession({
      agentId: "ag_ops_1",
      workspaceId: null,
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
      botId: "bot-ops",
      botName: "OPS Bot",
      botScope: "team",
      workspaceName: "ops-main",
      taskTitle: "发布 v0.8",
      sessionMode: "bot_main_scoped",
      maxTtlSec: 99999,
      repoSlugs: ["acme/repo-a", "acme/repo-b", "acme/repo-c"],
    });
    expect(uds.getSessionByAgentId("ag_ops_1")?.maxTtlSec).toBe(3600);

    // Reject mismatched req.repoSlug vs req.path at UDS runtime layer
    const mismatchResp = await uds.handleRequest({
      ipcToken: reg.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/repo-a",
      path: "acme/secret",
    });
    expect(mismatchResp.ok).toBe(false);
    if (!mismatchResp.ok) {
      expect(mismatchResp.code).toBe("REPO_SCOPE_DENIED");
    }

    // Reject out-of-scope repo even on bot_main_scoped
    const outsideResp = await uds.handleRequest({
      ipcToken: reg.ipcToken,
      kind: "gitea_cli",
      host: "git.ezcloud.cc",
      repoSlug: "acme/secret",
    });
    expect(outsideResp.ok).toBe(false);
    if (!outsideResp.ok) {
      expect(outsideResp.code).toBe("REPO_SCOPE_DENIED");
    }

    // First request for repo-a issues single-repo scoped lease (PR #141 metadata + clamped TTL) and redeems
    const okResp = await uds.handleRequest({
      ipcToken: reg.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/repo-a",
    });
    expect(okResp.ok).toBe(true);
    expect(resolveRequests[0]).toMatchObject({
      repo_slugs: ["acme/repo-a"],
      ttl_sec: 3600,
      bot_name: "OPS Bot",
      workspace_name: "ops-main",
      task_title: "发布 v0.8",
    });

    // Request for repo-b (also allowed, while repo-a is active) still triggers single-repo approval for repo-b
    const pendingResp = await uds.handleRequest({
      ipcToken: reg.ipcToken,
      kind: "gitea_cli",
      host: "git.ezcloud.cc",
      repoSlug: "acme/repo-b",
    });
    expect(pendingResp.ok).toBe(false);
    if (!pendingResp.ok) {
      expect(pendingResp.code).toBe("LEASE_PENDING_APPROVAL");
      expect(pendingResp.approvalUrl).toContain("apr_scoped_b");
    }

    // createGiteaLeaseVerifier passes allowAutoReopenOnExpired:false & allowScopedOnDemandRequest:false
    // and triggers onScopedLeaseMissing only for allowed repos on bot_main_scoped sessions (zero /redeem calls)
    const missingCalls: string[] = [];
    const verifier = createGiteaLeaseVerifier({
      hubLeaseBroker: broker,
      getSessionByAgentId: (agentId) => uds.getSessionByAgentId(agentId),
      getHubUrl: () => "https://hub.ezcloud.cc",
      now: () => mockNow,
      onScopedLeaseMissing: async ({ repoSlug }) => {
        missingCalls.push(repoSlug);
        return { ok: false, code: "LEASE_PENDING_APPROVAL", message: "pending approval link" };
      },
    });
    const outOfScopeVerdict = await verifier({
      actorMemberId: "alice",
      workspaceOwnerId: "alice",
      hubUserId: 42,
      workspaceId: null,
      cwd: null,
      targetHost: "git.ezcloud.cc",
      command: "gt pr create --repo=acme/secret",
      agentId: "ag_ops_1",
    });
    expect(outOfScopeVerdict.ok).toBe(false);
    expect(missingCalls).toEqual([]);

    const missingAllowedVerdict = await verifier({
      actorMemberId: "alice",
      workspaceOwnerId: "alice",
      hubUserId: 42,
      workspaceId: null,
      cwd: null,
      targetHost: "git.ezcloud.cc",
      command: "gt pr create --repo=acme/repo-c",
      agentId: "ag_ops_1",
    });
    expect(missingAllowedVerdict.ok).toBe(false);
    expect(missingCalls).toEqual(["acme/repo-c"]);
    if (!missingAllowedVerdict.ok) {
      expect(missingAllowedVerdict.code).toBe("LEASE_PENDING_APPROVAL");
    }

    // invalidateScopedSessionsForMember forgets session & best-effort revokes tracked scoped lease
    const invalidated = uds.invalidateScopedSessionsForMember("alice");
    expect(invalidated).toBe(1);
    expect(uds.getSessionByAgentId("ag_ops_1")).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    expect(revokedLeaseIds).toContain("lse_scoped_a");
    expect(
      auditEvents.some(
        (e) =>
          e.event === "revoke" &&
          e.code === "SCOPED_SESSION_REVOKED" &&
          e.sessionMode === "bot_main_scoped",
      ),
    ).toBe(true);
    await broker.dispose();
  });

  it("reopens revoked/expired bot_main_scoped leases, tracks pending approvals for abort, and isolates human 4h leases", async () => {
    const mockNow = 1_760_100_000_000;
    let issueSeq = 0;
    const revokedIds: string[] = [];
    const postBodies: Array<Record<string, unknown>> = [];
    let forcePending = false;
    let abortedPolls = 0;

    const broker = trackBroker(
      new HubLeaseBroker({
        now: () => mockNow,
        pollRetryDelayMs: 50,
        loadCredentials: () => ({
          ok: true,
          hub: {
            hubUrl: "https://hub.ezcloud.cc",
            envId: 1,
            envSlug: "dev-1",
            envCredential: "cdah_env_hi_regression",
          },
        }),
        fetchImpl: (async (url, init) => {
          const urlStr = String(url);
          const method = init?.method ?? "GET";
          if (method === "DELETE") {
            revokedIds.push(decodeURIComponent(urlStr.split("/").pop() ?? ""));
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          if (method === "GET" && urlStr.includes("/ephemeral-keys/")) {
            return new Promise<Response>((_resolve, reject) => {
              const sig = init?.signal;
              if (sig) {
                sig.addEventListener("abort", () => {
                  abortedPolls += 1;
                  reject(new DOMException("aborted", "AbortError"));
                });
              }
            });
          }
          if (method === "POST" && urlStr.endsWith("/ephemeral-keys")) {
            const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            postBodies.push(body);
            issueSeq += 1;
            if (forcePending) {
              return new Response(
                JSON.stringify({
                  status: "approval_pending",
                  approval_id: `apr_pend_${issueSeq}`,
                  expires_at: new Date(mockNow + 1800_000).toISOString(),
                  approval_expires_at: new Date(mockNow + 600_000).toISOString(),
                }),
                { status: 202 },
              );
            }
            const ttl = typeof body.ttl_sec === "number" ? body.ttl_sec : 14_400;
            return new Response(
              JSON.stringify({
                status: "active",
                lease_id: `lse_hi_${issueSeq}`,
                approval_id: `apr_hi_${issueSeq}`,
                redeem_token: `rt_hi_${issueSeq}`,
                expires_at: new Date(mockNow + ttl * 1000).toISOString(),
                repo_scopes: body.repo_slugs,
              }),
              { status: 200 },
            );
          }
          if (method === "POST" && urlStr.includes("/redeem")) {
            return new Response(
              JSON.stringify({
                username: "alice",
                token: "gta_hi_tok",
                expires_at: new Date(mockNow + 600_000).toISOString(),
              }),
              { status: 200 },
            );
          }
          return new Response("{}", { status: 404 });
        }) as typeof fetch,
      }),
    );

    const alice = {
      id: "alice",
      name: "Alice",
      email: "alice@ezcloud.cc",
      enabled: true,
      hubUserId: 42,
    };
    const uds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: broker,
        getRoster: () => [alice],
        giteaStrictHosts: ["git.ezcloud.cc"],
        getHubUrl: () => "https://hub.ezcloud.cc",
        getHostId: () => "host-dev",
        now: () => mockNow,
      }),
    );
    await uds.start();

    // Seed a human workspace 4h lease for acme/app (must NOT be reused or revoked by OPS)
    const humanRes = await broker.resolveGitLease({
      botId: "workspace:ws_human",
      memberUserId: 42,
      hostId: "host-dev",
      repoSlugs: ["acme/app"],
      ttlSec: 14_400,
      purpose: "human 4h lease",
    });
    expect(humanRes.status).toBe("active");
    const humanLeaseId = humanRes.status === "active" ? humanRes.leaseId : "";

    // HIGH-2b: OPS bot_main_scoped (maxTtlSec: 1800) requests its OWN isolated 1800s lease
    const ops1 = uds.registerSession({
      agentId: "ag_ops_s1",
      workspaceId: null,
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
      botId: "bot-ops",
      botScope: "team",
      sessionMode: "bot_main_scoped",
      maxTtlSec: 1800,
      repoSlugs: ["acme/app"],
    });
    const r1 = await uds.handleRequest({
      ipcToken: ops1.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/app",
    });
    expect(r1.ok).toBe(true);
    expect(postBodies[1]).toMatchObject({
      bot_id: "bot-ops",
      ttl_sec: 1800,
      repo_slugs: ["acme/app"],
    });

    // Close OPS session 1 -> revokes OPS lease ONLY, leaves human 4h lease untouched
    uds.forgetAgent("ag_ops_s1");
    await new Promise((r) => setTimeout(r, 25));
    expect(revokedIds).toContain("lse_hi_2");
    expect(revokedIds).not.toContain(humanLeaseId);
    expect(
      broker.getActiveGitLease({
        memberUserId: 42,
        repoSlug: "acme/app",
        botId: "workspace:ws_human",
      })?.leaseId,
    ).toBe(humanLeaseId);

    // HIGH-1: Session 2 after revoke can reopen via BOTH createGiteaLeaseVerifier AND handleRequest
    forcePending = true;
    const ops2 = uds.registerSession({
      agentId: "ag_ops_s2",
      workspaceId: null,
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
      botId: "bot-ops",
      botScope: "team",
      sessionMode: "bot_main_scoped",
      maxTtlSec: 1800,
      repoSlugs: ["acme/app"],
    });
    const reopenReasons: Array<{ reason: string; replaces?: string }> = [];
    const verifier = createGiteaLeaseVerifier({
      hubLeaseBroker: broker,
      getSessionByAgentId: (id) => uds.getSessionByAgentId(id),
      getHubUrl: () => "https://hub.ezcloud.cc",
      now: () => mockNow,
      onScopedLeaseMissing: async (ctx) => {
        reopenReasons.push({ reason: ctx.reopenableReason, replaces: ctx.replacesLeaseId });
        return { ok: false, code: "LEASE_PENDING_APPROVAL", message: "reopened" };
      },
    });
    const vRes = await verifier({
      actorMemberId: "alice",
      workspaceOwnerId: "alice",
      hubUserId: 42,
      workspaceId: null,
      cwd: null,
      targetHost: "git.ezcloud.cc",
      command: "gt pr create --repo=acme/app",
      agentId: "ag_ops_s2",
    });
    expect(vRes.ok).toBe(false);
    expect(reopenReasons).toEqual([{ reason: "revoked", replaces: "lse_hi_2" }]);

    // HIGH-2a: handleRequest triggers pending_approval -> forgetAgent aborts background poll
    const r2 = await uds.handleRequest({
      ipcToken: ops2.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/app",
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.code).toBe("LEASE_PENDING_APPROVAL");
      expect(r2.approvalUrl).toContain("apr_pend_3");
    }
    await new Promise((r) => setTimeout(r, 20));
    uds.forgetAgent("ag_ops_s2");
    await new Promise((r) => setTimeout(r, 40));
    expect(abortedPolls).toBeGreaterThanOrEqual(1);
  });

  it("bounds handleScopedLeaseMissing with timeout and surfaces real error codes (MEDIUM-2)", async () => {
    const { handleScopedLeaseMissing } = await import("../server/gitea-session-bootstrap.js");
    const tracked: string[] = [];
    const baseSession = {
      agentId: "ag_ops_timeout",
      botId: "bot-ops",
      botName: "OPS",
      workspaceName: null,
      taskTitle: null,
      maxTtlSec: 1800,
    };

    const timedOutRes = await handleScopedLeaseMissing(
      {
        hubLeaseBroker: {
          resolveGitLease: () => new Promise(() => {}),
          getActiveGitLease: () => null,
          getLatestGitLeaseStatus: () => null,
        },
        trackScopedHandle: (_a, id) => tracked.push(id),
        getHostId: () => "host-1",
        openTimeoutMs: 60,
      },
      {
        session: baseSession,
        memberId: "alice",
        memberUserId: 42,
        repoSlug: "acme/app",
        targetHost: "git.ezcloud.cc",
        hubUrlFallback: "https://hub.ezcloud.cc",
      },
    );
    expect(timedOutRes.ok).toBe(false);
    if (!timedOutRes.ok) {
      expect(timedOutRes.code).toBe("LEASE_RESOLVE_TIMEOUT");
    }

    const offlineRes = await handleScopedLeaseMissing(
      {
        hubLeaseBroker: {
          resolveGitLease: async () => ({
            status: "offline",
            code: "HUB_UNREACHABLE",
            message: "hub offline",
          }),
          getActiveGitLease: () => null,
          getLatestGitLeaseStatus: () => null,
        },
        trackScopedHandle: (_a, id) => tracked.push(id),
        getHostId: () => "host-1",
      },
      {
        session: baseSession,
        memberId: "alice",
        memberUserId: 42,
        repoSlug: "acme/app",
        targetHost: "git.ezcloud.cc",
        hubUrlFallback: "https://hub.ezcloud.cc",
      },
    );
    expect(offlineRes.ok).toBe(false);
    if (!offlineRes.ok) {
      expect(offlineRes.code).toBe("HUB_UNREACHABLE");
      expect(offlineRes.message).toContain("hub offline");
    }

    const pendingRes = await handleScopedLeaseMissing(
      {
        hubLeaseBroker: {
          resolveGitLease: async () => ({
            status: "pending_approval",
            approvalId: "apr_track_1",
            leaseId: "lse_track_1",
            expiresAt: new Date(Date.now() + 1800_000).toISOString(),
            provider: "builtin_web",
            hubUrl: "https://hub.ezcloud.cc",
          }),
          getActiveGitLease: () => null,
          getLatestGitLeaseStatus: () => null,
        },
        trackScopedHandle: (_a, id) => tracked.push(id),
        getHostId: () => "host-1",
      },
      {
        session: baseSession,
        memberId: "alice",
        memberUserId: 42,
        repoSlug: "acme/app",
        targetHost: "git.ezcloud.cc",
        hubUrlFallback: "https://hub.ezcloud.cc",
      },
    );
    expect(pendingRes.ok).toBe(false);
    expect(tracked).toEqual(["apr_track_1", "lse_track_1"]);

    // MEDIUM-R2-1: late resolution after timeout still tracks/revokes handle; forgotten session revokes immediately
    const lateRevoked: string[] = [];
    const lateBroker = trackBroker(
      new HubLeaseBroker({
        loadCredentials: () => ({
          ok: true,
          hub: {
            hubUrl: "https://hub.ezcloud.cc",
            envId: 1,
            envSlug: "dev-1",
            envCredential: "cdah_env_late",
          },
        }),
        fetchImpl: (async (url, init) => {
          if (init?.method === "DELETE") {
            lateRevoked.push(decodeURIComponent(String(url).split("/").pop() ?? ""));
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch,
      }),
    );
    const lateUds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: lateBroker,
        getRoster: () => [],
        giteaStrictHosts: ["git.ezcloud.cc"],
        getHubUrl: () => "https://hub.ezcloud.cc",
        getHostId: () => "host-1",
      }),
    );
    lateUds.registerSession({
      agentId: "ag_late_alive",
      workspaceId: null,
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
      botId: "bot-ops",
      botScope: "team",
      sessionMode: "bot_main_scoped",
      maxTtlSec: 1800,
      repoSlugs: ["acme/app"],
    });
    lateUds.registerSession({
      agentId: "ag_late_gone",
      workspaceId: null,
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
      botId: "bot-ops",
      botScope: "team",
      sessionMode: "bot_main_scoped",
      maxTtlSec: 1800,
      repoSlugs: ["acme/app"],
    });

    let resolveLateAlive!: (res: Awaited<ReturnType<HubLeaseBroker["resolveGitLease"]>>) => void;
    const lateAlivePromise = handleScopedLeaseMissing(
      {
        hubLeaseBroker: {
          resolveGitLease: () =>
            new Promise((resolve) => {
              resolveLateAlive = resolve;
            }),
          getActiveGitLease: () => null,
          getLatestGitLeaseStatus: () => null,
        },
        trackScopedHandle: (agentId, handleId) =>
          lateUds.trackOrRevokeScopedHandle(agentId, handleId),
        getHostId: () => "host-1",
        openTimeoutMs: 50,
      },
      {
        session: { ...baseSession, agentId: "ag_late_alive" },
        memberId: "alice",
        memberUserId: 42,
        repoSlug: "acme/app",
        targetHost: "git.ezcloud.cc",
        hubUrlFallback: "https://hub.ezcloud.cc",
      },
    );
    const lateAliveOut = await lateAlivePromise;
    expect(lateAliveOut.ok).toBe(false);
    resolveLateAlive({
      status: "pending_approval",
      approvalId: "apr_late_alive",
      expiresAt: new Date(Date.now() + 1800_000).toISOString(),
      provider: "builtin_web",
      hubUrl: "https://hub.ezcloud.cc",
    });
    await new Promise((r) => setTimeout(r, 20));
    // Still alive when late result arrived -> tracked, then revoked on forgetAgent
    const revokeSpy = vi.spyOn(lateBroker, "revokeGitLease");
    lateUds.forgetAgent("ag_late_alive");
    expect(revokeSpy).toHaveBeenCalledWith("apr_late_alive");

    // Forgotten BEFORE late result arrives -> revoked immediately by trackOrRevokeScopedHandle
    let resolveLateGone!: (res: Awaited<ReturnType<HubLeaseBroker["resolveGitLease"]>>) => void;
    const lateGonePromise = handleScopedLeaseMissing(
      {
        hubLeaseBroker: {
          resolveGitLease: () =>
            new Promise((resolve) => {
              resolveLateGone = resolve;
            }),
          getActiveGitLease: () => null,
          getLatestGitLeaseStatus: () => null,
        },
        trackScopedHandle: (agentId, handleId) =>
          lateUds.trackOrRevokeScopedHandle(agentId, handleId),
        getHostId: () => "host-1",
        openTimeoutMs: 50,
      },
      {
        session: { ...baseSession, agentId: "ag_late_gone" },
        memberId: "alice",
        memberUserId: 42,
        repoSlug: "acme/app",
        targetHost: "git.ezcloud.cc",
        hubUrlFallback: "https://hub.ezcloud.cc",
      },
    );
    lateUds.forgetAgent("ag_late_gone");
    await lateGonePromise;
    revokeSpy.mockClear();
    resolveLateGone({
      status: "pending_approval",
      approvalId: "apr_late_gone",
      expiresAt: new Date(Date.now() + 1800_000).toISOString(),
      provider: "builtin_web",
      hubUrl: "https://hub.ezcloud.cc",
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(revokeSpy).toHaveBeenCalledWith("apr_late_gone");
    void lateRevoked;
  });

  it("isolates concurrent in-flight human 4h leases from bot_main_scoped and guards tryReopenExpiredGitLease before redeem (HIGH-R2-1)", async () => {
    const mockNow = 1_760_200_000_000;
    const postBotIds: string[] = [];
    let redeemCount = 0;
    let releaseHuman!: () => void;
    const humanGate = new Promise<void>((resolve) => {
      releaseHuman = resolve;
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        now: () => mockNow,
        loadCredentials: () => ({
          ok: true,
          hub: {
            hubUrl: "https://hub.ezcloud.cc",
            envId: 1,
            envSlug: "dev-1",
            envCredential: "cdah_env_inflight",
          },
        }),
        fetchImpl: (async (url, init) => {
          const urlStr = String(url);
          if (init?.method === "POST" && urlStr.endsWith("/ephemeral-keys")) {
            const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
            const bid = String(body.bot_id ?? "");
            postBotIds.push(bid);
            if (bid === "workspace:ws_human_inflight") {
              await humanGate;
              return new Response(
                JSON.stringify({
                  status: "active",
                  lease_id: "lse_human_inflight",
                  redeem_token: "rt_human_inflight",
                  expires_at: new Date(mockNow + 14_400_000).toISOString(),
                  repo_scopes: ["acme/app"],
                }),
                { status: 200 },
              );
            }
            return new Response(
              JSON.stringify({
                status: "active",
                lease_id: "lse_ops_inflight",
                redeem_token: "rt_ops_inflight",
                expires_at: new Date(mockNow + 1800_000).toISOString(),
                repo_scopes: ["acme/app"],
              }),
              { status: 200 },
            );
          }
          if (init?.method === "POST" && urlStr.includes("/redeem")) {
            redeemCount += 1;
            return new Response(
              JSON.stringify({
                username: "alice",
                token: "gta_tok",
                expires_at: new Date(mockNow + 600_000).toISOString(),
              }),
              { status: 200 },
            );
          }
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      }),
    );

    const humanInFlight = broker.resolveGitLease({
      botId: "workspace:ws_human_inflight",
      memberUserId: 42,
      hostId: "host-dev",
      repoSlugs: ["acme/app"],
      ttlSec: 14_400,
      purpose: "human inflight",
    });
    const opsIsolated = await broker.resolveGitLease({
      botId: "bot-ops",
      memberUserId: 42,
      hostId: "host-dev",
      repoSlugs: ["acme/app"],
      ttlSec: 1800,
      disableCrossSessionReuse: true,
      purpose: "ops isolated",
    });
    releaseHuman();
    const humanDone = await humanInFlight;
    expect(postBotIds).toEqual(["workspace:ws_human_inflight", "bot-ops"]);
    expect(humanDone.status === "active" && humanDone.leaseId).toBe("lse_human_inflight");
    expect(opsIsolated.status === "active" && opsIsolated.leaseId).toBe("lse_ops_inflight");

    // tryReopenExpiredGitLease refuses to redeem mismatched botId / oversized TTL returned by broker
    const fakeMismatchBroker = {
      getActiveGitLease: () => null,
      getPendingGitApproval: () => null,
      getLatestGitLeaseStatus: () => null,
      resolveGitLease: async () => ({
        status: "active" as const,
        leaseId: "lse_foreign_4h",
        expiresAt: new Date(mockNow + 14_400_000).toISOString(),
        expiresAtMs: mockNow + 14_400_000,
        ttlSec: 14_400,
        repoScopes: ["acme/app"],
        memberUserId: 42,
        botId: "workspace:ws_other",
        hubUrl: "https://hub.ezcloud.cc",
        envId: 1,
      }),
      redeemGitCredential: async () => {
        redeemCount += 1;
        return { ok: true as const, username: "alice", token: "should_not_redeem", expiresAt: "" };
      },
      revokeGitLease: async () => {},
    } as unknown as HubLeaseBroker;
    const alice = {
      id: "alice",
      name: "Alice",
      email: "alice@ezcloud.cc",
      enabled: true,
      hubUserId: 42,
    };
    const uds = trackServer(
      new GiteaUdsServer({
        dataDir: tmpDataDir,
        hubLeaseBroker: fakeMismatchBroker,
        getRoster: () => [alice],
        giteaStrictHosts: ["git.ezcloud.cc"],
        getHubUrl: () => "https://hub.ezcloud.cc",
        getHostId: () => "host-dev",
        now: () => mockNow,
      }),
    );
    const opsReg = uds.registerSession({
      agentId: "ag_ops_guard",
      workspaceId: null,
      workspaceOwnerId: "alice",
      actorMemberId: "alice",
      botId: "bot-ops",
      botScope: "team",
      sessionMode: "bot_main_scoped",
      maxTtlSec: 1800,
      repoSlugs: ["acme/app"],
    });
    const deniedResp = await uds.handleRequest({
      ipcToken: opsReg.ipcToken,
      kind: "git_http",
      host: "git.ezcloud.cc",
      repoSlug: "acme/app",
    });
    expect(deniedResp.ok).toBe(false);
    if (!deniedResp.ok) {
      expect(deniedResp.code).toBe("REPO_SCOPE_DENIED");
    }
    expect(redeemCount).toBe(0);
  });
});
