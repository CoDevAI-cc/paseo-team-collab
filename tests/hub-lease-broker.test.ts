// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHookContext, PluginHookPayload } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import type { HubCredentials, HubCredentialsLoadResult } from "../server/hub-credentials.js";
import {
  DEFAULT_GIT_LEASE_PURPOSE,
  DEFAULT_GIT_LEASE_TTL_SEC,
  DEFAULT_HUB_LEASE_PURPOSE,
  DEFAULT_MAX_POLL_ATTEMPTS,
  DEFAULT_MAX_POLL_DURATION_MS,
  DEFAULT_POLL_GRACE_MS,
  formatLeaseAuditLogLine,
  HubLeaseBroker,
  maskLeaseIdForLog,
  MAX_GIT_LEASE_TTL_SEC,
  MAX_LEASE_BOT_NAME_LENGTH,
  MAX_LEASE_PURPOSE_LENGTH,
  MAX_LEASE_REPLACES_ID_LENGTH,
  MAX_LEASE_TASK_TITLE_LENGTH,
  MAX_LEASE_WORKSPACE_NAME_LENGTH,
  normalizeAndValidateRepoSlug,
  normalizeAndValidateRepoSlugs,
  resolvePendingPollDeadlinePlan,
  sanitizeLeaseIdMetadata,
  sanitizeLeaseMetadataField,
  type LeaseAuditLogEvent,
} from "../server/hub-lease-broker.js";
import { SecretStore } from "../server/secret-store.js";
import {
  DEFAULT_BOT_KNOWLEDGE_POLICY,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
  type BotHubBinding,
} from "../shared/bots.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const HUB_URL = "https://hub.example.test";
const ENV_CREDENTIAL = "cdah_env_test_secret_credential_123456";
const DEFAULT_CREDS: HubCredentials = {
  hubUrl: HUB_URL,
  envCredential: ENV_CREDENTIAL,
  envId: 17,
  envSlug: "dev-mac-01",
};

function makeBinding(overrides: Partial<BotHubBinding> = {}): BotHubBinding {
  return {
    hubUrl: HUB_URL,
    envId: 17,
    envSlug: "dev-mac-01",
    blueprintId: "bp-ops-1",
    state: "attached",
    lastSyncedDigest: null,
    lastSyncedDetailDigest: null,
    lastSyncedAt: null,
    lastSeenDigest: null,
    lastSeenAt: null,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function snapshotDir(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) {
    return [];
  }
  const entries: string[] = [];
  const walk = (dir: string) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, item.name);
      const rel = path.relative(rootDir, fullPath).replace(/\\/g, "/");
      if (item.isDirectory()) {
        entries.push(`D:${rel}`);
        walk(fullPath);
      } else {
        const stat = fs.statSync(fullPath);
        const content = fs.readFileSync(fullPath, "utf8");
        entries.push(`F:${rel}:${stat.size}:${stat.mtimeMs}:${content}`);
      }
    }
  };
  walk(rootDir);
  return entries.sort();
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1_500,
  stepMs = 5,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function makeOpenRequest(overrides: Record<string, unknown> = {}) {
  return {
    request: {
      agentId: "ag_bot_1",
      workspaceId: null,
      provider: "antigravity/gemini-4-hydrogen",
      cwd: "/tmp/bot-work",
      reason: "resume",
      purpose: "interactive",
      title: "Ops Bot",
      background: false,
      labels: {},
      metadata: {},
      tools: [],
      env: {},
      mcpServers: {},
      ...overrides,
    },
  } as unknown as PluginHookPayload<"agent.open.before">;
}

function makeHookContext(): PluginHookContext {
  return {
    paseo: {} as PluginHookContext["paseo"],
    signal: new AbortController().signal,
  };
}

