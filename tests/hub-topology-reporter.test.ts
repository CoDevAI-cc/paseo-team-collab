// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  teamCollabSettings,
  TeamCollabSettingsSchema,
  type BotGraphTopologyPayload,
} from "../shared/contracts.js";
import {
  HUB_TOPOLOGY_SNAPSHOT_PATH,
  HubTopologySnapshotPayloadSchema,
  validateTopologyPaseoUrl,
} from "../shared/hub-topology-schema.js";
import type { HubCredentials } from "../server/hub-credentials.js";
import {
  buildSanitizedTopologySnapshot,
  createTopologyReporter,
  postTopologySnapshot,
} from "../server/hub-topology-reporter.js";

const SECRET_CREDENTIAL = "cdah_env_ultra_secret_topology_token_123456";
const TEST_HUB: HubCredentials = {
  hubUrl: "https://hub.example.test",
  envCredential: SECRET_CREDENTIAL,
  envId: 77,
  envSlug: "m4-primary",
};

const BLACKLIST_KEYS = [
  "title",
  "description",
  "memory",
  "MEMORY.md",
  "USER.md",
  "chatBody",
  "prompt",
  "systemPrompt",
  "cwd",
  "path",
  "branch",
  "token",
  "apiKey",
  "credential",
  "envCredential",
  "secret",
  "sshKey",
  "toolOutput",
] as const;

function makeBlacklistCanaryMap(): Record<string, string> {
  const map: Record<string, string> = {};
  for (const key of BLACKLIST_KEYS) {
    map[key] = `CANARY_LEAK_${key.replace(/[^A-Za-z0-9]/g, "_")}_XYZ987`;
  }
  return map;
}