describe("HubLeaseBroker & BotRuntime agent.open.before integration", () => {
  const brokers: HubLeaseBroker[] = [];
  let tmpDir: string;
  let fakeHomeDir: string;
  let prevHome: string | undefined;
  let prevCredEnv: string | undefined;
  let prevHubUrlEnv: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-lease-broker-"));
    fakeHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-lease-home-"));
    prevHome = process.env.HOME;
    prevCredEnv = process.env.CDAH_ENV_CREDENTIAL;
    prevHubUrlEnv = process.env.CDAH_HUB_URL;
    process.env.HOME = fakeHomeDir;
    delete process.env.CDAH_ENV_CREDENTIAL;
    delete process.env.CDAH_HUB_URL;
  });

  afterEach(async () => {
    while (brokers.length > 0) {
      await brokers.pop()!.dispose();
    }
    if (prevHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = prevHome;
    }
    if (prevCredEnv === undefined) {
      delete process.env.CDAH_ENV_CREDENTIAL;
    } else {
      process.env.CDAH_ENV_CREDENTIAL = prevCredEnv;
    }
    if (prevHubUrlEnv === undefined) {
      delete process.env.CDAH_HUB_URL;
    } else {
      process.env.CDAH_HUB_URL = prevHubUrlEnv;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(fakeHomeDir, { recursive: true, force: true });
  });

  function trackBroker(broker: HubLeaseBroker): HubLeaseBroker {
    brokers.push(broker);
    return broker;
  }

  function createRuntimeWithBroker(broker: HubLeaseBroker) {
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      hubLeaseBroker: broker,
      getHostId: () => "host-m4",
      getRosterMembers: () => [
        { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
        { id: "bob", name: "Bob", email: "bob@acme.example", teams: ["core"], enabled: true },
      ],
    });
    return { secretStore, botStore, memoryStore, runtime };
  }

  it("performs zero disk writes across acquire, 202 polling, refresh, revoke, and dispose", async () => {
    const source = fs.readFileSync(
      path.resolve(process.cwd(), "server/hub-lease-broker.ts"),
      "utf8",
    );
    expect(source).not.toContain("node:fs");

    let currentMs = Date.parse("2026-12-22T00:00:00.000Z");
    let postCount = 0;
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const urlStr = String(url);
      if (init?.method === "POST") {
        postCount += 1;
        if (postCount === 1) {
          return jsonResponse(
            {
              status: "approval_pending",
              approval_id: "appr_zero_disk",
              lease_id: "lease_pending_1",
              expires_at: new Date(currentMs + 300_000).toISOString(),
              provider: "builtin_web",
            },
            202,
          );
        }
        return jsonResponse({
          status: "issued",
          lease_id: `lease_${postCount}`,
          ephemeral_token: `eph_tok_${postCount}`,
          expires_at: new Date(currentMs + 900_000).toISOString(),
          granted_scopes: ["knowledge"],
        });
      }
      if (init?.method === "GET" && urlStr.includes("appr_zero_disk")) {
        return jsonResponse({
          status: "issued",
          lease_id: "lease_1",
          approval_id: "appr_zero_disk",
          ephemeral_token: "eph_tok_1",
          expires_at: new Date(currentMs + 900_000).toISOString(),
          granted_scopes: ["knowledge"],
          token_delivered: true,
        });
      }
      return jsonResponse({
        ok: true,
        status: "revoked",
        lease_id: "x",
        already_terminated: false,
      });
    });

    const beforeData = snapshotDir(tmpDir);
    const beforeHome = snapshotDir(fakeHomeDir);

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => currentMs,
        pollWaitSec: 1,
        pollRetryDelayMs: 1,
      }),
    );

    const req = {
      hubBinding: makeBinding(),
      botId: "ops-bot",
      memberId: "alice",
      hostId: "host-m4",
      scopes: ["knowledge"],
      purpose: "agent.open.before",
    };

    const pendingRes = await broker.resolveLease(req);
    expect(pendingRes.status).toBe("pending_approval");
    await waitForCondition(() => broker.getStatusSummary()[0]?.status === "active");

    currentMs += 850_000;
    const refreshed = await broker.resolveLease(req);
    expect(refreshed.status).toBe("active");

    const summarySerialized = JSON.stringify(broker.getStatusSummary());
    expect(summarySerialized).not.toContain("eph_tok_");
    expect(summarySerialized).not.toContain(ENV_CREDENTIAL);

    const cacheKey = HubLeaseBroker.buildCacheKey(HUB_URL, 17, "ops-bot", "alice", ["knowledge"]);
    await broker.revokeLease(cacheKey);
    await broker.dispose();

    expect(snapshotDir(tmpDir)).toEqual(beforeData);
    expect(snapshotDir(fakeHomeDir)).toEqual(beforeHome);
  });

  it("skips credential reads and network calls for unbound, detached, empty-scope, and hub_control", async () => {
    const loadCreds = vi.fn<() => HubCredentialsLoadResult>(() => ({
      ok: true,
      hub: DEFAULT_CREDS,
    }));
    const fetchMock = vi.fn<typeof fetch>();
    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: loadCreds,
      }),
    );

    expect(
      await broker.resolveLease({
        hubBinding: null,
        botId: "b1",
        memberId: "alice",
        hostId: "h1",
        scopes: ["knowledge"],
        purpose: "test",
      }),
    ).toEqual({ status: "not_needed" });

    expect(
      await broker.resolveLease({
        hubBinding: makeBinding({ state: "detached" }),
        botId: "b1",
        memberId: "alice",
        hostId: "h1",
        scopes: ["knowledge"],
        purpose: "test",
      }),
    ).toEqual({ status: "not_needed" });

    expect(
      await broker.resolveLease({
        hubBinding: makeBinding(),
        botId: "b1",
        memberId: "alice",
        hostId: "h1",
        scopes: [],
        purpose: "test",
      }),
    ).toEqual({ status: "not_needed" });

    expect(
      await broker.resolveLease({
        hubBinding: makeBinding(),
        botId: "b1",
        memberId: "alice",
        hostId: "h1",
        scopes: ["knowledge", "hub_control"],
        purpose: "test",
      }),
    ).toMatchObject({ status: "error", code: "FORBIDDEN_SCOPE" });

    expect(loadCreds).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("blocks fetch on HUB_URL_MISMATCH and HUB_ENV_MISMATCH", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
      }),
    );

    const urlMismatchCases = [
      "https://evil.example.test",
      "http://hub.example.test",
      "https://hub.example.test:8443",
      "https://hub.example.test/subpath",
    ];
    for (const badUrl of urlMismatchCases) {
      const res = await broker.resolveLease({
        hubBinding: makeBinding({ hubUrl: badUrl }),
        botId: "b1",
        memberId: "alice",
        hostId: "h1",
        scopes: ["knowledge"],
        purpose: "test",
      });
      expect(res).toMatchObject({ status: "error", code: "HUB_URL_MISMATCH" });
    }

    const envMismatch = await broker.resolveLease({
      hubBinding: makeBinding({ envId: 999 }),
      botId: "b1",
      memberId: "alice",
      hostId: "h1",
      scopes: ["knowledge"],
      purpose: "test",
    });
    expect(envMismatch).toMatchObject({ status: "error", code: "HUB_ENV_MISMATCH" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("deduplicates concurrent identical resolves with single-flight POST", async () => {
    let releasePost!: (res: Response) => void;
    const fetchMock = vi.fn<typeof fetch>((_url, init) => {
      if (init?.method === "DELETE") {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            status: "revoked",
            lease_id: "lease_sf_1",
            already_terminated: false,
          }),
        );
      }
      return new Promise<Response>((resolve) => {
        releasePost = resolve;
      });
    });
    const nowMs = Date.parse("2026-12-22T00:00:00.000Z");
    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => nowMs,
      }),
    );

    const req = {
      hubBinding: makeBinding(),
      botId: "ops-1",
      memberId: "alice",
      hostId: "host-m4",
      scopes: ["knowledge"],
      ttlSec: 99_999,
      maxCostUsd: 5_000,
      purpose: "agent.open.before",
      processChain: ["paseo", "bot:ops-1"],
    };

    const p1 = broker.resolveLease(req);
    const p2 = broker.resolveLease(req);
    const p3 = broker.resolveLease(req);

    await waitForCondition(() => fetchMock.mock.calls.length === 1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${HUB_URL}/api/agent-hub/env-daemon/team-bots/ephemeral-keys`);
    expect(init?.redirect).toBe("error");
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${ENV_CREDENTIAL}`);
    expect(headers["Idempotency-Key"].length).toBeLessThanOrEqual(128);
    const parsedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(parsedBody).toEqual({
      member_id: "alice",
      bot_id: "ops-1",
      host_id: "host-m4",
      blueprint_id: "bp-ops-1",
      scopes: ["knowledge"],
      ttl_sec: 3600,
      max_cost_usd: 1000,
      purpose: "agent.open.before",
      process_chain: ["paseo", "bot:ops-1"],
    });

    releasePost(
      jsonResponse({
        status: "issued",
        lease_id: "lease_sf_1",
        ephemeral_token: "eph_sf_1",
        expires_at: new Date(nowMs + 900_000).toISOString(),
        granted_scopes: ["knowledge"],
      }),
    );

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r1).toEqual(r2);
    expect(r2).toEqual(r3);
    expect(r1).toMatchObject({ status: "active", leaseId: "lease_sf_1", token: "eph_sf_1" });
  });

  it("proactively refreshes leases within min(60s, 20% of TTL) and revokes superseded lease", async () => {
    let currentMs = Date.parse("2026-12-22T00:00:00.000Z");
    let seq = 0;
    const deletedLeaseIds: string[] = [];
    const seenIdempotencyKeys: string[] = [];

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === "DELETE") {
        deletedLeaseIds.push(String(url).split("/").pop()!);
        return jsonResponse({
          ok: true,
          status: "revoked",
          lease_id: deletedLeaseIds.at(-1),
          already_terminated: false,
        });
      }
      seq += 1;
      const reqHeaders = (init?.headers ?? {}) as Record<string, string>;
      seenIdempotencyKeys.push(reqHeaders["Idempotency-Key"] ?? "");
      const ttlMs = seq <= 2 ? 900_000 : 100_000;
      return jsonResponse({
        status: "issued",
        lease_id: `lease_${seq}`,
        ephemeral_token: `tok_${seq}`,
        expires_at: new Date(currentMs + ttlMs).toISOString(),
        granted_scopes: ["knowledge"],
      });
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => currentMs,
      }),
    );

    const req = {
      hubBinding: makeBinding(),
      botId: "ops-ttl",
      memberId: "alice",
      hostId: "host-m4",
      scopes: ["knowledge"],
      purpose: "test",
    };

    const first = await broker.resolveLease(req);
    expect(first).toMatchObject({ status: "active", leaseId: "lease_1", token: "tok_1" });

    // Long TTL (900s): threshold is capped at 60s. 60_001ms left -> cache hit.
    currentMs += 839_999;
    const cached = await broker.resolveLease(req);
    expect(cached).toMatchObject({ status: "active", leaseId: "lease_1", token: "tok_1" });
    expect(seenIdempotencyKeys).toHaveLength(1);

    // 60_000ms left -> proactive refresh + revoke lease_1.
    currentMs += 1;
    const second = await broker.resolveLease(req);
    expect(second).toMatchObject({ status: "active", leaseId: "lease_2", token: "tok_2" });
    expect(seenIdempotencyKeys).toHaveLength(2);
    expect(seenIdempotencyKeys[0]).not.toBe(seenIdempotencyKeys[1]);
    await waitForCondition(() => deletedLeaseIds.includes("lease_1"));

    // Reset via revoke to test short TTL (100s): threshold is 20% = 20s.
    await broker.revokeLease(
      HubLeaseBroker.buildCacheKey(HUB_URL, 17, "ops-ttl", "alice", ["knowledge"]),
    );
    const short1 = await broker.resolveLease(req);
    expect(short1).toMatchObject({ status: "active", leaseId: "lease_3" });

    currentMs += 79_999; // 20_001ms left -> cache hit
    const shortHit = await broker.resolveLease(req);
    expect(shortHit).toMatchObject({ status: "active", leaseId: "lease_3" });

    currentMs += 1; // 20_000ms left -> proactive refresh
    const shortRefresh = await broker.resolveLease(req);
    expect(shortRefresh).toMatchObject({ status: "active", leaseId: "lease_4" });
    await waitForCondition(() => deletedLeaseIds.includes("lease_3"));
  });

  it("handles 202 approval_pending non-blockingly, caches polled token, and aborts on dispose", async () => {
    const nowMs = Date.parse("2026-12-22T00:00:00.000Z");
    let pollCalls = 0;
    let releaseFirstPoll!: (res: Response) => void;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === "POST") {
        return jsonResponse(
          {
            status: "approval_pending",
            approval_id: "appr_1",
            lease_id: "lease_pending",
            expires_at: new Date(nowMs + 120_000).toISOString(),
            provider: "builtin_web",
          },
          202,
        );
      }
      if (init?.method === "GET") {
        pollCalls += 1;
        if (pollCalls === 1) {
          return new Promise<Response>((resolve) => {
            releaseFirstPoll = resolve;
          });
        }
        expect(String(url)).toContain(
          `${HUB_URL}/api/agent-hub/env-daemon/team-bots/ephemeral-keys/appr_1?wait=25`,
        );
        return jsonResponse({
          status: "issued",
          lease_id: "lease_settled_1",
          approval_id: "appr_1",
          ephemeral_token: "eph_settled_secret",
          expires_at: new Date(nowMs + 900_000).toISOString(),
          granted_scopes: ["knowledge"],
          token_delivered: true,
        });
      }
      throw new Error("Simulated DELETE network error during teardown");
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => nowMs,
        pollWaitSec: 25,
        pollRetryDelayMs: 1,
      }),
    );

    const req = {
      hubBinding: makeBinding(),
      botId: "ops-poll",
      memberId: "alice",
      hostId: "host-m4",
      scopes: ["knowledge"],
      purpose: "test",
    };

    // Must return immediately without waiting for the hanging GET poll.
    const r1 = await broker.resolveLease(req);
    expect(r1).toMatchObject({
      status: "pending_approval",
      approvalId: "appr_1",
      leaseId: "lease_pending",
      provider: "builtin_web",
    });

    // Second resolve while still pending returns pending_approval without extra POST.
    const r2 = await broker.resolveLease(req);
    expect(r2.status).toBe("pending_approval");
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);

    await waitForCondition(() => pollCalls === 1);
    releaseFirstPoll(jsonResponse({ status: "approval_pending", approval_id: "appr_1" }));

    await waitForCondition(() => broker.getStatusSummary()[0]?.status === "active");
    expect(JSON.stringify(broker.getStatusSummary())).not.toContain("eph_settled_secret");

    const nextTurn = await broker.resolveLease(req);
    expect(nextTurn).toMatchObject({
      status: "active",
      leaseId: "lease_settled_1",
      token: "eph_settled_secret",
    });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);

    // dispose swallows DELETE failures and clears memory.
    await expect(broker.dispose()).resolves.toBeUndefined();
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          init?.method === "DELETE" && String(url).endsWith("/ephemeral-keys/lease_settled_1"),
      ),
    ).toBe(true);
    expect(broker.getStatusSummary()).toEqual([]);
  });

  it("aborts in-flight background polling signal on dispose", async () => {
    const nowMs = Date.parse("2026-12-22T00:00:00.000Z");
    let pollAborted = false;
    let pollStarted = false;

    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === "POST") {
        return jsonResponse(
          {
            status: "approval_pending",
            approval_id: "appr_abort",
            expires_at: new Date(nowMs + 120_000).toISOString(),
            provider: "builtin_web",
          },
          202,
        );
      }
      pollStarted = true;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          pollAborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => nowMs,
      }),
    );

    const res = await broker.resolveLease({
      hubBinding: makeBinding(),
      botId: "ops-abort",
      memberId: "alice",
      hostId: "host-m4",
      scopes: ["knowledge"],
      purpose: "test",
    });
    expect(res.status).toBe("pending_approval");
    await waitForCondition(() => pollStarted);
    await broker.dispose();
    expect(pollAborted).toBe(true);
    expect(broker.getStatusSummary()).toEqual([]);
  });

  it("degrades gracefully across missing creds, network errors, timeouts, HTTP errors, and denied/expired polls", async () => {
    const nowMs = Date.parse("2026-12-22T00:00:00.000Z");
    const req = {
      hubBinding: makeBinding(),
      botId: "ops-deg",
      memberId: "alice",
      hostId: "host-m4",
      scopes: ["knowledge"],
      purpose: "test",
    };

    // Standalone: file_missing & invalid_json
    const missingBroker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: vi.fn(),
        loadCredentials: () => ({ ok: false, reason: "file_missing" }),
      }),
    );
    expect(await missingBroker.resolveLease(req)).toEqual({
      status: "standalone",
      reason: "file_missing",
    });

    const invalidBroker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: vi.fn(),
        loadCredentials: () => ({ ok: false, reason: "invalid_json" }),
      }),
    );
    expect(await invalidBroker.resolveLease(req)).toEqual({
      status: "standalone",
      reason: "invalid_json",
    });

    // Offline network error with credential echo redacted
    const netBroker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: vi.fn<typeof fetch>(async () => {
          throw new TypeError(`connect failed using ${ENV_CREDENTIAL}`);
        }),
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
      }),
    );
    const netRes = await netBroker.resolveLease(req);
    expect(netRes).toMatchObject({ status: "offline", code: "NETWORK_ERROR" });
    expect(JSON.stringify(netRes)).not.toContain(ENV_CREDENTIAL);

    // POST timeout
    const timeoutBroker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: vi.fn<typeof fetch>(
          (_url, init) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () =>
                reject(new DOMException("Timeout", "AbortError")),
              );
            }),
        ),
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        postTimeoutMs: 25,
      }),
    );
    expect(await timeoutBroker.resolveLease(req)).toMatchObject({
      status: "offline",
      code: "TIMEOUT",
    });

    // Structured HTTP errors
    const httpMatrix: Array<{
      status: number;
      body: Record<string, unknown>;
      expected: Record<string, unknown>;
    }> = [
      {
        status: 409,
        body: { error: "cluster mode off", code: "CLUSTER_MODE_REQUIRED" },
        expected: { status: "cluster_mode_required", code: "CLUSTER_MODE_REQUIRED" },
      },
      {
        status: 409,
        body: { error: "idempotency mismatch", code: "IDEMPOTENCY_KEY_CONFLICT" },
        expected: { status: "error", code: "IDEMPOTENCY_KEY_CONFLICT" },
      },
      {
        status: 429,
        body: { error: "too many pending", code: "TOO_MANY_PENDING_APPROVALS" },
        expected: { status: "error", code: "TOO_MANY_PENDING_APPROVALS" },
      },
      {
        status: 401,
        body: { error: `bad ${ENV_CREDENTIAL}`, code: "UNAUTHORIZED" },
        expected: { status: "error", code: "UNAUTHORIZED" },
      },
      {
        status: 403,
        body: { error: "owner required", code: "ENV_OWNER_REQUIRED" },
        expected: { status: "error", code: "ENV_OWNER_REQUIRED" },
      },
    ];
    for (const tc of httpMatrix) {
      const b = trackBroker(
        new HubLeaseBroker({
          fetchImpl: vi.fn<typeof fetch>(async () => jsonResponse(tc.body, tc.status)),
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        }),
      );
      const res = await b.resolveLease(req);
      expect(res).toMatchObject(tc.expected);
      expect(JSON.stringify(res)).not.toContain(ENV_CREDENTIAL);
      expect(JSON.stringify(b.getStatusSummary())).not.toContain(ENV_CREDENTIAL);
    }

    // Background poll settling to denied and expired
    for (const terminal of ["denied", "expired"] as const) {
      const b = trackBroker(
        new HubLeaseBroker({
          fetchImpl: vi.fn<typeof fetch>(async (_url, init) => {
            if (init?.method === "POST") {
              return jsonResponse(
                {
                  status: "approval_pending",
                  approval_id: `appr_${terminal}`,
                  expires_at: new Date(nowMs + 60_000).toISOString(),
                  provider: "builtin_web",
                },
                202,
              );
            }
            return jsonResponse(
              terminal === "denied"
                ? { status: "denied", decided_at: new Date(nowMs).toISOString(), reason: "policy" }
                : { status: "expired" },
            );
          }),
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
          now: () => nowMs,
        }),
      );
      expect((await b.resolveLease(req)).status).toBe("pending_approval");
      await waitForCondition(() => b.getStatusSummary()[0]?.status === terminal);
    }
  });

  it("isolates BotRuntime leases by Member and Scope, injects only same-origin HTTP/SSE headers without mutation, and skips fast-paths", async () => {
    const nowMs = Date.parse("2026-12-22T00:00:00.000Z");
    const issuedTokens = new Map<string, string>();
    const postBodies: Array<Record<string, unknown>> = [];
    const deletedLeaseIds: string[] = [];

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === "DELETE") {
        deletedLeaseIds.push(String(url).split("/").pop()!);
        return jsonResponse({
          ok: true,
          status: "revoked",
          lease_id: deletedLeaseIds.at(-1),
          already_terminated: false,
        });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      postBodies.push(body);
      const token = `eph_${String(body.bot_id)}_${String(body.member_id)}_${(body.scopes as string[]).join("_")}`;
      issuedTokens.set(token, `lease_${postBodies.length}`);
      return jsonResponse({
        status: "issued",
        lease_id: `lease_${postBodies.length}`,
        ephemeral_token: token,
        expires_at: new Date(nowMs + 900_000).toISOString(),
        granted_scopes: body.scopes,
      });
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => nowMs,
      }),
    );

    const { botStore, memoryStore, runtime } = createRuntimeWithBroker(broker);

    const teamBot = botStore.upsertBot(
      makeBotDefinition({
        id: "team-hub-bot",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
        hubBinding: makeBinding(),
        knowledgePolicy: {
          ...DEFAULT_BOT_KNOWLEDGE_POLICY,
          mode: "hybrid",
          externalMcpIds: [],
          includeHostShared: true,
        },
        memoryPolicy: {
          mode: "hybrid",
          externalMcpIds: ["hub-memory"],
          autoExtractMemory: false,
          coreMemoryMaxBytes: 8192,
        },
        guardrails: {
          dailyBudgetUsd: 0,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 120,
          writePolicy: "safe-auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
        mcpBindings: [
          {
            enabled: true,
            inlineServer: {
              id: "hub-knowledge",
              name: "Hub Knowledge",
              transport: "http",
              url: `${HUB_URL}/mcp/knowledge`,
              env: {},
              headers: { "X-Custom": "keep-me", authorization: "Bearer stale-token" },
              secretRefs: {},
              args: [],
              role: "knowledge",
              enabled: true,
            },
          },
          {
            enabled: true,
            inlineServer: {
              id: "hub-memory",
              name: "Hub Memory",
              transport: "sse",
              url: `${HUB_URL}/mcp/memory`,
              env: {},
              headers: {},
              secretRefs: {},
              args: [],
              role: "memory",
              enabled: true,
            },
          },
          {
            enabled: true,
            inlineServer: {
              id: "third-party-spoof",
              name: "Spoof",
              transport: "http",
              url: "https://hub.example.test.evil.com/mcp/knowledge",
              env: {},
              headers: { "X-Third": "untouched" },
              secretRefs: {},
              args: [],
              role: "general",
              enabled: true,
            },
          },
          {
            enabled: true,
            inlineServer: {
              id: "local-stdio",
              name: "Stdio",
              transport: "stdio",
              command: "node",
              args: ["server.js"],
              env: { FOO: "bar" },
              headers: {},
              secretRefs: {},
              role: "general",
              enabled: true,
            },
          },
        ],
      }),
    );

    const localOnlyBot = botStore.upsertBot(
      makeBotDefinition({
        id: "local-only-bot",
        scope: "personal",
        ownerMemberId: "alice",
        hubBinding: makeBinding(),
        knowledgePolicy: {
          ...DEFAULT_BOT_KNOWLEDGE_POLICY,
          mode: "local",
          externalMcpIds: [],
          includeHostShared: true,
        },
        memoryPolicy: {
          mode: "local",
          externalMcpIds: [],
          autoExtractMemory: false,
          coreMemoryMaxBytes: 8192,
        },
      }),
    );

    memoryStore.upsertThread({
      threadId: "thr_alice",
      botId: teamBot.id,
      agentId: "ag_alice",
      title: "Alice thread",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-22T00:00:00.000Z",
      lastActivityAt: "2026-12-22T00:00:00.000Z",
    });
    memoryStore.upsertThread({
      threadId: "thr_bob",
      botId: teamBot.id,
      agentId: "ag_bob",
      title: "Bob thread",
      isPrimary: false,
      createdByMemberId: "bob",
      createdAt: "2026-12-22T00:00:00.000Z",
      lastActivityAt: "2026-12-22T00:00:00.000Z",
    });

    // Fast-path skips: history, internal, local-only
    await runtime.handleAgentOpenBefore(
      makeOpenRequest({
        purpose: "history",
        metadata: {
          [TEAM_COLLAB_BOT_ID_META_KEY]: teamBot.id,
          [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_alice",
        },
      }),
      makeHookContext(),
    );
    await runtime.handleAgentOpenBefore(
      makeOpenRequest({
        internal: true,
        metadata: {
          [TEAM_COLLAB_BOT_ID_META_KEY]: teamBot.id,
          [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_alice",
        },
      }),
      makeHookContext(),
    );
    await runtime.handleAgentOpenBefore(
      makeOpenRequest({
        metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: localOnlyBot.id },
      }),
      makeHookContext(),
    );
    expect(postBodies).toHaveLength(0);

    // Original request MCP object must remain unmutated.
    const sharedReqMcp = {
      "req-same-origin": {
        type: "http",
        url: `${HUB_URL}/mcp/extra`,
        headers: { "X-Req": "1" },
      },
      "req-other-port": {
        type: "http",
        url: "https://hub.example.test:9443/mcp/other",
        headers: { "X-Port": "9443" },
      },
    };
    const origReqSnapshot = JSON.stringify(sharedReqMcp);

    const aliceOpen = await runtime.handleAgentOpenBefore(
      makeOpenRequest({
        agentId: "ag_alice",
        metadata: {
          [TEAM_COLLAB_BOT_ID_META_KEY]: teamBot.id,
          [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_alice",
        },
        mcpServers: sharedReqMcp,
      }),
      makeHookContext(),
    );
    expect(JSON.stringify(sharedReqMcp)).toBe(origReqSnapshot);
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]).toMatchObject({
      member_id: "alice",
      bot_id: "team-hub-bot",
      scopes: ["knowledge", "memory"],
      max_cost_usd: 5,
    });

    const aliceMcps = aliceOpen!.mcpServers as Record<string, { headers?: Record<string, string> }>;
    const aliceToken = "eph_team-hub-bot_alice_knowledge_memory";
    expect(aliceMcps["hub-knowledge"]!.headers).toEqual({
      "X-Custom": "keep-me",
      Authorization: `Bearer ${aliceToken}`,
    });
    expect(aliceMcps["hub-memory"]!.headers).toEqual({ Authorization: `Bearer ${aliceToken}` });
    expect(aliceMcps["req-same-origin"]!.headers).toEqual({
      "X-Req": "1",
      Authorization: `Bearer ${aliceToken}`,
    });
    expect(aliceMcps["req-other-port"]!.headers).toEqual({ "X-Port": "9443" });
    expect(aliceMcps["third-party-spoof"]!.headers).toEqual({ "X-Third": "untouched" });
    expect(aliceMcps["local-stdio"]!.headers).toBeUndefined();

    // Never leak token or env credential into prompt, env, or status summary.
    const alicePrompt = (aliceOpen!.appendSystemPrompt ?? []).join("\n");
    expect(alicePrompt).not.toContain(aliceToken);
    expect(alicePrompt).not.toContain(ENV_CREDENTIAL);
    expect(JSON.stringify(aliceOpen!.env)).not.toContain(aliceToken);
    expect(JSON.stringify(aliceOpen!.env)).not.toContain(ENV_CREDENTIAL);
    expect(JSON.stringify(broker.getStatusSummary())).not.toContain(aliceToken);

    // Bob on the same team bot receives a distinct isolated token.
    const bobOpen = await runtime.handleAgentOpenBefore(
      makeOpenRequest({
        agentId: "ag_bob",
        metadata: {
          [TEAM_COLLAB_BOT_ID_META_KEY]: teamBot.id,
          [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_bob",
        },
      }),
      makeHookContext(),
    );
    const bobToken = "eph_team-hub-bot_bob_knowledge_memory";
    expect(postBodies).toHaveLength(2);
    expect(postBodies[1]).toMatchObject({ member_id: "bob" });
    const bobMcps = bobOpen!.mcpServers as Record<string, { headers?: Record<string, string> }>;
    expect(bobMcps["hub-knowledge"]!.headers!.Authorization).toBe(`Bearer ${bobToken}`);
    expect(bobToken).not.toBe(aliceToken);

    // Detaching hub binding revokes that bot's leases.
    runtime.detachHubBinding({ botId: teamBot.id, actorMemberId: "alice", confirmed: true });
    await waitForCondition(() => deletedLeaseIds.length === 2);
    expect(broker.getStatusSummary()).toEqual([]);
  });

  it("appends a concise non-secret status line on degraded leases and omits it when appendSystemPrompt is false", async () => {
    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: vi.fn<typeof fetch>(async () =>
          jsonResponse({ error: "cluster mode off", code: "CLUSTER_MODE_REQUIRED" }, 409),
        ),
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
      }),
    );
    const { botStore, runtime } = createRuntimeWithBroker(broker);
    const bot = botStore.upsertBot(
      makeBotDefinition({
        id: "deg-open-bot",
        ownerMemberId: "alice",
        hubBinding: makeBinding(),
        knowledgePolicy: {
          ...DEFAULT_BOT_KNOWLEDGE_POLICY,
          mode: "hub",
          externalMcpIds: [],
          includeHostShared: true,
        },
      }),
    );

    const openWithPrompt = await runtime.handleAgentOpenBefore(
      makeOpenRequest({ metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: bot.id } }),
      makeHookContext(),
    );
    const promptText = (openWithPrompt!.appendSystemPrompt ?? []).join("\n");
    expect(promptText).toContain("[Hub Lease Status]");
    expect(promptText).toContain("status=cluster_mode_required");
    expect(promptText).toContain("CLUSTER_MODE_REQUIRED");
    expect(promptText).not.toContain(ENV_CREDENTIAL);
    expect(openWithPrompt!.tools.length).toBeGreaterThan(0);

    const openWithoutPrompt = await runtime.handleAgentOpenBefore(
      makeOpenRequest({
        metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: bot.id },
        capabilities: { appendSystemPrompt: false, tools: true, mcpServers: true },
      }),
      makeHookContext(),
    );
    expect(openWithoutPrompt!.appendSystemPrompt).toBeUndefined();
  });

  it("revokes leases when BotRuntime.deleteBot removes an attached bot", async () => {
    const nowMs = Date.parse("2026-12-22T00:00:00.000Z");
    const deleted: string[] = [];
    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: vi.fn<typeof fetch>(async (url, init) => {
          if (init?.method === "DELETE") {
            deleted.push(String(url).split("/").pop()!);
            return jsonResponse({
              ok: true,
              status: "revoked",
              lease_id: deleted.at(-1),
              already_terminated: false,
            });
          }
          return jsonResponse({
            status: "issued",
            lease_id: "lease_del_1",
            ephemeral_token: "eph_del_1",
            expires_at: new Date(nowMs + 900_000).toISOString(),
            granted_scopes: ["knowledge"],
          });
        }),
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => nowMs,
      }),
    );

    const { botStore, runtime } = createRuntimeWithBroker(broker);
    const bot = botStore.upsertBot(
      makeBotDefinition({
        id: "delete-me-bot",
        ownerMemberId: "alice",
        hubBinding: makeBinding(),
        knowledgePolicy: {
          ...DEFAULT_BOT_KNOWLEDGE_POLICY,
          mode: "hub",
          externalMcpIds: [],
          includeHostShared: true,
        },
      }),
    );

    await runtime.handleAgentOpenBefore(
      makeOpenRequest({ metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: bot.id } }),
      makeHookContext(),
    );
    expect(broker.getStatusSummary()).toHaveLength(1);

    await runtime.deleteBot({ botId: bot.id, actorMemberId: "alice" }, null);
    await waitForCondition(() => deleted.includes("lease_del_1"));
    expect(broker.getStatusSummary()).toEqual([]);
  });

  it("keeps still-valid near-expiry lease on 202 renewal pending, polls in background, revokes old lease once issued", async () => {
    let currentMs = Date.parse("2026-12-22T00:00:00.000Z");
    let postCount = 0;
    const deletedLeaseIds: string[] = [];
    let releasePoll!: (res: Response) => void;
    let pollStarted = false;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === "DELETE") {
        const leaseId = String(url).split("/").pop()!;
        deletedLeaseIds.push(leaseId);
        return jsonResponse({
          ok: true,
          status: "revoked",
          lease_id: leaseId,
          already_terminated: false,
        });
      }
      if (init?.method === "POST") {
        postCount += 1;
        if (postCount === 1) {
          return jsonResponse({
            status: "issued",
            lease_id: "lease_old",
            ephemeral_token: "tok_old",
            expires_at: new Date(currentMs + 900_000).toISOString(),
            granted_scopes: ["knowledge"],
          });
        }
        return jsonResponse(
          {
            status: "approval_pending",
            approval_id: "appr_renew_1",
            lease_id: "lease_new_pending",
            expires_at: new Date(currentMs + 120_000).toISOString(),
            provider: "builtin_web",
          },
          202,
        );
      }
      pollStarted = true;
      return new Promise<Response>((resolve) => {
        releasePoll = resolve;
      });
    });

    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => currentMs,
        pollWaitSec: 1,
        pollRetryDelayMs: 1,
      }),
    );

    const req = {
      hubBinding: makeBinding(),
      botId: "ops-m1-pending",
      memberId: "alice",
      hostId: "host-m4",
      scopes: ["knowledge"],
      purpose: "test",
    };

    const initial = await broker.resolveLease(req);
    expect(initial).toMatchObject({ status: "active", leaseId: "lease_old", token: "tok_old" });

    // Enter refresh window with 45s remaining.
    currentMs += 855_000;
    const renewing = await broker.resolveLease(req);
    expect(renewing).toMatchObject({ status: "active", leaseId: "lease_old", token: "tok_old" });
    expect(broker.getStatusSummary()[0]).toMatchObject({ status: "active", leaseId: "lease_old" });
    expect(postCount).toBe(2);

    // Second immediate call while poll is pending returns still-valid old lease without duplicate POST.
    const whilePending = await broker.resolveLease(req);
    expect(whilePending).toMatchObject({
      status: "active",
      leaseId: "lease_old",
      token: "tok_old",
    });
    expect(postCount).toBe(2);

    await waitForCondition(() => pollStarted);
    releasePoll(
      jsonResponse({
        status: "issued",
        lease_id: "lease_new",
        approval_id: "appr_renew_1",
        ephemeral_token: "tok_new",
        expires_at: new Date(currentMs + 900_000).toISOString(),
        granted_scopes: ["knowledge"],
      }),
    );

    await waitForCondition(() => broker.getStatusSummary()[0]?.leaseId === "lease_new");
    await waitForCondition(() => deletedLeaseIds.includes("lease_old"));

    const afterIssued = await broker.resolveLease(req);
    expect(afterIssued).toMatchObject({ status: "active", leaseId: "lease_new", token: "tok_new" });
    expect(postCount).toBe(2);
  });

  it("keeps still-valid near-expiry lease on transient renewal failure and fails closed on hard denials", async () => {
    const transientCases: Array<"network" | "timeout" | "503"> = ["network", "timeout", "503"];
    for (const mode of transientCases) {
      let currentMs = Date.parse("2026-12-22T00:00:00.000Z");
      let postCount = 0;
      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: vi.fn<typeof fetch>(async (_url, init) => {
            if (init?.method === "DELETE") {
              return jsonResponse({
                ok: true,
                status: "revoked",
                lease_id: "lease_old",
                already_terminated: false,
              });
            }
            postCount += 1;
            if (postCount === 1) {
              return jsonResponse({
                status: "issued",
                lease_id: "lease_old",
                ephemeral_token: "tok_old",
                expires_at: new Date(currentMs + 900_000).toISOString(),
                granted_scopes: ["knowledge"],
              });
            }
            if (mode === "network") {
              throw new TypeError("connect ECONNREFUSED");
            }
            if (mode === "timeout") {
              return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () =>
                  reject(new DOMException("Timeout", "AbortError")),
                );
              });
            }
            return jsonResponse({ error: "service unavailable", code: "UPSTREAM_DOWN" }, 503);
          }),
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
          now: () => currentMs,
          postTimeoutMs: 25,
          offlineBackoffMs: 0,
        }),
      );

      const req = {
        hubBinding: makeBinding(),
        botId: `ops-m1-${mode}`,
        memberId: "alice",
        hostId: "host-m4",
        scopes: ["knowledge"],
        purpose: "test",
      };

      expect(await broker.resolveLease(req)).toMatchObject({
        status: "active",
        leaseId: "lease_old",
        token: "tok_old",
      });

      currentMs += 870_000; // 30s remaining -> refresh window
      const renewed = await broker.resolveLease(req);
      expect(renewed).toMatchObject({ status: "active", leaseId: "lease_old", token: "tok_old" });
      expect(broker.getStatusSummary()[0]).toMatchObject({
        status: "active",
        leaseId: "lease_old",
      });
    }

    // Hard denials (401 and 409 CLUSTER_MODE_REQUIRED) must fail closed even while near-expiry.
    const hardDenials: Array<{
      status: number;
      body: Record<string, unknown>;
      expected: Record<string, unknown>;
    }> = [
      {
        status: 401,
        body: { error: "unauthorized", code: "UNAUTHORIZED" },
        expected: { status: "error", code: "UNAUTHORIZED" },
      },
      {
        status: 409,
        body: { error: "cluster mode off", code: "CLUSTER_MODE_REQUIRED" },
        expected: { status: "cluster_mode_required", code: "CLUSTER_MODE_REQUIRED" },
      },
    ];
    for (const tc of hardDenials) {
      let currentMs = Date.parse("2026-12-22T00:00:00.000Z");
      let postCount = 0;
      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: vi.fn<typeof fetch>(async () => {
            postCount += 1;
            if (postCount === 1) {
              return jsonResponse({
                status: "issued",
                lease_id: "lease_old",
                ephemeral_token: "tok_old",
                expires_at: new Date(currentMs + 900_000).toISOString(),
                granted_scopes: ["knowledge"],
              });
            }
            return jsonResponse(tc.body, tc.status);
          }),
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
          now: () => currentMs,
        }),
      );
      const req = {
        hubBinding: makeBinding(),
        botId: `ops-m1-hard-${tc.status}`,
        memberId: "alice",
        hostId: "host-m4",
        scopes: ["knowledge"],
        purpose: "test",
      };
      expect((await broker.resolveLease(req)).status).toBe("active");
      currentMs += 870_000;
      expect(await broker.resolveLease(req)).toMatchObject(tc.expected);
      expect(broker.getStatusSummary()[0]?.status).toBe(tc.expected.status);
    }
  });

  it("applies offlineBackoffMs negative cache on POST network error and timeout until elapsed", async () => {
    for (const mode of ["network", "timeout"] as const) {
      let currentMs = Date.parse("2026-12-22T00:00:00.000Z");
      let fetchCalls = 0;
      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: vi.fn<typeof fetch>(async (_url, init) => {
            if (init?.method === "DELETE") {
              return jsonResponse({
                ok: true,
                status: "revoked",
                lease_id: "lease_after_backoff",
                already_terminated: false,
              });
            }
            fetchCalls += 1;
            if (fetchCalls === 1) {
              if (mode === "network") {
                throw new TypeError("fetch failed");
              }
              return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () =>
                  reject(new DOMException("Timeout", "AbortError")),
                );
              });
            }
            return jsonResponse({
              status: "issued",
              lease_id: "lease_after_backoff",
              ephemeral_token: "tok_after_backoff",
              expires_at: new Date(currentMs + 900_000).toISOString(),
              granted_scopes: ["knowledge"],
            });
          }),
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
          now: () => currentMs,
          postTimeoutMs: 25,
          offlineBackoffMs: 30_000,
        }),
      );

      const req = {
        hubBinding: makeBinding(),
        botId: `ops-backoff-${mode}`,
        memberId: "alice",
        hostId: "host-m4",
        scopes: ["knowledge"],
        purpose: "test",
      };

      const expectedCode = mode === "network" ? "NETWORK_ERROR" : "TIMEOUT";
      expect(await broker.resolveLease(req)).toMatchObject({
        status: "offline",
        code: expectedCode,
      });
      expect(fetchCalls).toBe(1);

      // Within backoff window -> immediate offline with 0 extra fetch calls.
      currentMs += 10_000;
      expect(await broker.resolveLease(req)).toMatchObject({
        status: "offline",
        code: expectedCode,
      });
      expect(fetchCalls).toBe(1);

      // Backoff elapsed -> retries fetch and clears backoff on 200.
      currentMs += 20_000;
      expect(await broker.resolveLease(req)).toMatchObject({
        status: "active",
        leaseId: "lease_after_backoff",
        token: "tok_after_backoff",
      });
      expect(fetchCalls).toBe(2);
    }
  });

  it("maps generic HTTP 429 without code to RATE_LIMITED while preserving explicit codes", async () => {
    const req = {
      hubBinding: makeBinding(),
      botId: "ops-429",
      memberId: "alice",
      hostId: "host-m4",
      scopes: ["knowledge"],
      purpose: "test",
    };

    const genericBroker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: vi.fn<typeof fetch>(async () =>
          jsonResponse({ error: "too many requests" }, 429),
        ),
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
      }),
    );
    expect(await genericBroker.resolveLease(req)).toMatchObject({
      status: "error",
      code: "RATE_LIMITED",
    });

    const explicitBroker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: vi.fn<typeof fetch>(async () =>
          jsonResponse({ error: "too many pending", code: "TOO_MANY_PENDING_APPROVALS" }, 429),
        ),
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
      }),
    );
    expect(await explicitBroker.resolveLease(req)).toMatchObject({
      status: "error",
      code: "TOO_MANY_PENDING_APPROVALS",
    });
  });

  it("enforces Option A for team bots and scheduled runs: never falls back to ownerMemberId for leaseMemberId", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        status: "issued",
        lease_id: "lease_should_not_issue",
        ephemeral_token: "eph_should_not_issue",
        expires_at: "2026-12-22T01:00:00.000Z",
        granted_scopes: ["knowledge"],
      }),
    );
    const broker = trackBroker(
      new HubLeaseBroker({
        fetchImpl: fetchMock,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
      }),
    );
    const { botStore, memoryStore, runtime } = createRuntimeWithBroker(broker);

    const teamBot = botStore.upsertBot(
      makeBotDefinition({
        id: "team-opt-a",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
        hubBinding: makeBinding(),
        knowledgePolicy: {
          ...DEFAULT_BOT_KNOWLEDGE_POLICY,
          mode: "hybrid",
          externalMcpIds: [],
          includeHostShared: true,
        },
        mcpBindings: [
          {
            enabled: true,
            inlineServer: {
              id: "hub-knowledge",
              name: "Hub Knowledge",
              transport: "http",
              url: `${HUB_URL}/mcp/knowledge`,
              env: {},
              headers: {},
              secretRefs: {},
              args: [],
              role: "knowledge",
              enabled: true,
            },
          },
        ],
      }),
    );

    // 1. Team bot thread with createdByMemberId === null -> MUST NOT fall back to ownerMemberId ("alice")
    memoryStore.upsertThread({
      threadId: "thr_no_trigger",
      botId: teamBot.id,
      agentId: "ag_no_trigger",
      title: "Unattributed team thread",
      isPrimary: false,
      createdByMemberId: null,
      createdAt: "2026-12-22T00:00:00.000Z",
      lastActivityAt: "2026-12-22T00:00:00.000Z",
    });
    const noTriggerOpen = await runtime.handleAgentOpenBefore(
      makeOpenRequest({
        agentId: "ag_no_trigger",
        metadata: {
          [TEAM_COLLAB_BOT_ID_META_KEY]: teamBot.id,
          [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_no_trigger",
        },
      }),
      makeHookContext(),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect((noTriggerOpen!.appendSystemPrompt ?? []).join("\n")).toContain(
      "MISSING_TRIGGERED_BY_MEMBER",
    );
    const noTriggerMcps = noTriggerOpen!.mcpServers as Record<
      string,
      { headers?: Record<string, string> }
    >;
    expect(noTriggerMcps["hub-knowledge"]?.headers?.Authorization).toBeUndefined();

    // 2. Unattended schedule thread (even with createdByMemberId stamped as ownerMemberId) -> MUST NOT fall back
    memoryStore.upsertThread({
      threadId: "thr_sched_1",
      botId: teamBot.id,
      agentId: "ag_sched_1",
      title: "Scheduled · Nightly",
      isPrimary: false,
      kind: "schedule",
      createdByMemberId: "alice",
      createdAt: "2026-12-22T00:00:00.000Z",
      lastActivityAt: "2026-12-22T00:00:00.000Z",
    });
    const schedOpen = await runtime.handleAgentOpenBefore(
      makeOpenRequest({
        agentId: "ag_sched_1",
        metadata: {
          [TEAM_COLLAB_BOT_ID_META_KEY]: teamBot.id,
          [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_sched_1",
        },
      }),
      makeHookContext(),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect((schedOpen!.appendSystemPrompt ?? []).join("\n")).toContain(
      "MISSING_TRIGGERED_BY_MEMBER",
    );
  });

  describe("git_gitea lease state machine & redeem contract", () => {
    it("strictly validates and normalizes repo slugs (1..16, owner/repo only)", () => {
      expect(normalizeAndValidateRepoSlug("CoDevAI-cc/Paseo-Team-Collab.git")).toBe(
        "codevai-cc/paseo-team-collab",
      );
      expect(normalizeAndValidateRepoSlug("org_1/repo.v2")).toBe("org_1/repo.v2");

      // Invalid slugs rejected
      expect(normalizeAndValidateRepoSlug("")).toBeNull();
      expect(normalizeAndValidateRepoSlug("owner/*")).toBeNull();
      expect(normalizeAndValidateRepoSlug("owner/repo?x=1")).toBeNull();
      expect(normalizeAndValidateRepoSlug("owner/../repo")).toBeNull();
      expect(normalizeAndValidateRepoSlug("owner/repo with space")).toBeNull();
      expect(normalizeAndValidateRepoSlug(" owner/repo")).toBeNull();
      expect(normalizeAndValidateRepoSlug("owner/repo\n")).toBeNull();
      expect(normalizeAndValidateRepoSlug("owner/repo\x00")).toBeNull();
      expect(normalizeAndValidateRepoSlug("a/b/c")).toBeNull();
      expect(normalizeAndValidateRepoSlug("/owner/repo")).toBeNull();
      expect(normalizeAndValidateRepoSlug("single-segment")).toBeNull();

      expect(normalizeAndValidateRepoSlugs([])).toBeNull();
      expect(normalizeAndValidateRepoSlugs(["org/a", "org/*"])).toBeNull();
      expect(
        normalizeAndValidateRepoSlugs(Array.from({ length: 17 }, (_, i) => `org/repo-${i}`)),
      ).toBeNull();
      expect(
        normalizeAndValidateRepoSlugs(Array.from({ length: 16 }, (_, i) => `Org/Repo-${i}.git`)),
      ).toHaveLength(16);
    });

    it("supports 202 approval polling -> one-time redeem_token -> single-use redeem with lease_advisory and zero PAT caching/disk writes", async () => {
      let currentMs = Date.parse("2026-12-24T00:00:00.000Z");
      const capturedPosts: Array<{ url: string; headers: Record<string, string>; body: unknown }> =
        [];
      let pollCount = 0;

      const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        const urlStr = String(url);
        const headers = Object.fromEntries(new Headers(init?.headers).entries());
        if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
          capturedPosts.push({
            url: urlStr,
            headers,
            body: JSON.parse(String(init.body)),
          });
          return jsonResponse(
            {
              status: "approval_pending",
              approval_id: "apr_git_1",
              lease_id: "lease_git_1",
              expires_at: "2026-12-24T00:30:00.000Z",
              provider: "builtin_web",
            },
            202,
          );
        }
        if (urlStr.includes("/ephemeral-keys/apr_git_1?wait=") && init?.method === "GET") {
          pollCount += 1;
          if (pollCount === 1) {
            return jsonResponse({ status: "approval_pending" });
          }
          return jsonResponse({
            status: "active",
            lease_id: "lease_git_1",
            approval_id: "apr_git_1",
            redeem_token: "rt_once_secret_xyz",
            expires_at: "2026-12-24T04:00:00.000Z",
            repo_scopes: ["Acme/Web.git", "acme/api"],
            expires_at_scope: "lease_advisory",
            forge_enforced_expiry: false,
          });
        }
        if (urlStr.endsWith("/ephemeral-keys/lease_git_1/redeem") && init?.method === "POST") {
          capturedPosts.push({
            url: urlStr,
            headers,
            body: JSON.parse(String(init.body)),
          });
          return jsonResponse({
            username: "alice-forge",
            token: "pat_ephemeral_never_cache_12345",
            expires_at: "2026-12-24T04:00:00.000Z",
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
          now: () => currentMs,
          pollRetryDelayMs: 1,
        }),
      );

      const beforeTmp = snapshotDir(tmpDir);
      const beforeHome = snapshotDir(fakeHomeDir);

      const pending = await broker.resolveGitLease({
        botId: "workspace:ws_1",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["Acme/Web.git", "acme/api"],
        purpose: "git push",
      });
      expect(pending).toEqual({
        status: "pending_approval",
        approvalId: "apr_git_1",
        leaseId: "lease_git_1",
        expiresAt: "2026-12-24T00:30:00.000Z",
        ttlSec: DEFAULT_GIT_LEASE_TTL_SEC,
        provider: "builtin_web",
        hubUrl: HUB_URL,
      });

      // Verify POST payload contract (default 4h TTL, stringified member_id, lease_kind)
      expect(capturedPosts[0]?.body).toEqual({
        lease_kind: "git_gitea",
        member_id: "101",
        bot_id: "workspace:ws_1",
        host_id: "host-m4",
        repo_slugs: ["acme/api", "acme/web"],
        ttl_sec: DEFAULT_GIT_LEASE_TTL_SEC,
        purpose: "git push",
      });

      // Wait for background poll to store active git lease
      await waitForCondition(
        () => broker.getActiveGitLease({ memberUserId: 101, botId: "workspace:ws_1" }) !== null,
      );

      const activeInfo = broker.getActiveGitLease({
        memberUserId: 101,
        botId: "workspace:ws_1",
        repoSlug: "acme/web",
      });
      expect(activeInfo).not.toBeNull();
      expect(activeInfo?.leaseId).toBe("lease_git_1");
      expect(activeInfo?.repoScopes).toEqual(["acme/api", "acme/web"]);
      expect(activeInfo?.expiresAtScope).toBe("lease_advisory");
      expect(activeInfo?.forgeEnforcedExpiry).toBe(false);
      // Never expose redeemToken
      expect("redeemToken" in (activeInfo as unknown as Record<string, unknown>)).toBe(false);
      expect(JSON.stringify(activeInfo)).not.toContain("rt_once_secret_xyz");

      // Redeem sends X-Lease-Redeem-Token + Bearer envCredential
      const redeemed = await broker.redeemGitCredential({
        leaseId: "lease_git_1",
        repoSlug: "Acme/Web.git",
        operation: "git_http",
      });
      expect(redeemed).toEqual({
        ok: true,
        leaseId: "lease_git_1",
        username: "alice-forge",
        token: "pat_ephemeral_never_cache_12345",
        expiresAt: "2026-12-24T04:00:00.000Z",
        expiresAtScope: "lease_advisory",
        forgeEnforcedExpiry: false,
      });

      const redeemPost = capturedPosts[1];
      expect(redeemPost?.headers.authorization).toBe(`Bearer ${ENV_CREDENTIAL}`);
      expect(redeemPost?.headers["x-lease-redeem-token"]).toBe("rt_once_secret_xyz");
      expect(redeemPost?.body).toEqual({ repo_slug: "acme/web", operation: "git_http" });

      // Never cache PAT or redeemToken in status summaries or hub lease summary
      expect(broker.getStatusSummary()).toEqual([]);
      const gitSummaryJson = JSON.stringify(broker.getGitStatusSummary());
      expect(gitSummaryJson).not.toContain("pat_ephemeral_never_cache_12345");
      expect(gitSummaryJson).not.toContain("rt_once_secret_xyz");
      expect(JSON.stringify(broker.getLatestGitLeaseStatus({ memberUserId: 101 }))).not.toContain(
        "pat_ephemeral_never_cache_12345",
      );

      // Zero disk writes
      expect(snapshotDir(tmpDir)).toEqual(beforeTmp);
      expect(snapshotDir(fakeHomeDir)).toEqual(beforeHome);

      // Advance past expiry -> local fail-closed without hitting Hub
      currentMs = Date.parse("2026-12-24T04:00:00.000Z");
      const callsBeforeExpiry = fetchMock.mock.calls.length;
      const afterExpiry = await broker.redeemGitCredential({
        leaseId: "lease_git_1",
        repoSlug: "acme/web",
        operation: "gitea_cli",
      });
      expect(afterExpiry).toMatchObject({
        ok: false,
        code: "LEASE_EXPIRED",
        leaseInvalidated: true,
      });
      expect(fetchMock.mock.calls.length).toBe(callsBeforeExpiry);
      expect(broker.getActiveGitLease({ leaseId: "lease_git_1" })).toBeNull();
    });

    it("clamps ttlSec to MAX_GIT_LEASE_TTL_SEC (8h) and flags REDEEM_TOKEN_CONSUMED when token_delivered=true without memory token", async () => {
      let postStep = 0;
      let capturedTtl = 0;
      const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
          postStep += 1;
          const body = JSON.parse(String(init.body)) as { ttl_sec: number };
          capturedTtl = body.ttl_sec;
          if (postStep === 1) {
            // Idempotent 200 where redeem_token was already delivered and memory has none
            return jsonResponse({
              status: "active",
              lease_id: "lease_consumed_1",
              approval_id: "apr_consumed_1",
              token_delivered: true,
              expires_at: "2026-12-24T08:00:00.000Z",
              repo_scopes: ["acme/web"],
            });
          }
          // Poll path returning token_delivered: true without redeem_token
          return jsonResponse(
            {
              status: "approval_pending",
              approval_id: "apr_consumed_2",
              lease_id: "lease_consumed_2",
              expires_at: "2026-12-24T01:00:00.000Z",
            },
            202,
          );
        }
        if (urlStr.includes("/ephemeral-keys/apr_consumed_2?wait=") && init?.method === "GET") {
          return jsonResponse({
            status: "active",
            lease_id: "lease_consumed_2",
            approval_id: "apr_consumed_2",
            token_delivered: true,
            expires_at: "2026-12-24T08:00:00.000Z",
            repo_scopes: ["acme/api"],
          });
        }
        return jsonResponse({ ok: true });
      });

      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: fetchMock,
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
          now: () => Date.parse("2026-12-24T00:00:00.000Z"),
        }),
      );

      const consumedPost = await broker.resolveGitLease({
        botId: "bot_dev",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        ttlSec: 99_999,
        purpose: "test ttl clamp",
      });
      expect(capturedTtl).toBe(MAX_GIT_LEASE_TTL_SEC);
      expect(consumedPost).toMatchObject({
        status: "error",
        code: "REDEEM_TOKEN_CONSUMED",
      });
      expect(broker.getActiveGitLease({ leaseId: "lease_consumed_1" })).toBeNull();

      const pending2 = await broker.resolveGitLease({
        botId: "bot_dev",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/api"],
        purpose: "poll consumed",
      });
      expect(pending2.status).toBe("pending_approval");
      await waitForCondition(
        () =>
          broker.getLatestGitLeaseStatus({ memberUserId: 101, repoSlug: "acme/api" })?.code ===
          "REDEEM_TOKEN_CONSUMED",
      );
      expect(broker.getActiveGitLease({ leaseId: "lease_consumed_2" })).toBeNull();
    });

    it("invalidates local git lease immediately on 401/403 fatal codes, preserves lease on REPO_SCOPE_DENIED, and cleans up on dispose", async () => {
      const fatalCases: Array<{ status: number; code: string }> = [
        { status: 401, code: "UNAUTHORIZED" },
        { status: 401, code: "REDEEM_TOKEN_REQUIRED" },
        { status: 401, code: "INVALID_REDEEM_TOKEN" },
        { status: 403, code: "LEASE_REVOKED" },
        { status: 403, code: "LEASE_EXPIRED" },
        { status: 403, code: "LEASE_NOT_ACTIVE" },
        { status: 403, code: "LEASE_ENV_MISMATCH" },
        { status: 403, code: "MEMBER_INACTIVE" },
        { status: 403, code: "ENV_MEMBERSHIP_REVOKED" },
        { status: 403, code: "ENV_OWNER_REQUIRED" },
        { status: 403, code: "GIT_CREDENTIAL_NOT_CONFIGURED" },
        { status: 403, code: "GIT_CREDENTIAL_FORBIDDEN" },
      ];

      for (const [idx, testCase] of fatalCases.entries()) {
        const leaseId = `lease_fatal_${idx}`;
        const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
          const urlStr = String(url);
          if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
            return jsonResponse({
              status: "active",
              lease_id: leaseId,
              redeem_token: `rt_fatal_${idx}`,
              expires_at: "2026-12-24T04:00:00.000Z",
              repo_scopes: ["acme/web", "acme/api"],
            });
          }
          if (urlStr.endsWith(`/ephemeral-keys/${leaseId}/redeem`)) {
            return jsonResponse(
              {
                code: testCase.code,
                error: `Denied with ${testCase.code} and leaked rt_fatal_${idx}`,
              },
              testCase.status,
            );
          }
          return jsonResponse({ ok: true });
        });

        const broker = trackBroker(
          new HubLeaseBroker({
            fetchImpl: fetchMock,
            loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
            now: () => Date.parse("2026-12-24T00:00:00.000Z"),
          }),
        );

        const resolved = await broker.resolveGitLease({
          botId: `workspace:ws_${idx}`,
          memberUserId: 101,
          hostId: "host-m4",
          repoSlugs: ["acme/web", "acme/api"],
          purpose: "test fatal redeem",
        });
        expect(resolved.status).toBe("active");

        const redeemed = await broker.redeemGitCredential({
          leaseId,
          repoSlug: "acme/web",
          operation: "git_http",
        });
        expect(redeemed.ok).toBe(false);
        if (!redeemed.ok) {
          expect(redeemed.code).toBe(testCase.code);
          expect(redeemed.leaseInvalidated).toBe(true);
          expect(redeemed.message).not.toContain(`rt_fatal_${idx}`);
        }
        // Removed immediately from gitActiveLeases
        expect(broker.getActiveGitLease({ leaseId })).toBeNull();
      }

      // REPO_SCOPE_DENIED must NOT destroy other allowed repo scopes, and dispose() revokes active leases
      const deletedLeaseIds: string[] = [];
      let redeemStep = 0;
      const fetchMock2 = vi.fn<typeof fetch>(async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
          return jsonResponse({
            status: "active",
            lease_id: "lease_scope_keep",
            redeem_token: "rt_scope_keep",
            expires_at: "2026-12-24T04:00:00.000Z",
            repo_scopes: ["acme/web", "acme/api"],
          });
        }
        if (urlStr.endsWith("/ephemeral-keys/lease_scope_keep/redeem") && init?.method === "POST") {
          redeemStep += 1;
          if (redeemStep === 1) {
            return jsonResponse(
              { code: "REPO_SCOPE_DENIED", error: "repo not allowed by server policy" },
              403,
            );
          }
          return jsonResponse({
            username: "alice-gitea",
            token: "pat_ok_for_api",
            expires_at: "2026-12-24T04:00:00.000Z",
          });
        }
        if (init?.method === "DELETE") {
          const match = /\/ephemeral-keys\/([^/?]+)$/.exec(urlStr);
          if (match?.[1]) {
            deletedLeaseIds.push(decodeURIComponent(match[1]));
          }
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ ok: true });
      });

      const broker2 = new HubLeaseBroker({
        fetchImpl: fetchMock2,
        loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        now: () => Date.parse("2026-12-24T00:00:00.000Z"),
      });

      await broker2.resolveGitLease({
        botId: "workspace:ws_keep",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web", "acme/api"],
        purpose: "scope test",
      });

      // Local REPO_SCOPE_DENIED does not destroy lease
      const localDenied = await broker2.redeemGitCredential({
        leaseId: "lease_scope_keep",
        repoSlug: "acme/forbidden",
        operation: "git_http",
      });
      expect(localDenied).toMatchObject({
        ok: false,
        code: "REPO_SCOPE_DENIED",
        leaseInvalidated: false,
      });
      expect(broker2.getActiveGitLease({ leaseId: "lease_scope_keep" })).not.toBeNull();

      // Server 403 REPO_SCOPE_DENIED also preserves lease for other repos
      const serverDenied = await broker2.redeemGitCredential({
        leaseId: "lease_scope_keep",
        repoSlug: "acme/web",
        operation: "git_http",
      });
      expect(serverDenied).toMatchObject({
        ok: false,
        code: "REPO_SCOPE_DENIED",
        leaseInvalidated: false,
      });
      expect(broker2.getActiveGitLease({ leaseId: "lease_scope_keep" })).not.toBeNull();

      const validOtherRepo = await broker2.redeemGitCredential({
        leaseId: "lease_scope_keep",
        repoSlug: "acme/api",
        operation: "gitea_cli",
      });
      expect(validOtherRepo).toMatchObject({
        ok: true,
        username: "alice-gitea",
        token: "pat_ok_for_api",
      });

      // dispose() cleans all git maps and best-effort DELETEs active git lease
      await broker2.dispose();
      expect(deletedLeaseIds).toContain("lease_scope_keep");
      expect(broker2.getActiveGitLease({ leaseId: "lease_scope_keep" })).toBeNull();
      expect(broker2.getGitStatusSummary()).toEqual([]);
    });

    it("keeps hub and git_gitea lease state machines isolated and supports explicit revokeGitLease", async () => {
      const deletedIds: string[] = [];
      const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          if (body.lease_kind === "git_gitea") {
            return jsonResponse({
              status: "active",
              lease_id: "lease_git_iso",
              redeem_token: "rt_git_iso",
              expires_at: "2026-12-24T04:00:00.000Z",
              repo_scopes: ["acme/web"],
            });
          }
          return jsonResponse({
            status: "issued",
            lease_id: "lease_hub_iso",
            ephemeral_token: "hub_tok_iso",
            expires_at: "2026-12-24T01:00:00.000Z",
            granted_scopes: ["knowledge:read"],
          });
        }
        if (init?.method === "DELETE") {
          const match = /\/ephemeral-keys\/([^/?]+)$/.exec(urlStr);
          if (match?.[1]) {
            deletedIds.push(decodeURIComponent(match[1]));
          }
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ ok: true });
      });

      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: fetchMock,
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
          now: () => Date.parse("2026-12-24T00:00:00.000Z"),
        }),
      );

      const hubLease = await broker.resolveLease({
        hubBinding: makeBinding(),
        botId: "bot_iso",
        memberId: "alice",
        hostId: "host-m4",
        scopes: ["knowledge:read"],
        purpose: "hub mcp",
      });
      expect(hubLease.status).toBe("active");

      const gitLease = await broker.resolveGitLease({
        hubBinding: makeBinding(),
        botId: "bot_iso",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "git push",
      });
      expect(gitLease.status).toBe("active");

      // Revoking git lease does not disturb hub lease
      await broker.revokeGitLease("lease_git_iso");
      expect(deletedIds).toEqual(["lease_git_iso"]);
      expect(broker.getActiveGitLease({ leaseId: "lease_git_iso" })).toBeNull();
      expect(broker.getLatestGitLeaseStatus({ leaseId: "lease_git_iso" })?.status).toBe("revoked");

      const hubAgain = await broker.resolveLease({
        hubBinding: makeBinding(),
        botId: "bot_iso",
        memberId: "alice",
        hostId: "host-m4",
        scopes: ["knowledge:read"],
        purpose: "hub mcp",
      });
      expect(hubAgain).toMatchObject({ status: "active", token: "hub_tok_iso" });
    });

    it("revokeBotLeases simultaneously revokes active and polling git_gitea leases without affecting other bots (H1)", async () => {
      const deletedIds: string[] = [];
      let pollAborted = false;
      let pollStartedResolve: (() => void) | null = null;
      const pollStarted = new Promise<void>((resolve) => {
        pollStartedResolve = resolve;
      });

      const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          const botId = String(body.bot_id ?? "");
          const slugs = body.repo_slugs as string[];
          if (botId === "bot_git_revoke" && slugs[0] === "acme/active") {
            return jsonResponse({
              status: "active",
              lease_id: "lease_git_act_1",
              redeem_token: "rt_git_act_1",
              expires_at: "2026-12-24T04:00:00.000Z",
              repo_scopes: ["acme/active"],
            });
          }
          if (botId === "bot_git_revoke" && slugs[0] === "acme/pending") {
            return jsonResponse(
              {
                status: "approval_pending",
                approval_id: "apr_git_poll_1",
                lease_id: "lease_git_pend_1",
                expires_at: "2026-12-24T01:00:00.000Z",
                provider: "builtin_web",
              },
              202,
            );
          }
          return jsonResponse({
            status: "active",
            lease_id: "lease_git_other",
            redeem_token: "rt_git_other",
            expires_at: "2026-12-24T04:00:00.000Z",
            repo_scopes: ["acme/other"],
          });
        }
        if (init?.method === "GET" && urlStr.includes("apr_git_poll_1")) {
          pollStartedResolve?.();
          return new Promise<Response>((_resolve, reject) => {
            const onAbort = () => {
              pollAborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            };
            if (init.signal?.aborted) {
              onAbort();
              return;
            }
            init.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        if (init?.method === "DELETE") {
          const match = /\/ephemeral-keys\/([^/?]+)$/.exec(urlStr);
          if (match?.[1]) {
            deletedIds.push(decodeURIComponent(match[1]));
          }
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ ok: true });
      });

      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: fetchMock,
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
          now: () => Date.parse("2026-12-24T00:00:00.000Z"),
        }),
      );

      expect(
        (
          await broker.resolveGitLease({
            botId: "bot_git_revoke",
            memberUserId: 101,
            hostId: "host-m4",
            repoSlugs: ["acme/active"],
            purpose: "git push",
          })
        ).status,
      ).toBe("active");

      expect(
        (
          await broker.resolveGitLease({
            botId: "bot_git_revoke",
            memberUserId: 101,
            hostId: "host-m4",
            repoSlugs: ["acme/pending"],
            purpose: "git push",
          })
        ).status,
      ).toBe("pending_approval");

      expect(
        (
          await broker.resolveGitLease({
            botId: "bot_other",
            memberUserId: 202,
            hostId: "host-m4",
            repoSlugs: ["acme/other"],
            purpose: "git push",
          })
        ).status,
      ).toBe("active");

      await pollStarted;

      await broker.revokeBotLeases("bot_git_revoke");

      expect(pollAborted).toBe(true);
      expect(deletedIds.sort()).toEqual(["lease_git_act_1", "lease_git_pend_1"]);
      expect(broker.getActiveGitLease({ botId: "bot_git_revoke" })).toBeNull();
      expect(broker.getLatestGitLeaseStatus({ botId: "bot_git_revoke" })).toBeNull();
      expect(broker.getActiveGitLease({ botId: "bot_other" })?.leaseId).toBe("lease_git_other");
    });

    it("ignores stale non-2xx git lease responses after concurrent revocation (L2)", async () => {
      let releasePost!: (resp: Response) => void;
      const fetchMock = vi.fn<typeof fetch>(async () => {
        return new Promise<Response>((resolve) => {
          releasePost = resolve;
        });
      });

      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: fetchMock,
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
          now: () => Date.parse("2026-12-24T00:00:00.000Z"),
        }),
      );

      const inFlightPromise = broker.resolveGitLease({
        botId: "bot_stale_403",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "git push",
      });

      await Promise.resolve();
      await broker.revokeBotLeases("bot_stale_403");

      releasePost(jsonResponse({ code: "FORBIDDEN", error: "denied" }, 403));
      const res = await inFlightPromise;
      expect(res).toMatchObject({ status: "revoked", code: "LEASE_REVOKED" });
      expect(broker.getLatestGitLeaseStatus({ botId: "bot_stale_403" })).toBeNull();
    });

    it("masks ekl_/eka_ IDs in audit logs for grant/redeem/revoke/expire without leaking secrets and exposes ttlSec", async () => {
      expect(maskLeaseIdForLog("ekl_1234567890abcdef")).toBe("ekl_1234...cdef");
      expect(maskLeaseIdForLog("eka_abcdef1234567890")).toBe("eka_abcd...7890");
      expect(maskLeaseIdForLog("ekl_short")).toBe("ekl_***");

      const events: LeaseAuditLogEvent[] = [];
      let nowMs = Date.parse("2026-12-25T00:00:00.000Z");
      const secretRedeemToken = "rt_secret_never_log_xyz";
      const secretPat = "pat_secret_never_log_abc";

      const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
          return jsonResponse({
            status: "active",
            lease_id: "ekl_1234567890abcdef",
            approval_id: "eka_abcdef1234567890",
            redeem_token: secretRedeemToken,
            expires_at: new Date(nowMs + 7_200_000).toISOString(),
            repo_scopes: ["acme/app"],
          });
        }
        if (urlStr.endsWith("/redeem") && init?.method === "POST") {
          return jsonResponse({
            username: "alice",
            token: secretPat,
            expires_at: new Date(nowMs + 7_200_000).toISOString(),
          });
        }
        if (init?.method === "DELETE") {
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ code: "NOT_FOUND" }, 404);
      });

      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: fetchMock,
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
          now: () => nowMs,
          onAuditLog: (entry) => events.push(entry),
        }),
      );

      const active = await broker.resolveGitLease({
        botId: "bot_audit_test",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/app"],
        ttlSec: 7_200,
        purpose: "test",
      });
      expect(active.status).toBe("active");
      if (active.status === "active") {
        expect(active.ttlSec).toBe(7_200);
      }

      const redeemed = await broker.redeemGitCredential({
        leaseId: "ekl_1234567890abcdef",
        repoSlug: "acme/app",
        operation: "git_http",
      });
      expect(redeemed.ok).toBe(true);

      await broker.revokeGitLease("ekl_1234567890abcdef");

      // Re-grant and expire locally
      await broker.resolveGitLease({
        botId: "bot_audit_test",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/app"],
        ttlSec: 7_200,
        purpose: "test",
      });
      nowMs += 7_201_000;
      expect(broker.getActiveGitLease({ botId: "bot_audit_test", memberUserId: 101 })).toBeNull();

      const eventNames = events.map((e) => e.event);
      expect(eventNames).toContain("grant");
      expect(eventNames).toContain("redeem");
      expect(eventNames).toContain("revoke");
      expect(eventNames).toContain("expire");

      // M2 & L1: revoke audit runs after HTTP DELETE and records ok + git_gitea leaseKind
      const revokeEvent = events.find((e) => e.event === "revoke");
      expect(revokeEvent).toMatchObject({
        event: "revoke",
        leaseKind: "git_gitea",
        ok: true,
      });

      const formatted = events.map(formatLeaseAuditLogLine).join("\n");
      expect(formatted).toContain("ekl_1234...cdef");
      expect(formatted).toContain("eka_abcd...7890");
      expect(formatted).not.toContain("ekl_1234567890abcdef");
      expect(formatted).not.toContain(secretRedeemToken);
      expect(formatted).not.toContain(secretPat);
    });

    it("records ok:false revoke audit on HTTP failure and emits expire audit for already-expired issued leases (M2, L2)", async () => {
      const events: LeaseAuditLogEvent[] = [];
      const nowMs = Date.parse("2026-12-25T00:00:00.000Z");

      const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { purpose?: string };
          if (body.purpose === "already_expired") {
            return jsonResponse({
              status: "active",
              lease_id: "ekl_expired_issued_99",
              approval_id: "eka_expired_issued_99",
              redeem_token: "rt_exp",
              expires_at: new Date(nowMs - 5_000).toISOString(),
              repo_scopes: ["acme/app"],
            });
          }
          return jsonResponse({
            status: "active",
            lease_id: "ekl_revoke_fail_12345",
            approval_id: "eka_revoke_fail_12345",
            redeem_token: "rt_rev",
            expires_at: new Date(nowMs + 3_600_000).toISOString(),
            repo_scopes: ["acme/app"],
          });
        }
        if (init?.method === "DELETE") {
          return jsonResponse({ code: "UPSTREAM_ERROR" }, 503);
        }
        return jsonResponse({ code: "NOT_FOUND" }, 404);
      });

      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: fetchMock,
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
          now: () => nowMs,
          onAuditLog: (entry) => events.push(entry),
        }),
      );

      const expired = await broker.resolveGitLease({
        botId: "bot_l2_exp",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/app"],
        purpose: "already_expired",
      });
      expect(expired.status).toBe("expired");
      expect(
        events.some(
          (e) =>
            e.event === "expire" &&
            e.leaseKind === "git_gitea" &&
            e.leaseId === "ekl_expired_issued_99" &&
            e.source === "issue_direct",
        ),
      ).toBe(true);

      await broker.resolveGitLease({
        botId: "bot_m2_rev",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/app"],
        purpose: "revoke_fail",
      });
      await broker.revokeGitLease("ekl_revoke_fail_12345");
      expect(
        events.some(
          (e) =>
            e.event === "revoke" &&
            e.leaseKind === "git_gitea" &&
            e.leaseId === "ekl_revoke_fail_12345" &&
            e.ok === false &&
            e.code === "HTTP_503",
        ),
      ).toBe(true);
    });

    it("reuses active git_gitea lease across sessions for same member, isolates other members, checks repoScopes coverage, and refreshes near expiry", async () => {
      let nowMs = Date.parse("2026-12-25T10:00:00.000Z");
      const events: LeaseAuditLogEvent[] = [];
      let postSeq = 0;
      const postBodies: Array<Record<string, unknown>> = [];

      const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
          postSeq += 1;
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          postBodies.push(body);
          const slugs = body.repo_slugs as string[];
          return jsonResponse({
            status: "active",
            lease_id: `ekl_reuse_${postSeq}`,
            approval_id: `eka_reuse_${postSeq}`,
            redeem_token: `rt_reuse_${postSeq}`,
            expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
            repo_scopes: slugs,
          });
        }
        return jsonResponse({ ok: true });
      });

      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: fetchMock,
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
          now: () => nowMs,
          onAuditLog: (entry) => events.push({ ...entry }),
        }),
      );

      // 1. Session 1 acquires lease covering [acme/web, acme/api] for member 101
      const first = await broker.resolveGitLease({
        botId: "workspace:ws-1",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web", "acme/api"],
        purpose: "agent.open.before",
      });
      expect(first.status).toBe("active");
      expect(postBodies).toHaveLength(1);

      // 2. Different botId (workspace:ws-2 and bot-a) for SAME member 101 & subset repoSlug reuses without POST
      const reusedWs2 = await broker.resolveGitLease({
        botId: "workspace:ws-2",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "agent.open.before",
      });
      expect(reusedWs2).toMatchObject({ status: "active", leaseId: "ekl_reuse_1" });

      const reusedBotA = await broker.resolveGitLease({
        botId: "bot-a",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/api"],
        purpose: "agent.open.before",
      });
      expect(reusedBotA).toMatchObject({ status: "active", leaseId: "ekl_reuse_1" });
      expect(postBodies).toHaveLength(1);
      expect(
        events.filter(
          (e) =>
            e.event === "reuse" &&
            e.leaseKind === "git_gitea" &&
            e.leaseId === "ekl_reuse_1" &&
            e.source === "cross_session_active",
        ),
      ).toHaveLength(2);

      // 3. Different member (202) on same repoSlug MUST NOT reuse member 101's lease
      const bobLease = await broker.resolveGitLease({
        botId: "workspace:ws-bob",
        memberUserId: 202,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "agent.open.before",
      });
      expect(bobLease).toMatchObject({
        status: "active",
        leaseId: "ekl_reuse_2",
        memberUserId: 202,
      });
      expect(postBodies).toHaveLength(2);

      // 4. Superset repoSlugs for member 101 does NOT reuse subset lease and issues a new request
      const supersetLease = await broker.resolveGitLease({
        botId: "workspace:ws-3",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web", "acme/api", "acme/infra"],
        purpose: "agent.open.before",
      });
      expect(supersetLease).toMatchObject({ status: "active", leaseId: "ekl_reuse_3" });
      expect(postBodies).toHaveLength(3);

      // 5. Near-expiry (remainingMs <= 60s refreshThresholdMs) does NOT reuse and triggers renewal POST
      nowMs = Date.parse("2026-12-25T13:59:30.000Z"); // 30s remaining <= 60s MAX_REFRESH_BUFFER_MS
      const renewed = await broker.resolveGitLease({
        botId: "workspace:ws-4",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "agent.open.before",
      });
      expect(renewed).toMatchObject({ status: "active", leaseId: "ekl_reuse_4" });
      expect(postBodies).toHaveLength(4);
    });

    it("deduplicates concurrent in-flight resolveGitLease calls across sessions (single-flight) and cleans up on error", async () => {
      const nowMs = Date.parse("2026-12-25T10:00:00.000Z");
      let postCount = 0;
      let releaseFirstPost!: (resp: Response) => void;
      let shouldFailNext = false;

      const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
          postCount += 1;
          if (shouldFailNext) {
            throw new Error("simulated network drop");
          }
          if (postCount === 1) {
            return new Promise<Response>((resolve) => {
              releaseFirstPost = resolve;
            });
          }
          return jsonResponse(
            {
              status: "approval_pending",
              approval_id: `eka_sf_${postCount}`,
              expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
              approval_expires_at: new Date(nowMs + 300_000).toISOString(),
              provider: "builtin_web",
            },
            202,
          );
        }
        return jsonResponse({ status: "approval_pending" });
      });

      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: fetchMock,
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
          now: () => nowMs,
          maxPollAttempts: 1,
          pollRetryDelayMs: 5,
          offlineBackoffMs: 0,
        }),
      );

      // 3 distinct sessions for same (memberUserId=101, repo=acme/web) fire concurrently -> only 1 POST
      const p1 = broker.resolveGitLease({
        botId: "workspace:ws-sf-1",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "agent.open.before",
      });
      const p2 = broker.resolveGitLease({
        botId: "workspace:ws-sf-2",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "agent.open.before",
      });
      const p3 = broker.resolveGitLease({
        botId: "bot-sf-3",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "agent.open.before",
      });

      expect(postCount).toBe(1);
      releaseFirstPost(
        jsonResponse(
          {
            status: "approval_pending",
            approval_id: "eka_single_flight_1",
            lease_id: "ekl_single_flight_1",
            expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
            approval_expires_at: new Date(nowMs + 300_000).toISOString(),
            provider: "builtin_web",
          },
          202,
        ),
      );

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect(r1).toMatchObject({
        status: "pending_approval",
        approvalId: "eka_single_flight_1",
        approvalExpiresAt: new Date(nowMs + 300_000).toISOString(),
      });
      expect(r2).toEqual(r1);
      expect(r3).toEqual(r1);
      expect(postCount).toBe(1);

      // Clean up error case: failed in-flight does not wedge subsequent calls for another repo
      shouldFailNext = true;
      const errRes = await broker.resolveGitLease({
        botId: "workspace:ws-err-1",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/err"],
        purpose: "agent.open.before",
      });
      expect(errRes.status).toBe("offline");
      shouldFailNext = false;
      const retryRes = await broker.resolveGitLease({
        botId: "workspace:ws-err-2",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/err"],
        purpose: "agent.open.before",
      });
      expect(retryRes).toMatchObject({ status: "pending_approval", approvalId: "eka_sf_3" });
    });

    it("reuses unexpired pending across sessions, prefers approval_expires_at over expires_at, rejects already-expired 202, and auto-reopens expired pending or active leases", async () => {
      let nowMs = Date.parse("2026-12-25T10:00:00.000Z");
      let postSeq = 0;

      const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
          postSeq += 1;
          if (postSeq === 1) {
            // Pending with approval_expires_at (5m) much shorter than expires_at (4h)
            return jsonResponse(
              {
                status: "approval_pending",
                approval_id: "eka_pend_1",
                lease_id: "ekl_pend_1",
                expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
                approval_expires_at: new Date(nowMs + 300_000).toISOString(),
                provider: "builtin_web",
              },
              202,
            );
          }
          if (postSeq === 2) {
            // Hub returns an already-expired 202 -> must NOT be stored as stuck pending
            return jsonResponse(
              {
                status: "approval_pending",
                approval_id: "eka_already_expired",
                expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
                approval_expires_at: new Date(nowMs - 1_000).toISOString(),
                provider: "builtin_web",
              },
              202,
            );
          }
          if (postSeq === 3) {
            // Reopened fresh pending approval
            return jsonResponse(
              {
                status: "approval_pending",
                approval_id: "eka_reopened_3",
                lease_id: "ekl_reopened_3",
                expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
                approval_expires_at: new Date(nowMs + 300_000).toISOString(),
                provider: "builtin_web",
              },
              202,
            );
          }
          if (postSeq === 4) {
            // Active lease that will later fail redeem with 403 LEASE_EXPIRED
            return jsonResponse({
              status: "active",
              lease_id: "ekl_active_4",
              approval_id: "eka_active_4",
              redeem_token: "rt_active_4",
              expires_at: new Date(nowMs + 3_600_000).toISOString(),
              repo_scopes: ["acme/reopen-active"],
            });
          }
          if (postSeq === 6) {
            // Active lease that will expire locally by clock advance
            return jsonResponse({
              status: "active",
              lease_id: "ekl_active_6",
              approval_id: "eka_active_6",
              redeem_token: "rt_active_6",
              expires_at: new Date(nowMs + 600_000).toISOString(),
              repo_scopes: ["acme/reopen-local"],
            });
          }
          return jsonResponse(
            {
              status: "approval_pending",
              approval_id: `eka_after_active_${postSeq}`,
              expires_at: new Date(nowMs + 300_000).toISOString(),
              provider: "builtin_web",
            },
            202,
          );
        }
        if (urlStr.endsWith("/ekl_active_4/redeem") && init?.method === "POST") {
          return jsonResponse({ code: "LEASE_EXPIRED", error: "expired on hub" }, 403);
        }
        if (init?.method === "DELETE") {
          return jsonResponse({ ok: true });
        }
        // Keep background polls pending until aborted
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

      // 1. Session A gets pending approval with approval_expires_at = now + 5m
      const pendA = await broker.resolveGitLease({
        botId: "workspace:ws-pend-a",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "agent.open.before",
      });
      expect(pendA).toMatchObject({
        status: "pending_approval",
        approvalId: "eka_pend_1",
        expiresAt: new Date(nowMs + 300_000).toISOString(),
        approvalExpiresAt: new Date(nowMs + 300_000).toISOString(),
      });

      // 2. Session B reuses same unexpired pending approval (no new POST)
      nowMs += 60_000;
      const pendB = await broker.resolveGitLease({
        botId: "workspace:ws-pend-b",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "agent.open.before",
      });
      expect(pendB).toMatchObject({
        status: "pending_approval",
        approvalId: "eka_pend_1",
      });
      expect(postSeq).toBe(1);

      // 3. Advance past approval_expires_at (5m) even though raw expires_at was 4h -> auto-evicts & POSTs!
      nowMs += 250_000; // total +310s > 300s
      // 3a. postSeq=2 returns an already-expired 202 -> returns expired and does NOT cache stuck pending
      const badPending = await broker.resolveGitLease({
        botId: "workspace:ws-pend-b",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "agent.open.before",
      });
      expect(badPending).toMatchObject({ status: "expired", code: "APPROVAL_EXPIRED" });
      expect(postSeq).toBe(2);

      // 3b. Next resolveGitLease immediately opens fresh eka_reopened_3 (not stuck on eka_pend_1 or eka_already_expired)
      const reopened = await broker.resolveGitLease({
        botId: "workspace:ws-pend-a",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "agent.open.before",
      });
      expect(reopened).toMatchObject({
        status: "pending_approval",
        approvalId: "eka_reopened_3",
      });
      expect(postSeq).toBe(3);

      // 4. Active lease invalidated by redeem 403 LEASE_EXPIRED -> next resolveGitLease reopens fresh approval
      const act4 = await broker.resolveGitLease({
        botId: "workspace:ws-act-1",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/reopen-active"],
        purpose: "agent.open.before",
      });
      expect(act4).toMatchObject({ status: "active", leaseId: "ekl_active_4" });

      const redeemExp = await broker.redeemGitCredential({
        leaseId: "ekl_active_4",
        repoSlug: "acme/reopen-active",
        operation: "git_http",
      });
      expect(redeemExp).toMatchObject({ ok: false, code: "LEASE_EXPIRED", leaseInvalidated: true });

      const reopenedAfterRedeem = await broker.resolveGitLease({
        botId: "workspace:ws-act-2",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/reopen-active"],
        purpose: "agent.open.before",
      });
      expect(reopenedAfterRedeem).toMatchObject({
        status: "pending_approval",
        approvalId: "eka_after_active_5",
      });

      // 5. Active lease expires locally by clock advance -> next resolveGitLease (from another session) auto-reopens
      const act6 = await broker.resolveGitLease({
        botId: "workspace:ws-local-1",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/reopen-local"],
        purpose: "agent.open.before",
      });
      expect(act6).toMatchObject({ status: "active", leaseId: "ekl_active_6" });
      nowMs += 601_000;
      const reopenedAfterLocalExpiry = await broker.resolveGitLease({
        botId: "workspace:ws-local-2",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/reopen-local"],
        purpose: "agent.open.before",
      });
      expect(reopenedAfterLocalExpiry).toMatchObject({
        status: "pending_approval",
        approvalId: "eka_after_active_7",
      });
    });

    it("invalidates shared git_gitea lease across all sessions immediately on revokeGitLease or 403 LEASE_REVOKED", async () => {
      const nowMs = Date.parse("2026-12-25T10:00:00.000Z");
      let issueSeq = 0;

      const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
          issueSeq += 1;
          return jsonResponse({
            status: "active",
            lease_id: `ekl_shared_rev_${issueSeq}`,
            approval_id: `eka_shared_rev_${issueSeq}`,
            redeem_token: `rt_shared_rev_${issueSeq}`,
            expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
            repo_scopes: ["acme/shared"],
          });
        }
        if (urlStr.endsWith("/ekl_shared_rev_2/redeem") && init?.method === "POST") {
          return jsonResponse({ code: "LEASE_REVOKED", error: "revoked on hub" }, 403);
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

      // 1. Explicit revokeGitLease invalidates for both creator ws-1 and reuser ws-2
      const a1 = await broker.resolveGitLease({
        botId: "workspace:ws-1",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/shared"],
        purpose: "agent.open.before",
      });
      const b1 = await broker.resolveGitLease({
        botId: "workspace:ws-2",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/shared"],
        purpose: "agent.open.before",
      });
      expect(a1).toMatchObject({ status: "active", leaseId: "ekl_shared_rev_1" });
      expect(b1).toMatchObject({ status: "active", leaseId: "ekl_shared_rev_1" });

      await broker.revokeGitLease("ekl_shared_rev_1");
      expect(broker.getActiveGitLease({ memberUserId: 101, repoSlug: "acme/shared" })).toBeNull();
      expect(
        await broker.redeemGitCredential({
          leaseId: "ekl_shared_rev_1",
          repoSlug: "acme/shared",
          operation: "git_http",
        }),
      ).toMatchObject({ ok: false, code: "LEASE_MISSING" });

      // 2. Hub 403 LEASE_REVOKED during redeem invalidates shared lease immediately for all sessions
      const a2 = await broker.resolveGitLease({
        botId: "workspace:ws-1",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/shared"],
        purpose: "agent.open.before",
      });
      const b2 = await broker.resolveGitLease({
        botId: "workspace:ws-2",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/shared"],
        purpose: "agent.open.before",
      });
      expect(a2).toMatchObject({ status: "active", leaseId: "ekl_shared_rev_2" });
      expect(b2).toMatchObject({ status: "active", leaseId: "ekl_shared_rev_2" });

      const revRedeem = await broker.redeemGitCredential({
        leaseId: "ekl_shared_rev_2",
        repoSlug: "acme/shared",
        operation: "git_http",
      });
      expect(revRedeem).toMatchObject({ ok: false, code: "LEASE_REVOKED", leaseInvalidated: true });
      expect(broker.getActiveGitLease({ memberUserId: 101, repoSlug: "acme/shared" })).toBeNull();
    });

    it("orders cross-session statuses by (updatedAt, seq) so later revoke beats earlier expire and newly approved lease expiry beats stale revoke", async () => {
      let nowMs = Date.parse("2026-12-25T10:00:00.000Z");
      let postSeq = 0;

      const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
          postSeq += 1;
          if (postSeq === 1) {
            // Bot B receives an already-expired status at T1
            return jsonResponse({
              status: "active",
              lease_id: "ekl_bot_b_exp_t1",
              approval_id: "eka_bot_b_exp_t1",
              redeem_token: "rt_bot_b_exp_t1",
              expires_at: new Date(nowMs - 1_000).toISOString(),
              repo_scopes: ["acme/web"],
            });
          }
          if (postSeq === 2) {
            // Bot A acquires an active lease and is revoked at T2 (> T1)
            return jsonResponse({
              status: "active",
              lease_id: "ekl_bot_a_rev_t2",
              approval_id: "eka_bot_a_rev_t2",
              redeem_token: "rt_bot_a_rev_t2",
              expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
              repo_scopes: ["acme/web"],
            });
          }
          if (postSeq === 3) {
            // Bot C re-approves a brand-new active lease at T3 (> T2) with 10m TTL
            return jsonResponse({
              status: "active",
              lease_id: "ekl_bot_c_act_t3",
              approval_id: "eka_bot_c_act_t3",
              redeem_token: "rt_bot_c_act_t3",
              expires_at: new Date(nowMs + 600_000).toISOString(),
              repo_scopes: ["acme/web"],
            });
          }
          return jsonResponse(
            {
              status: "approval_pending",
              approval_id: "eka_bot_d_pend_t5",
              lease_id: "ekl_bot_d_pend_t5",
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

      // 1. Chronological order: B expired@T1 (earlier), then A revoked@T2 (later) -> returns revoked
      const bRes = await broker.resolveGitLease({
        botId: "workspace:ws-bot-b",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "agent.open.before",
      });
      expect(bRes.status).toBe("expired");

      nowMs += 10_000; // T2
      const aRes = await broker.resolveGitLease({
        botId: "workspace:ws-bot-a",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "agent.open.before",
      });
      expect(aRes.status).toBe("active");
      await broker.revokeGitLease("ekl_bot_a_rev_t2");

      expect(
        broker.getLatestGitLeaseStatus({ memberUserId: 101, repoSlug: "acme/web" }),
      ).toMatchObject({
        status: "revoked",
        code: "LEASE_REVOKED",
        leaseId: "ekl_bot_a_rev_t2",
      });

      // 2. Regression counterexample: revoked@T2 -> re-approved active@T3 -> expires at T4
      // MUST return expired (NOT regress back to stale revoked@T2)!
      nowMs += 10_000; // T3
      const cRes = await broker.resolveGitLease({
        botId: "workspace:ws-bot-c",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "agent.open.before",
      });
      expect(cRes).toMatchObject({ status: "active", leaseId: "ekl_bot_c_act_t3" });

      nowMs += 605_000; // T4: Bot C's newly approved lease expires lazily
      expect(
        broker.getLatestGitLeaseStatus({ memberUserId: 101, repoSlug: "acme/web" }),
      ).toMatchObject({
        status: "expired",
        code: "LEASE_EXPIRED",
        leaseId: "ekl_bot_c_act_t3",
      });

      // 3. Same counterexample for pending_approval@T5 -> expires at T6 -> APPROVAL_EXPIRED (not stale revoked)
      const dRes = await broker.resolveGitLease({
        botId: "workspace:ws-bot-d",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "agent.open.before",
      });
      expect(dRes).toMatchObject({ status: "pending_approval", approvalId: "eka_bot_d_pend_t5" });

      nowMs += 305_000; // T6: pending window expires
      expect(
        broker.getLatestGitLeaseStatus({ memberUserId: 101, repoSlug: "acme/web" }),
      ).toMatchObject({
        status: "expired",
        code: "APPROVAL_EXPIRED",
        approvalId: "eka_bot_d_pend_t5",
      });
    });

    it("resolves multi-repo leases independently for the same member without cross-repo shadowing", async () => {
      let nowMs = Date.parse("2026-12-26T05:00:00.000Z");

      const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          const slugs = body.repo_slugs as string[];
          if (slugs[0] === "aimeeting/core-vue") {
            return jsonResponse({
              status: "active",
              lease_id: "ekl_repo_a_narrow",
              approval_id: "eka_repo_a_narrow",
              redeem_token: "rt_repo_a_narrow",
              expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
              repo_scopes: ["aimeeting/core-vue"],
            });
          }
          if (slugs[0] === "codevai/codevai-hub") {
            if (body.bot_id === "workspace:ws-hub-active") {
              return jsonResponse({
                status: "active",
                lease_id: "ekl_repo_b_active",
                approval_id: "eka_repo_b_active",
                redeem_token: "rt_repo_b_active",
                expires_at: new Date(nowMs + 2 * 3_600_000).toISOString(),
                repo_scopes: ["codevai/codevai-hub"],
              });
            }
            if (body.bot_id === "workspace:ws-hub-err") {
              return jsonResponse({ code: "INTERNAL_ERROR", error: "transient" }, 500);
            }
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
        }
        if (urlStr.endsWith("/ekl_repo_b_active/redeem") && init?.method === "POST") {
          return jsonResponse({
            username: "alice-gitea",
            token: "pat_repo_b_ok",
            expires_at: new Date(nowMs + 2 * 3_600_000).toISOString(),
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

      // 1. Member acquires narrow active lease for repo A (aimeeting/core-vue)
      const resA = await broker.resolveGitLease({
        botId: "workspace:ws-core-vue",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["aimeeting/core-vue"],
        purpose: "agent.open.before",
      });
      expect(resA).toMatchObject({ status: "active", leaseId: "ekl_repo_a_narrow" });

      // 2. Member starts pending approval for repo B (codevai/codevai-hub)
      const pendB = await broker.resolveGitLease({
        botId: "workspace:ws-hub-pend",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["codevai/codevai-hub"],
        purpose: "agent.open.before",
      });
      expect(pendB).toMatchObject({ status: "pending_approval", approvalId: "eka_110e7691" });

      expect(
        broker.getActiveGitLease({ memberUserId: 101, repoSlug: "codevai/codevai-hub" }),
      ).toBeNull();
      expect(
        broker.getPendingGitApproval({ memberUserId: 101, repoSlug: "codevai/codevai-hub" }),
      ).toMatchObject({
        status: "pending_approval",
        approvalId: "eka_110e7691",
        repoSlugs: ["codevai/codevai-hub"],
      });
      expect(
        broker.getLatestGitLeaseStatus({ memberUserId: 101, repoSlug: "codevai/codevai-hub" }),
      ).toMatchObject({
        status: "pending_approval",
        approvalId: "eka_110e7691",
      });

      // 3. Expired pending is evicted on getPendingGitApproval and transitions to APPROVAL_EXPIRED
      nowMs += 305_000;
      expect(
        broker.getPendingGitApproval({ memberUserId: 101, repoSlug: "codevai/codevai-hub" }),
      ).toBeNull();
      expect(
        broker.getLatestGitLeaseStatus({ memberUserId: 101, repoSlug: "codevai/codevai-hub" }),
      ).toMatchObject({
        status: "expired",
        code: "APPROVAL_EXPIRED",
        approvalId: "eka_110e7691",
      });

      // 4. Repo A active + Repo B active -> lookup and redeem for repo B succeed cleanly
      const activeB = await broker.resolveGitLease({
        botId: "workspace:ws-hub-active",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["codevai/codevai-hub"],
        purpose: "agent.open.before",
      });
      expect(activeB).toMatchObject({ status: "active", leaseId: "ekl_repo_b_active" });
      expect(
        broker.getActiveGitLease({ memberUserId: 101, repoSlug: "codevai/codevai-hub" }),
      ).toMatchObject({
        leaseId: "ekl_repo_b_active",
        approvalId: "eka_repo_b_active",
        repoScopes: ["codevai/codevai-hub"],
      });
      expect(
        await broker.redeemGitCredential({
          leaseId: "ekl_repo_b_active",
          repoSlug: "codevai/codevai-hub",
          operation: "git_http",
        }),
      ).toMatchObject({ ok: true, token: "pat_repo_b_ok" });
    });

    it("locks partial-grant scope alignment and offline-vs-pending / revoked-vs-pending status fallback invariants", async () => {
      let nowMs = Date.parse("2026-12-26T06:00:00.000Z");

      const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          const botId = String(body.bot_id ?? "");
          if (botId === "workspace:ws-partial") {
            // Partial grant: requested ["a/one", "b/two"], Hub grants only ["a/one"]
            return jsonResponse({
              status: "active",
              lease_id: "ekl_partial_a_only",
              approval_id: "eka_partial_a_only",
              redeem_token: "rt_partial_a_only",
              expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
              repo_scopes: ["a/one"],
            });
          }
          if (botId === "workspace:ws-pend-live") {
            return jsonResponse(
              {
                status: "approval_pending",
                approval_id: "eka_live_pend_1",
                lease_id: "ekl_live_pend_1",
                expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
                approval_expires_at: new Date(nowMs + 300_000).toISOString(),
                provider: "builtin_web",
              },
              202,
            );
          }
          if (botId === "workspace:ws-pend-offline") {
            throw new Error("ECONNREFUSED");
          }
          if (botId === "workspace:ws-rev-pend") {
            return jsonResponse(
              {
                status: "approval_pending",
                approval_id: "eka_rev_pend_old",
                lease_id: "ekl_rev_pend_old",
                expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
                approval_expires_at: new Date(nowMs + 300_000).toISOString(),
                provider: "builtin_web",
              },
              202,
            );
          }
          if (botId === "workspace:ws-rev-active") {
            return jsonResponse({
              status: "active",
              lease_id: "ekl_rev_active_newer",
              approval_id: "eka_rev_active_newer",
              redeem_token: "rt_rev_active_newer",
              expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
              repo_scopes: ["acme/rev-check", "acme/extra"],
            });
          }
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
          offlineBackoffMs: 0,
        }),
      );

      // 1. Partial grant: Hub grants only ["a/one"] for request ["a/one", "b/two"]
      const partialRes = await broker.resolveGitLease({
        botId: "workspace:ws-partial",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["a/one", "b/two"],
        purpose: "agent.open.before",
      });
      expect(partialRes).toMatchObject({
        status: "active",
        leaseId: "ekl_partial_a_only",
        repoScopes: ["a/one"],
      });
      expect(broker.getActiveGitLease({ memberUserId: 101, repoSlug: "a/one" })).toMatchObject({
        leaseId: "ekl_partial_a_only",
        repoScopes: ["a/one"],
      });
      expect(broker.getActiveGitLease({ memberUserId: 101, repoSlug: "b/two" })).toBeNull();
      expect(broker.getLatestGitLeaseStatus({ memberUserId: 101, repoSlug: "b/two" })).toBeNull();

      // 2. Live pending approval + newer transient offline status -> getLatestGitLeaseStatus still surfaces live pending
      const pendRes = await broker.resolveGitLease({
        botId: "workspace:ws-pend-live",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "agent.open.before",
      });
      expect(pendRes).toMatchObject({ status: "pending_approval", approvalId: "eka_live_pend_1" });

      nowMs += 5_000;
      const offlineRes = await broker.resolveGitLease({
        botId: "workspace:ws-pend-offline",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web", "acme/extra"],
        purpose: "agent.open.before",
      });
      expect(offlineRes).toMatchObject({ status: "offline", code: "NETWORK_ERROR" });
      expect(
        broker
          .getGitStatusSummary()
          .some(
            (entry) =>
              entry.botId === "workspace:ws-pend-offline" &&
              entry.status === "offline" &&
              entry.repoSlugs.includes("acme/web"),
          ),
      ).toBe(true);
      expect(
        broker.getLatestGitLeaseStatus({ memberUserId: 101, repoSlug: "acme/web" }),
      ).toMatchObject({
        status: "pending_approval",
        approvalId: "eka_live_pend_1",
      });

      // 3. Newer revoked status is NOT shadowed by an older live pending approval
      nowMs += 5_000;
      const revPend = await broker.resolveGitLease({
        botId: "workspace:ws-rev-pend",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/rev-check"],
        purpose: "agent.open.before",
      });
      expect(revPend).toMatchObject({ status: "pending_approval", approvalId: "eka_rev_pend_old" });

      nowMs += 5_000;
      const revAct = await broker.resolveGitLease({
        botId: "workspace:ws-rev-active",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/rev-check", "acme/extra"],
        purpose: "agent.open.before",
      });
      expect(revAct).toMatchObject({ status: "active", leaseId: "ekl_rev_active_newer" });

      nowMs += 5_000;
      await broker.revokeGitLease("ekl_rev_active_newer");
      expect(
        broker.getLatestGitLeaseStatus({ memberUserId: 101, repoSlug: "acme/rev-check" }),
      ).toMatchObject({
        status: "revoked",
        code: "LEASE_REVOKED",
        leaseId: "ekl_rev_active_newer",
      });
    });
  });

  describe("dynamic pending poll deadline", () => {
    it("computes bounded poll plans for 30m, 60m, >65m cap, missing/invalid, and already-expired timestamps", () => {
      const nowMs = Date.parse("2026-12-28T01:00:00.000Z");

      const plan30m = resolvePendingPollDeadlinePlan({
        expiresAtMs: nowMs + 30 * 60_000,
        nowMs,
        pollWaitSec: 25,
      });
      expect(plan30m.alreadyExpired).toBe(false);
      expect(plan30m.hasValidExpiry).toBe(true);
      expect(plan30m.cappedByMaxDuration).toBe(false);
      expect(plan30m.deadlineMs).toBe(nowMs + 30 * 60_000 + DEFAULT_POLL_GRACE_MS);
      expect(plan30m.maxAttempts).toBeGreaterThanOrEqual(Math.ceil((30 * 60) / 25));

      const plan60m = resolvePendingPollDeadlinePlan({
        expiresAtMs: nowMs + 60 * 60_000,
        nowMs,
        pollWaitSec: 25,
      });
      expect(plan60m.alreadyExpired).toBe(false);
      expect(plan60m.hasValidExpiry).toBe(true);
      expect(plan60m.cappedByMaxDuration).toBe(false);
      expect(plan60m.deadlineMs).toBe(nowMs + 60 * 60_000 + DEFAULT_POLL_GRACE_MS);
      expect(plan60m.maxAttempts).toBeGreaterThanOrEqual(Math.ceil((60 * 60) / 25));

      const plan120m = resolvePendingPollDeadlinePlan({
        expiresAtMs: nowMs + 120 * 60_000,
        nowMs,
        pollWaitSec: 25,
      });
      expect(plan120m.alreadyExpired).toBe(false);
      expect(plan120m.hasValidExpiry).toBe(true);
      expect(plan120m.cappedByMaxDuration).toBe(true);
      expect(plan120m.deadlineMs).toBe(nowMs + DEFAULT_MAX_POLL_DURATION_MS);
      expect(plan120m.maxAttempts).toBeGreaterThanOrEqual(
        Math.ceil(DEFAULT_MAX_POLL_DURATION_MS / 25_000),
      );

      for (const badValue of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY]) {
        const missingPlan = resolvePendingPollDeadlinePlan({
          expiresAtMs: badValue,
          nowMs,
          pollWaitSec: 25,
        });
        expect(missingPlan.alreadyExpired).toBe(false);
        expect(missingPlan.hasValidExpiry).toBe(false);
        expect(missingPlan.maxAttempts).toBe(DEFAULT_MAX_POLL_ATTEMPTS);
        expect(missingPlan.deadlineMs).toBe(nowMs + DEFAULT_MAX_POLL_ATTEMPTS * 25_000);
      }

      for (const expiredValue of [nowMs, nowMs - 1_000, 0, -5_000]) {
        const expiredPlan = resolvePendingPollDeadlinePlan({
          expiresAtMs: expiredValue,
          nowMs,
          pollWaitSec: 25,
        });
        expect(expiredPlan.alreadyExpired).toBe(true);
        expect(expiredPlan.maxAttempts).toBe(0);
      }

      const explicitPlan = resolvePendingPollDeadlinePlan({
        expiresAtMs: nowMs + 60 * 60_000,
        nowMs,
        pollWaitSec: 25,
        explicitMaxPollAttempts: 3,
      });
      expect(explicitPlan.usesExplicitMaxAttempts).toBe(true);
      expect(explicitPlan.maxAttempts).toBe(3);
    });

    it("keeps Hub pending approval alive across 30m window (>24 polls) without duplicate POST and exposes approvalExpiresAt", async () => {
      let nowMs = Date.parse("2026-12-28T01:00:00.000Z");
      const approvalExpiresAt = new Date(nowMs + 30 * 60_000).toISOString();
      let postCount = 0;
      let pollCount = 0;
      let releaseGate!: () => void;
      const gatePromise = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let gateReached!: () => void;
      const gateReachedPromise = new Promise<void>((resolve) => {
        gateReached = resolve;
      });

      const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
        if (init?.method === "POST") {
          postCount += 1;
          return jsonResponse(
            {
              status: "approval_pending",
              approval_id: "appr_30m_hub",
              lease_id: "lease_30m_hub",
              expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
              approval_expires_at: approvalExpiresAt,
              provider: "builtin_web",
            },
            202,
          );
        }
        pollCount += 1;
        nowMs += 25_000;
        if (pollCount === 30) {
          gateReached();
          await gatePromise;
        }
        if (pollCount < 71) {
          return jsonResponse({ status: "approval_pending", approval_id: "appr_30m_hub" });
        }
        return jsonResponse({
          status: "issued",
          lease_id: "lease_30m_issued",
          approval_id: "appr_30m_hub",
          ephemeral_token: "eph_30m_secret",
          expires_at: new Date(nowMs + 900_000).toISOString(),
          granted_scopes: ["knowledge"],
          token_delivered: true,
        });
      });

      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: fetchMock,
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
          now: () => nowMs,
          pollWaitSec: 25,
          pollRetryDelayMs: 0,
        }),
      );

      const req = {
        hubBinding: makeBinding(),
        botId: "ops-30m",
        memberId: "alice",
        hostId: "host-m4",
        scopes: ["knowledge"],
        purpose: "test-30m",
      };

      const first = await broker.resolveLease(req);
      expect(first).toMatchObject({
        status: "pending_approval",
        approvalId: "appr_30m_hub",
        expiresAt: approvalExpiresAt,
        approvalExpiresAt,
      });

      await gateReachedPromise;
      const midResolve = await broker.resolveLease(req);
      expect(midResolve).toMatchObject({
        status: "pending_approval",
        approvalId: "appr_30m_hub",
        approvalExpiresAt,
      });
      expect(postCount).toBe(1);
      releaseGate();

      await waitForCondition(() => broker.getStatusSummary()[0]?.status === "active");
      expect(pollCount).toBe(71);
      expect(postCount).toBe(1);
      expect(await broker.resolveLease(req)).toMatchObject({
        status: "active",
        leaseId: "lease_30m_issued",
      });
    });

    it("keeps Git pending approval alive across 60m window (>140 polls) without duplicate POST", async () => {
      let nowMs = Date.parse("2026-12-28T01:00:00.000Z");
      const approvalExpiresAt = new Date(nowMs + 60 * 60_000).toISOString();
      let postCount = 0;
      let pollCount = 0;
      let releaseGate!: () => void;
      const gatePromise = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let gateReached!: () => void;
      const gateReachedPromise = new Promise<void>((resolve) => {
        gateReached = resolve;
      });

      const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
        if (init?.method === "POST") {
          postCount += 1;
          return jsonResponse(
            {
              status: "approval_pending",
              approval_id: "eka_60m_git",
              lease_id: "ekl_60m_git",
              expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
              approval_expires_at: approvalExpiresAt,
              provider: "builtin_web",
            },
            202,
          );
        }
        pollCount += 1;
        nowMs += 25_000;
        if (pollCount === 80) {
          gateReached();
          await gatePromise;
        }
        if (pollCount < 143) {
          return jsonResponse({ status: "approval_pending", approval_id: "eka_60m_git" });
        }
        return jsonResponse({
          status: "active",
          lease_id: "ekl_60m_active",
          approval_id: "eka_60m_git",
          redeem_token: "rt_60m_secret",
          expires_at: new Date(nowMs + 4 * 3_600_000).toISOString(),
          repo_scopes: ["acme/web"],
        });
      });

      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: fetchMock,
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
          now: () => nowMs,
          pollWaitSec: 25,
          pollRetryDelayMs: 0,
        }),
      );

      const req = {
        botId: "workspace:ws-60m",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "test-60m",
      };

      const first = await broker.resolveGitLease(req);
      expect(first).toMatchObject({
        status: "pending_approval",
        approvalId: "eka_60m_git",
        approvalExpiresAt,
      });

      await gateReachedPromise;
      const midResolve = await broker.resolveGitLease(req);
      expect(midResolve).toMatchObject({
        status: "pending_approval",
        approvalId: "eka_60m_git",
      });
      expect(postCount).toBe(1);
      releaseGate();

      await waitForCondition(() => broker.getGitStatusSummary()[0]?.status === "active");
      expect(pollCount).toBe(143);
      expect(postCount).toBe(1);
    });

    it("caps remote expiry beyond 65m and stops polling with POLL_DEADLINE_EXCEEDED", async () => {
      let nowMs = Date.parse("2026-12-28T01:00:00.000Z");
      const farFuture = new Date(nowMs + 180 * 60_000).toISOString();
      let pollCount = 0;

      const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
        if (init?.method === "POST") {
          return jsonResponse(
            {
              status: "approval_pending",
              approval_id: "eka_180m_cap",
              expires_at: farFuture,
              approval_expires_at: farFuture,
              provider: "builtin_web",
            },
            202,
          );
        }
        pollCount += 1;
        nowMs += 25_000;
        return jsonResponse({ status: "approval_pending", approval_id: "eka_180m_cap" });
      });

      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: fetchMock,
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
          now: () => nowMs,
          pollWaitSec: 25,
          pollRetryDelayMs: 0,
        }),
      );

      await broker.resolveGitLease({
        botId: "workspace:ws-cap",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/cap"],
        purpose: "test-cap",
      });

      await waitForCondition(() => broker.getGitStatusSummary()[0]?.status === "offline");
      expect(pollCount).toBe(156); // 156 * 25s = 3900s = 65m
      expect(broker.getGitStatusSummary()[0]).toMatchObject({
        status: "offline",
        code: "POLL_DEADLINE_EXCEEDED",
      });
      expect(broker.getPendingGitApproval({ memberUserId: 101, repoSlug: "acme/cap" })).toBeNull();
    });

    it("rejects already-expired and invalid Hub 202 approval_expires_at without starting background polling", async () => {
      const nowMs = Date.parse("2026-12-28T01:00:00.000Z");
      let postSeq = 0;
      let getCount = 0;

      const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
        if (init?.method === "POST") {
          postSeq += 1;
          if (postSeq === 1) {
            return jsonResponse(
              {
                status: "approval_pending",
                approval_id: "appr_hub_expired",
                expires_at: new Date(nowMs + 900_000).toISOString(),
                approval_expires_at: new Date(nowMs - 5_000).toISOString(),
                provider: "builtin_web",
              },
              202,
            );
          }
          return jsonResponse(
            {
              status: "approval_pending",
              approval_id: "appr_hub_invalid",
              expires_at: "not-a-timestamp",
              provider: "builtin_web",
            },
            202,
          );
        }
        getCount += 1;
        return jsonResponse({ status: "approval_pending" });
      });

      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: fetchMock,
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
          now: () => nowMs,
        }),
      );

      const req = {
        hubBinding: makeBinding(),
        botId: "ops-bad-exp",
        memberId: "alice",
        hostId: "host-m4",
        scopes: ["knowledge"],
        purpose: "test-bad-exp",
      };

      const expiredRes = await broker.resolveLease(req);
      expect(expiredRes).toMatchObject({ status: "expired", code: "APPROVAL_EXPIRED" });

      const invalidRes = await broker.resolveLease(req);
      expect(invalidRes).toMatchObject({ status: "error", code: "INVALID_RESPONSE" });
      expect(getCount).toBe(0);
    });

    it("includes dynamic expiry and remaining time in Hub lease pending_approval status prompt", async () => {
      const approvalExpiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: vi.fn<typeof fetch>(async (_url, init) => {
            if (init?.method === "POST") {
              return jsonResponse(
                {
                  status: "approval_pending",
                  approval_id: "appr_prompt_30m",
                  expires_at: new Date(Date.now() + 4 * 3_600_000).toISOString(),
                  approval_expires_at: approvalExpiresAt,
                  provider: "builtin_web",
                },
                202,
              );
            }
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            });
          }),
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        }),
      );

      const { botStore, runtime } = createRuntimeWithBroker(broker);
      const bot = botStore.upsertBot(
        makeBotDefinition({
          id: "pend-prompt-bot",
          ownerMemberId: "alice",
          hubBinding: makeBinding(),
          knowledgePolicy: {
            ...DEFAULT_BOT_KNOWLEDGE_POLICY,
            mode: "hub",
            externalMcpIds: [],
            includeHostShared: true,
          },
        }),
      );

      const openRes = await runtime.handleAgentOpenBefore(
        makeOpenRequest({ metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: bot.id } }),
        makeHookContext(),
      );
      const promptText = (openRes!.appendSystemPrompt ?? []).join("\n");
      expect(promptText).toContain("[Hub Lease Status]");
      expect(promptText).toContain(`expires_at=${approvalExpiresAt}`);
      expect(promptText).toMatch(/remaining=(?:30m|29m59s)/);
      expect(promptText).not.toContain("5m");
      expect(promptText).not.toContain("300s");
    });
  });

  describe("P2 human-readable metadata, redaction, and replaces_lease_id", () => {
    it("sanitizes control chars, collapses whitespace, redacts secrets/paths, and truncates safely", () => {
      expect(sanitizeLeaseMetadataField("", 120)).toBeUndefined();
      expect(sanitizeLeaseMetadataField("  \u0000\u0007\n\t  ", 120)).toBeUndefined();
      expect(sanitizeLeaseMetadataField(null, 120)).toBeUndefined();

      const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456";
      const dirty = [
        "Release\u0000\u001b\n  check\t",
        "token=my_secret_value_123",
        "api_key=abcdef123456",
        "secret=top_secret_val",
        "pat=gt_pat_value_999",
        "ghp_1234567890abcdefghijklmnop",
        "glpat-1234567890abcdef",
        "gtp_1234567890abcdef",
        "cdah_env_super_secret_xyz",
        "Bearer shorttok123",
        jwt,
        "at /Users/jerry/.ssh/id_rsa",
        "and /home/alice/project/.env",
        "and ~/.paseo/secrets.json",
        "and C:\\Users\\alice\\secret.txt",
      ].join(" ");
      const cleaned = sanitizeLeaseMetadataField(dirty, MAX_LEASE_PURPOSE_LENGTH)!;
      expect(cleaned).not.toContain("\n");
      expect(cleaned).not.toContain("\t");
      expect(cleaned).not.toContain("\u0000");
      expect(cleaned).not.toContain("\u001b");
      expect(cleaned).not.toContain("my_secret_value_123");
      expect(cleaned).not.toContain("abcdef123456");
      expect(cleaned).not.toContain("top_secret_val");
      expect(cleaned).not.toContain("gt_pat_value_999");
      expect(cleaned).not.toContain("ghp_1234567890abcdefghijklmnop");
      expect(cleaned).not.toContain("glpat-1234567890abcdef");
      expect(cleaned).not.toContain("gtp_1234567890abcdef");
      expect(cleaned).not.toContain("cdah_env_super_secret_xyz");
      expect(cleaned).not.toContain("shorttok123");
      expect(cleaned).not.toContain(jwt);
      expect(cleaned).not.toContain("/Users/jerry");
      expect(cleaned).not.toContain("/home/alice");
      expect(cleaned).not.toContain("~/.paseo");
      expect(cleaned).not.toContain("C:\\Users\\alice");
      expect(cleaned).toContain("[REDACTED]");
      expect(cleaned).toContain("[REDACTED_JWT]");
      expect(cleaned).toContain("[REDACTED_PATH]");

      // Strips C1 (\u0085) and Unicode format/bidi control characters (\u202E, \u200B)
      const bidiDirty = "Release\u202E\u0085\u200Bcheck";
      const bidiClean = sanitizeLeaseMetadataField(bidiDirty, MAX_LEASE_PURPOSE_LENGTH)!;
      expect(bidiClean).toBe("Releasecheck");
      expect(bidiClean).not.toContain("\u202E");
      expect(bidiClean).not.toContain("\u0085");
      expect(bidiClean).not.toContain("\u200B");

      // Redacts credentials split by C0/format control characters
      const splitToken = "token=ok gh\u0007p_1234567890abcdefghijklmnop done";
      const splitClean = sanitizeLeaseMetadataField(splitToken, MAX_LEASE_PURPOSE_LENGTH)!;
      expect(splitClean).not.toContain("1234567890abcdefghijklmnop");
      expect(splitClean).toContain("[REDACTED_TOKEN]");

      // Keeps normal readable metadata untouched
      expect(sanitizeLeaseMetadataField("  发布机器人  ", MAX_LEASE_BOT_NAME_LENGTH)).toBe(
        "发布机器人",
      );
      expect(
        sanitizeLeaseMetadataField("feat/ephemeral-lease", MAX_LEASE_WORKSPACE_NAME_LENGTH),
      ).toBe("feat/ephemeral-lease");

      // Truncates cleanly without exceeding UTF-16 max length or splitting surrogate pairs
      const emojiLong = "🚀".repeat(120);
      const truncWs = sanitizeLeaseMetadataField(emojiLong, MAX_LEASE_WORKSPACE_NAME_LENGTH)!;
      expect(truncWs.length).toBeLessThanOrEqual(MAX_LEASE_WORKSPACE_NAME_LENGTH);
      expect(() => encodeURIComponent(truncWs)).not.toThrow();

      const longTask = "任务标题".repeat(100);
      const truncTask = sanitizeLeaseMetadataField(longTask, MAX_LEASE_TASK_TITLE_LENGTH)!;
      expect(truncTask.length).toBeLessThanOrEqual(MAX_LEASE_TASK_TITLE_LENGTH);

      // Opaque lease ID sanitizer
      expect(sanitizeLeaseIdMetadata("  ekl_old_123\u0000  ")).toBe("ekl_old_123");
      expect(sanitizeLeaseIdMetadata("")).toBeUndefined();
      expect(sanitizeLeaseIdMetadata("has space")).toBeUndefined();
      expect(sanitizeLeaseIdMetadata("a".repeat(MAX_LEASE_REPLACES_ID_LENGTH + 1))).toBeUndefined();
      expect(sanitizeLeaseIdMetadata("cdah_env_should_not_pass")).toBeUndefined();
      expect(sanitizeLeaseIdMetadata("sk-proj-1234567890abcdef")).toBeUndefined();
      expect(sanitizeLeaseIdMetadata(jwt)).toBeUndefined();
    });

    it("omits absent optional metadata keys, uses readable default purpose, omits replaces_lease_id on active TTL refresh, and sends it on expiry/revoke reopen", async () => {
      let nowMs = Date.parse("2026-12-28T06:00:00.000Z");
      const postBodies: Array<Record<string, unknown>> = [];
      let leaseSeq = 0;

      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: vi.fn<typeof fetch>(async (url, init) => {
            const urlStr = String(url);
            if (urlStr.endsWith("/ephemeral-keys") && init?.method === "POST") {
              const body = JSON.parse(String(init.body)) as Record<string, unknown>;
              postBodies.push(body);
              leaseSeq += 1;
              if (body.lease_kind === "git_gitea") {
                return jsonResponse({
                  status: "active",
                  lease_id: `ekl_git_${leaseSeq}`,
                  redeem_token: `rt_${leaseSeq}`,
                  expires_at: new Date(nowMs + 1_000_000).toISOString(),
                  repo_scopes: body.repo_slugs,
                });
              }
              return jsonResponse({
                status: "issued",
                lease_id: `ekl_hub_${leaseSeq}`,
                ephemeral_token: `eph_${leaseSeq}`,
                expires_at: new Date(nowMs + 1_000_000).toISOString(),
                granted_scopes: body.scopes,
              });
            }
            if (urlStr.endsWith("/redeem") && init?.method === "POST") {
              return jsonResponse({ error: "Lease expired", code: "LEASE_EXPIRED" }, 403);
            }
            return jsonResponse({ ok: true, status: "revoked" });
          }),
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
          now: () => nowMs,
        }),
      );

      // 1. Minimal Hub lease request: optional keys omitted, blank purpose gets readable Chinese default
      await broker.resolveLease({
        hubBinding: makeBinding(),
        botId: "ops-min",
        memberId: "alice",
        hostId: "host-m4",
        scopes: ["knowledge"],
        purpose: "   ",
        botName: "  ",
        workspaceName: "\u0000",
        taskTitle: "",
      });
      const b1 = postBodies[0]!;
      expect(b1.purpose).toBe(DEFAULT_HUB_LEASE_PURPOSE);
      expect(b1.purpose).not.toBe("agent.open.before");
      expect("bot_name" in b1).toBe(false);
      expect("workspace_name" in b1).toBe(false);
      expect("task_title" in b1).toBe(false);
      expect("replaces_lease_id" in b1).toBe(false);

      // 2. Refresh still-valid expiring Hub lease (remainingMs > 0) MUST NOT send replaces_lease_id
      nowMs += 960_000;
      await broker.resolveLease({
        hubBinding: makeBinding(),
        botId: "ops-min",
        memberId: "alice",
        hostId: "host-m4",
        scopes: ["knowledge"],
        purpose: "Bot 会话启动申请 Hub 临时凭据",
        botName: "运维助手",
        workspaceName: "feat/p2",
        taskTitle: "补齐租赁元数据 secret=leak_123",
      });
      const b2 = postBodies[1]!;
      expect("replaces_lease_id" in b2).toBe(false);
      expect(b2.bot_name).toBe("运维助手");
      expect(b2.workspace_name).toBe("feat/p2");
      expect(b2.task_title).toBe("补齐租赁元数据 secret=[REDACTED]");
      expect(String(b2.task_title)).not.toContain("leak_123");

      // 2b. Reopen truly expired Hub lease (remainingMs <= 0) carries real old leaseId as replaces_lease_id
      nowMs += 1_050_000;
      await broker.resolveLease({
        hubBinding: makeBinding(),
        botId: "ops-min",
        memberId: "alice",
        hostId: "host-m4",
        scopes: ["knowledge"],
        purpose: "Bot 会话启动申请 Hub 临时凭据",
      });
      const b3 = postBodies[2]!;
      expect(b3.replaces_lease_id).toBe("ekl_hub_2");

      // 3. Git lease: blank purpose uses Chinese default; still-valid TTL refresh omits replaces_lease_id;
      //    redeem LEASE_EXPIRED -> reopen carries old leaseId
      await broker.resolveGitLease({
        botId: "workspace:ws_p2",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "",
      });
      const g1 = postBodies[3]!;
      expect(g1.purpose).toBe(DEFAULT_GIT_LEASE_PURPOSE);
      expect(g1.purpose).not.toBe("git_gitea");
      expect("replaces_lease_id" in g1).toBe(false);

      nowMs += 960_000;
      await broker.resolveGitLease({
        botId: "workspace:ws_p2",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "会话启动申请 Gitea 仓库读写租约",
      });
      const g1Refresh = postBodies[4]!;
      expect("replaces_lease_id" in g1Refresh).toBe(false);

      const redeemed = await broker.redeemGitCredential({
        leaseId: "ekl_git_5",
        repoSlug: "acme/web",
        operation: "git_http",
      });
      expect(redeemed.ok).toBe(false);

      await broker.resolveGitLease({
        botId: "workspace:ws_p2",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "Gitea 租约过期或失效后重新申请",
      });
      const g2 = postBodies[5]!;
      expect(g2.replaces_lease_id).toBe("ekl_git_5");

      // 4. Revoked Git lease -> next resolve carries revoked leaseId
      const gitKey = HubLeaseBroker.buildGitCacheKey(HUB_URL, 17, "workspace:ws_p2", 101, [
        "acme/web",
      ]);
      await broker.revokeGitLease(gitKey);
      await broker.resolveGitLease({
        botId: "workspace:ws_p2",
        memberUserId: 101,
        hostId: "host-m4",
        repoSlugs: ["acme/web"],
        purpose: "Gitea 租约过期或失效后重新申请",
      });
      const g3 = postBodies[6]!;
      expect(g3.replaces_lease_id).toBe("ekl_git_6");
    });

    it("passes bot_name, workspace_name, active task_title, and readable Chinese purpose from BotRuntime.handleAgentOpenBefore", async () => {
      const postBodies: Array<Record<string, unknown>> = [];
      const broker = trackBroker(
        new HubLeaseBroker({
          fetchImpl: vi.fn<typeof fetch>(async (_url, init) => {
            if (init?.method === "POST") {
              postBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
              return jsonResponse({
                status: "issued",
                lease_id: "ekl_runtime_1",
                ephemeral_token: "eph_runtime_1",
                expires_at: new Date(Date.now() + 900_000).toISOString(),
                granted_scopes: ["knowledge"],
              });
            }
            return jsonResponse({ ok: true });
          }),
          loadCredentials: () => ({ ok: true, hub: DEFAULT_CREDS }),
        }),
      );

      const { botStore, memoryStore, runtime } = createRuntimeWithBroker(broker);
      const bot = botStore.upsertBot(
        makeBotDefinition({
          id: "meta-bot",
          name: "研发协作 Bot",
          ownerMemberId: "alice",
          hubBinding: makeBinding(),
          knowledgePolicy: {
            ...DEFAULT_BOT_KNOWLEDGE_POLICY,
            mode: "hub",
            externalMcpIds: [],
            includeHostShared: true,
          },
        }),
      );
      memoryStore.upsertThread({
        threadId: "thr_meta_1",
        botId: bot.id,
        agentId: "ag_meta_1",
        title: "Thread Should Not Be Task Title",
        isPrimary: true,
        createdByMemberId: "alice",
        createdAt: "2026-12-28T00:00:00.000Z",
        lastActivityAt: "2026-12-28T00:00:00.000Z",
      });
      memoryStore.createTask({
        title: "补齐临时租约人类可读字段",
        ownerBotId: bot.id,
        requesterKind: "member",
        requesterId: "alice",
        sourceThreadId: "thr_meta_1",
        status: "in_progress",
      });

      const ctxWithWorkspace = {
        paseo: {
          workspaces: {
            ref: (id: string) => ({
              current: () =>
                id === "ws_meta_1"
                  ? { id: "ws_meta_1", name: "feat/ephemeral-lease-human-metadata" }
                  : null,
            }),
          },
        } as unknown as PluginHookContext["paseo"],
        signal: new AbortController().signal,
      };

      await runtime.handleAgentOpenBefore(
        makeOpenRequest({
          agentId: "ag_meta_1",
          workspaceId: "ws_meta_1",
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: bot.id,
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_meta_1",
          },
        }),
        ctxWithWorkspace,
      );

      expect(postBodies).toHaveLength(1);
      expect(postBodies[0]).toMatchObject({
        purpose: "Bot 会话启动申请 Hub 临时凭据",
        bot_name: "研发协作 Bot",
        workspace_name: "feat/ephemeral-lease-human-metadata",
        task_title: "补齐临时租约人类可读字段",
      });
      expect(postBodies[0]!.purpose).not.toBe("agent.open.before");
    });
  });
});