function makeDirtyTopology(canaries: Record<string, string>): Record<string, unknown> {
  return {
    hostId: "host-secret-id",
    hostName: "secret-macbook",
    generatedAt: "2027-01-01T01:00:00.000Z",
    ...canaries,
    bots: [
      {
        nodeKey: "bot:cto",
        botId: "cto",
        name: "CTO\nLine2\r\n" + "X".repeat(60),
        scope: "team",
        status: "running",
        isPrimaryPersonalBot: false,
        roleLabel: "Chief Technology Officer",
        activeTaskCount: 5,
        pendingConfirmTaskCount: 1,
        driftAlertTaskCount: 2,
        waitingPermissionCount: 1,
        blockedByCalleeCount: 1,
        outgoingSummary: {
          agentCount: 3,
          workspaceCount: 2,
          blockedCount: 2,
          label: canaries.description,
        },
        threadSummaries: [
          {
            threadId: "thr_1",
            botId: "cto",
            agentId: "ag_1",
            title: canaries.title,
            lastActivityAt: "2027-01-01T00:58:00.000Z",
            ...canaries,
          },
          {
            threadId: "thr_2",
            botId: "cto",
            agentId: "ag_2",
            title: canaries.prompt,
            lastActivityAt: "2027-01-01T00:59:30.000Z",
          },
        ],
        ...canaries,
      },
      {
        nodeKey: "bot:coo",
        botId: "coo",
        name: "COO Assistant",
        scope: "personal",
        status: "waiting_permission",
        isPrimaryPersonalBot: true,
        activeTaskCount: 2,
        pendingConfirmTaskCount: 0,
        driftAlertTaskCount: 0,
        waitingPermissionCount: 1,
        blockedByCalleeCount: 0,
        outgoingSummary: {
          agentCount: 1,
          workspaceCount: 1,
          blockedCount: 0,
        },
        threadSummaries: [],
      },
      {
        nodeKey: "bot:ops-bot",
        botId: "ops-bot",
        name: "SRE Helper",
        scope: "team",
        status: "paused",
        roleLabel: "DevOps",
        activeTaskCount: 0,
      },
      {
        nodeKey: "bot:growth-1",
        botId: "growth-1",
        name: "Marketing Bot",
        scope: "team",
        status: "needs_input",
        roleLabel: "CMO",
        activeTaskCount: 1,
      },
      {
        nodeKey: "bot:wiki-1",
        botId: "wiki-1",
        name: "Knowledge Bot",
        scope: "team",
        status: "error",
        roleLabel: "Curator",
        activeTaskCount: 0,
      },
      {
        nodeKey: "bot:eng-1",
        botId: "eng-1",
        name: "Backend Reviewer",
        scope: "team",
        status: "idle",
        roleLabel: "Specialist Engineer",
        activeTaskCount: 0,
      },
      {
        nodeKey: "bot:misc",
        botId: "misc",
        name: "Helper",
        scope: "team",
        status: "idle",
        activeTaskCount: 0,
      },
      // Invalid botId containing secret characters must be dropped
      {
        nodeKey: "bot:/Users/alice/secrets",
        botId: "/Users/alice/secrets",
        name: canaries.path,
        status: "running",
      },
    ],
    edges: [
      {
        edgeKey: "delegation:active:bot:cto->bot:coo",
        kind: "delegation",
        layer: "active",
        fromNodeKey: "bot:cto",
        toNodeKey: "bot:coo",
        count: 2,
        items: [
          {
            kind: "delegation",
            id: "d1",
            title: canaries.title,
            status: "running",
            createdAt: "2027-01-01T00:00:00Z",
          },
        ],
        ...canaries,
      },
      {
        edgeKey: "bot_bot_history_30d:bot:cto->bot:coo",
        kind: "bot_bot_history_30d",
        layer: "history_30d",
        fromNodeKey: "bot:cto",
        toNodeKey: "bot:coo",
        count: 5,
      },
      {
        edgeKey: "agent_dispatch:active:bot:cto->bot:eng-1",
        kind: "agent_dispatch",
        layer: "active",
        fromNodeKey: "bot:cto",
        toNodeKey: "bot:eng-1",
        count: 1,
      },
      {
        edgeKey: "handoff:active:bot:coo->bot:ops-bot",
        kind: "handoff",
        layer: "active",
        fromNodeKey: "bot:coo",
        toNodeKey: "bot:ops-bot",
        count: 3,
      },
      {
        edgeKey: "task_event:active:bot:eng-1->bot:cto",
        kind: "task_event",
        layer: "active",
        fromNodeKey: "bot:eng-1",
        toNodeKey: "bot:cto",
        count: 4,
      },
      {
        edgeKey: "review:active:bot:cto->bot:wiki-1",
        kind: "review",
        layer: "active",
        fromNodeKey: "bot:cto",
        toNodeKey: "bot:wiki-1",
        count: 1,
      },
      // Non bot-to-bot edges and self-loops must be dropped
      {
        edgeKey: "bot_workspace:active:bot:cto->ws:w1",
        kind: "bot_workspace",
        layer: "active",
        fromNodeKey: "bot:cto",
        toNodeKey: "ws:w1",
        count: 9,
      },
      {
        edgeKey: "delegation:active:bot:cto->bot:cto",
        kind: "delegation",
        layer: "active",
        fromNodeKey: "bot:cto",
        toNodeKey: "bot:cto",
        count: 9,
      },
    ],
    workspaceGroups: [
      {
        nodeKey: "ws:1",
        workspaceId: "ws_1",
        name: canaries.cwd,
        branch: canaries.branch,
        activeAgents: [
          { nodeKey: "agent:1", agentId: "a1", title: canaries.title, runtimeStatus: "running" },
          { nodeKey: "agent:2", agentId: "a2", title: canaries.prompt, runtimeStatus: "idle" },
        ],
        ...canaries,
      },
      {
        nodeKey: "ws:2",
        workspaceId: "ws_2",
        name: canaries.path,
        activeAgents: [
          {
            nodeKey: "agent:3",
            agentId: "a3",
            title: canaries.toolOutput,
            runtimeStatus: "initializing",
          },
        ],
      },
      {
        nodeKey: "ws:3",
        workspaceId: "ws_3",
        name: "empty-ws",
        activeAgents: [],
      },
    ],
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("hub-topology-reporter", () => {
  it("strips all blacklisted keys and canary values before sending over HTTP and passes strict Zod schema", async () => {
    const canaries = makeBlacklistCanaryMap();
    const dirty = makeDirtyTopology(canaries);

    const payload = buildSanitizedTopologySnapshot({
      topology: dirty,
      envId: TEST_HUB.envId,
      paseoUrl: "https://paseo.example.com/",
      nowIso: "2027-01-01T01:05:00.000Z",
    });

    // Strict Zod schema must accept output and reject extra keys
    const verified = HubTopologySnapshotPayloadSchema.parse(payload);
    expect(() => HubTopologySnapshotPayloadSchema.parse({ ...verified, secret: "nope" })).toThrow();

    let capturedBody = "";
    const mockFetch = vi.fn<typeof fetch>(async (_url, init) => {
      capturedBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const result = await postTopologySnapshot({
      hub: TEST_HUB,
      payload,
      fetchImpl: mockFetch,
    });
    expect(result).toEqual({ kind: "ok", status: 200 });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Zero blacklist key names & zero canary values in serialized JSON body
    const parsedBody = JSON.parse(capturedBody) as Record<string, unknown>;
    const allKeys = new Set<string>();
    const collectKeys = (value: unknown): void => {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) {
        for (const item of value) collectKeys(item);
        return;
      }
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        allKeys.add(k);
        collectKeys(v);
      }
    };
    collectKeys(parsedBody);

    for (const badKey of BLACKLIST_KEYS) {
      expect(allKeys.has(badKey)).toBe(false);
      expect(capturedBody).not.toContain(`"${badKey}"`);
      expect(capturedBody).not.toContain(canaries[badKey]!);
    }
    expect(capturedBody).not.toContain(SECRET_CREDENTIAL);

    // Verify sanitized mapping details
    expect(verified.schemaVersion).toBe(1);
    expect(verified.scope).toBe("mixed");
    expect(verified.envId).toBe(77);
    expect(verified.paseoUrl).toBe("https://paseo.example.com");
    expect(verified.bots).toHaveLength(7);

    const cto = verified.bots.find((b) => b.botId === "cto")!;
    expect(cto.role).toBe("cto");
    expect(cto.status).toBe("running");
    expect(cto.displayName.length).toBeLessThanOrEqual(48);
    expect(cto.displayName).not.toMatch(/[\r\n]/);
    expect(cto.taskStats).toEqual({
      total: 5,
      inProgress: 2,
      pendingConfirm: 1,
      blocked: 2,
      done: 0,
    });
    expect(cto.blockedCount).toBe(2);
    expect(cto.activeAgentCount).toBe(3);
    expect(cto.workspaceCount).toBe(2);
    expect(cto.lastActiveAt).toBe("2027-01-01T00:59:30.000Z");

    expect(verified.bots.find((b) => b.botId === "coo")?.role).toBe("coo");
    expect(verified.bots.find((b) => b.botId === "coo")?.status).toBe("blocked");
    expect(verified.bots.find((b) => b.botId === "coo")?.isPrimary).toBe(true);
    expect(verified.bots.find((b) => b.botId === "ops-bot")?.role).toBe("ops");
    expect(verified.bots.find((b) => b.botId === "ops-bot")?.status).toBe("offline");
    expect(verified.bots.find((b) => b.botId === "growth-1")?.role).toBe("cmo");
    expect(verified.bots.find((b) => b.botId === "growth-1")?.status).toBe("waiting");
    expect(verified.bots.find((b) => b.botId === "wiki-1")?.role).toBe("curator");
    expect(verified.bots.find((b) => b.botId === "wiki-1")?.status).toBe("error");
    expect(verified.bots.find((b) => b.botId === "eng-1")?.role).toBe("specialist");
    expect(verified.bots.find((b) => b.botId === "eng-1")?.status).toBe("idle");
    expect(verified.bots.find((b) => b.botId === "misc")?.role).toBe("other");

    // Edges aggregated and filtered
    const ctoToCoo = verified.edges.find(
      (e) => e.sourceBotId === "cto" && e.targetBotId === "coo" && e.kind === "delegation",
    );
    expect(ctoToCoo).toEqual({
      sourceBotId: "cto",
      targetBotId: "coo",
      kind: "delegation",
      count30d: 7,
      activeCount: 2,
    });
    expect(verified.edges).toHaveLength(5);

    // Workspaces summary
    expect(verified.workspaces).toEqual({
      total: 3,
      active: 2,
      runningAgents: 2,
      idle: 1,
    });
  });

  it("caps bots at 100 and edges at 500", () => {
    const bots = Array.from({ length: 120 }, (_, i) => ({
      nodeKey: `bot:b${i}`,
      botId: `b${i}`,
      name: `Bot ${i}`,
      status: "idle",
      activeTaskCount: 0,
    }));
    const edges = Array.from({ length: 550 }, (_, i) => ({
      edgeKey: `delegation:active:bot:b0->bot:b${i + 1}`,
      kind: "delegation",
      layer: "active",
      fromNodeKey: "bot:b0",
      toNodeKey: `bot:b${i + 1}`,
      count: 1,
    }));

    const payload = buildSanitizedTopologySnapshot({
      topology: { bots, edges, workspaceGroups: [] },
      scope: "team",
      nowIso: "2027-01-01T01:05:00.000Z",
    });

    expect(payload.bots).toHaveLength(100);
    expect(payload.edges).toHaveLength(500);
  });

  it("stays silent with zero network calls when topologySyncEnabled is false (default)", async () => {
    const mockFetch = vi.fn<typeof fetch>();
    const warn = vi.fn();
    const error = vi.fn();
    const getTopology = vi.fn(async () => null);
    const loadCredentials = vi.fn(() => ({ ok: true as const, hub: TEST_HUB }));

    const reporter = createTopologyReporter({
      getSettings: () => ({ topologySyncEnabled: false }),
      getTopology,
      loadCredentials,
      fetchImpl: mockFetch,
      logger: { warn, error },
    });

    const res = await reporter.runOnce(1_000);
    expect(res).toEqual({ status: "skipped", reason: "disabled" });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(loadCredentials).not.toHaveBeenCalled();
    expect(getTopology).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("skips silently on standalone missing or invalid credentials with zero error logs", async () => {
    const mockFetch = vi.fn<typeof fetch>();
    const warn = vi.fn();
    const error = vi.fn();
    const getTopology = vi.fn(async () => null);

    for (const reason of ["file_missing", "invalid_shape"] as const) {
      const reporter = createTopologyReporter({
        getSettings: () => ({ topologySyncEnabled: true }),
        getTopology,
        loadCredentials: () => ({ ok: false as const, reason }),
        fetchImpl: mockFetch,
        logger: { warn, error },
      });

      const res = await reporter.runOnce(1_000);
      expect(res).toEqual({
        status: "skipped",
        reason: reason === "file_missing" ? "no_credentials" : "invalid_credentials",
      });
    }

    expect(mockFetch).not.toHaveBeenCalled();
    expect(getTopology).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("posts to expected URL with Bearer auth, JSON headers, redirect: error, and AbortSignal", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
      seenUrl = String(url);
      seenInit = init;
      return new Response(JSON.stringify({ ok: true }), { status: 202 });
    });

    const payload = buildSanitizedTopologySnapshot({
      topology: { bots: [], edges: [], workspaceGroups: [] },
      envId: TEST_HUB.envId,
      nowIso: "2027-01-01T01:05:00.000Z",
    });

    const res = await postTopologySnapshot({
      hub: TEST_HUB,
      payload,
      timeoutMs: 3_000,
      fetchImpl: mockFetch,
    });

    expect(res).toEqual({ kind: "ok", status: 202 });
    expect(seenUrl).toBe(`${TEST_HUB.hubUrl}${HUB_TOPOLOGY_SNAPSHOT_PATH}`);
    expect(seenInit?.method).toBe("POST");
    expect(seenInit?.redirect).toBe("error");
    expect(seenInit?.signal).toBeInstanceOf(AbortSignal);
    expect(seenInit?.headers).toEqual({
      Authorization: `Bearer ${SECRET_CREDENTIAL}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    });
  });

  it("handles 401/403/404/network/timeout without throwing or leaking credentials and enforces backoff", async () => {
    const cases: Array<{
      name: string;
      fetchImpl: typeof fetch;
      expectedReason: string;
      expectedStatus?: number;
      expectedCode?: string;
    }> = [
      {
        name: "401",
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response(JSON.stringify({ error: `bad ${SECRET_CREDENTIAL}` }), { status: 401 }),
        ),
        expectedReason: "unauthorized",
        expectedStatus: 401,
      },
      {
        name: "403 ENV_OWNER_REQUIRED",
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response(
              JSON.stringify({ code: "ENV_OWNER_REQUIRED", detail: SECRET_CREDENTIAL }),
              { status: 403 },
            ),
        ),
        expectedReason: "env_owner_required",
        expectedStatus: 403,
        expectedCode: "ENV_OWNER_REQUIRED",
      },
      {
        name: "404 hub_not_deployed",
        fetchImpl: vi.fn<typeof fetch>(async () => new Response("not found", { status: 404 })),
        expectedReason: "hub_not_deployed",
        expectedStatus: 404,
      },
      {
        name: "network error",
        fetchImpl: vi.fn<typeof fetch>(async () => {
          throw new TypeError(`fetch failed ${SECRET_CREDENTIAL}`);
        }),
        expectedReason: "network",
      },
    ];

    for (const testCase of cases) {
      const warn = vi.fn();
      const reporter = createTopologyReporter({
        getSettings: () => ({ topologySyncEnabled: true }),
        getTopology: async () =>
          ({
            hostId: "h1",
            generatedAt: "2027-01-01T00:00:00Z",
            bots: [],
            edges: [],
            workspaceGroups: [],
          }) as unknown as BotGraphTopologyPayload,
        loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
        fetchImpl: testCase.fetchImpl,
        logger: { warn },
      });

      const res = await reporter.runOnce(10_000);
      expect(res.status).toBe("error");
      if (res.status === "error") {
        expect(res.reason).toBe(testCase.expectedReason);
        if (testCase.expectedStatus !== undefined) {
          expect(res.httpStatus).toBe(testCase.expectedStatus);
        }
        if (testCase.expectedCode !== undefined) {
          expect(res.code).toBe(testCase.expectedCode);
        }
        expect(JSON.stringify(res)).not.toContain(SECRET_CREDENTIAL);
      }

      // Backoff suppresses immediate retry
      const retry = await reporter.runOnce(11_000);
      expect(retry.status).toBe("backoff");
      expect(testCase.fetchImpl).toHaveBeenCalledTimes(1);

      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).not.toContain(SECRET_CREDENTIAL);
      expect(String(warn.mock.calls[0]?.[0])).not.toContain("cdah_env_");
    }

    // Timeout case
    const timeoutFetch = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    const payload = buildSanitizedTopologySnapshot({
      topology: { bots: [], edges: [], workspaceGroups: [] },
      nowIso: "2027-01-01T00:00:00Z",
    });
    const timeoutRes = await postTopologySnapshot({
      hub: TEST_HUB,
      payload,
      timeoutMs: 20,
      fetchImpl: timeoutFetch,
    });
    expect(timeoutRes).toEqual({ kind: "timeout" });
  });

  it("prevents overlapping runs and stops cleanly on dispose()", async () => {
    vi.useFakeTimers();
    let releaseFirst!: () => void;
    let callCount = 0;
    const postSnapshot = vi.fn(
      () =>
        new Promise<{ kind: "ok"; status: number }>((resolve) => {
          callCount += 1;
          releaseFirst = () => resolve({ kind: "ok", status: 200 });
        }),
    );

    const reporter = createTopologyReporter({
      getSettings: () => ({ topologySyncEnabled: true }),
      getTopology: async () =>
        ({
          hostId: "h1",
          generatedAt: "2027-01-01T00:00:00Z",
          bots: [],
          edges: [],
          workspaceGroups: [],
        }) as unknown as BotGraphTopologyPayload,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      postSnapshot,
      intervalMs: 60_000,
      logger: { warn: vi.fn() },
    });

    const firstPromise = reporter.runOnce(1_000);
    await Promise.resolve();
    await Promise.resolve();
    const overlapping = await reporter.runOnce(2_000);
    expect(overlapping).toEqual({ status: "in_flight" });
    expect(callCount).toBe(1);

    releaseFirst();
    expect(await firstPromise).toEqual({ status: "ok", httpStatus: 200 });

    reporter.start();
    reporter.dispose();

    await vi.advanceTimersByTimeAsync(180_000);
    expect(postSnapshot).toHaveBeenCalledTimes(1);
    expect(await reporter.runOnce(200_000)).toEqual({ status: "disposed" });
  });

  it("rejects or omits unsafe paseoUrl values", () => {
    const unsafeUrls = [
      "javascript:alert(1)",
      "https://user:pass@paseo.example.com",
      "https://paseo.example.com?token=secret",
      "https://paseo.example.com#section",
      "ftp://paseo.example.com",
      `https://paseo.example.com/${"a".repeat(200)}`,
    ];

    for (const url of unsafeUrls) {
      expect(validateTopologyPaseoUrl(url).ok).toBe(false);
      expect(
        TeamCollabSettingsSchema.parse({ topologySyncPaseoUrl: url }).topologySyncPaseoUrl,
      ).toBe("");
      const snapshot = buildSanitizedTopologySnapshot({
        topology: { bots: [], edges: [], workspaceGroups: [] },
        paseoUrl: url,
        nowIso: "2027-01-01T00:00:00Z",
      });
      expect(snapshot.paseoUrl).toBeUndefined();
      expect("paseoUrl" in snapshot).toBe(false);
    }

    expect(validateTopologyPaseoUrl("")).toEqual({ ok: true, value: "" });
    expect(validateTopologyPaseoUrl("https://paseo.example.com/node/")).toEqual({
      ok: true,
      value: "https://paseo.example.com/node",
    });
  });

  it("keeps settings schema at v1 with topologySyncEnabled defaulting to false", () => {
    expect(teamCollabSettings.version).toBe(1);
    expect(DEFAULT_TEAM_COLLAB_SETTINGS.topologySyncEnabled).toBe(false);
    expect(DEFAULT_TEAM_COLLAB_SETTINGS.topologySyncPaseoUrl).toBe("");

    const parsedEmpty = TeamCollabSettingsSchema.parse({});
    expect(parsedEmpty.topologySyncEnabled).toBe(false);
    expect(parsedEmpty.topologySyncPaseoUrl).toBe("");

    const parsedInvalid = TeamCollabSettingsSchema.parse({
      topologySyncEnabled: "yes",
      topologySyncPaseoUrl: "javascript:alert(1)",
    });
    expect(parsedInvalid.topologySyncEnabled).toBe(false);
    expect(parsedInvalid.topologySyncPaseoUrl).toBe("");

    const parsedEnabled = TeamCollabSettingsSchema.parse({
      topologySyncEnabled: true,
      topologySyncPaseoUrl: "https://paseo.example.com",
    });
    expect(parsedEnabled.topologySyncEnabled).toBe(true);
    expect(parsedEnabled.topologySyncPaseoUrl).toBe("https://paseo.example.com");
  });
});
