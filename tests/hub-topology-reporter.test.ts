// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  SYSTEM_BOT_MEMBER_ID,
  teamCollabSettings,
  TeamCollabSettingsSchema,
  type BotGraphTopologyPayload,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import {
  HUB_TOPOLOGY_MAX_COUNT,
  HUB_TOPOLOGY_SNAPSHOT_PATH,
  HubTopologyBotNodeSchema,
  HubTopologySnapshotPayloadSchema,
  NonNegativeIntSchema,
  validateTopologyPaseoUrl,
} from "../shared/hub-topology-schema.js";
import { BotGraphService } from "../server/bot-graph-service.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import type { HubCredentials } from "../server/hub-credentials.js";
import {
  buildSanitizedTopologySnapshot,
  createTopologyReporter,
  postTopologySnapshot,
  resolveTopologyActorMemberId,
} from "../server/hub-topology-reporter.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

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

  it("keeps settings schema at v1 with topologySyncEnabled unset by default (tri-state) and invalid failing closed to false", () => {
    expect(teamCollabSettings.version).toBe(1);
    expect(DEFAULT_TEAM_COLLAB_SETTINGS.topologySyncEnabled).toBeUndefined();
    expect(DEFAULT_TEAM_COLLAB_SETTINGS.topologySyncPaseoUrl).toBe("");

    const parsedEmpty = TeamCollabSettingsSchema.parse({});
    expect(parsedEmpty.topologySyncEnabled).toBeUndefined();
    expect(parsedEmpty.topologySyncPaseoUrl).toBe("");

    const parsedExplicitFalse = TeamCollabSettingsSchema.parse({
      topologySyncEnabled: false,
    });
    expect(parsedExplicitFalse.topologySyncEnabled).toBe(false);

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

  it("maps thread: and task: node keys to botIds without leaking threadId or taskId", () => {
    const payload = buildSanitizedTopologySnapshot({
      topology: {
        bots: [
          { nodeKey: "bot:cto", botId: "CTO", name: "CTO", scope: "team", status: "running" },
          { nodeKey: "bot:eng-1", botId: "eng-1", name: "Eng", scope: "team", status: "idle" },
          { nodeKey: "bot:ops", botId: "ops", name: "Ops", scope: "team", status: "idle" },
        ],
        threads: [
          { nodeKey: "thread:thr_cto_main", threadId: "thr_cto_main", botId: "bot:CTO" },
          { nodeKey: "thread:thr_cto_alt", threadId: "thr_cto_alt", botId: "cto" },
          { nodeKey: "thread:thr_eng_main", threadId: "thr_eng_main", botId: "eng-1" },
          { nodeKey: "thread:thr_ops_main", threadId: "thr_ops_main", botId: "ops" },
        ],
        tasks: [
          {
            nodeKey: "task:tsk_cto_1",
            taskId: "tsk_cto_1",
            ownerBotId: "CTO",
            status: "in_progress",
            driftState: "none",
          },
          {
            nodeKey: "task:tsk_eng_1",
            taskId: "tsk_eng_1",
            ownerBotId: "bot:eng-1",
            status: "done",
            driftState: "none",
          },
          {
            nodeKey: "task:tsk_ops_1",
            taskId: "tsk_ops_1",
            ownerBotId: "ops",
            status: "blocked",
            driftState: "none",
          },
        ],
        edges: [
          {
            edgeKey: "e1",
            kind: "delegation",
            layer: "active",
            fromNodeKey: "thread:thr_cto_main",
            toNodeKey: "thread:thr_eng_main",
            count: 2,
          },
          {
            edgeKey: "e2",
            kind: "handoff",
            layer: "active",
            fromNodeKey: "thread:thr_eng_main",
            toNodeKey: "bot:ops",
            count: 1,
          },
          {
            edgeKey: "e3",
            kind: "cross_bot_task",
            layer: "active",
            fromNodeKey: "task:tsk_cto_1",
            toNodeKey: "task:tsk_eng_1",
            count: 3,
          },
          {
            edgeKey: "e4",
            kind: "task_event",
            layer: "history_30d",
            fromNodeKey: "task:tsk_ops_1",
            toNodeKey: "thread:thr_cto_main",
            count: 4,
          },
          // Same-bot thread->thread and thread->task self-loops must be dropped
          {
            edgeKey: "e_self_1",
            kind: "delegation",
            layer: "active",
            fromNodeKey: "thread:thr_cto_main",
            toNodeKey: "thread:thr_cto_alt",
            count: 9,
          },
          {
            edgeKey: "e_self_2",
            kind: "cross_bot_task",
            layer: "active",
            fromNodeKey: "thread:thr_cto_main",
            toNodeKey: "task:tsk_cto_1",
            count: 9,
          },
          // Unknown thread/task IDs must be dropped
          {
            edgeKey: "e_unknown",
            kind: "delegation",
            layer: "active",
            fromNodeKey: "thread:thr_missing",
            toNodeKey: "task:tsk_missing",
            count: 9,
          },
        ],
        workspaceGroups: [],
      },
      nowIso: "2027-01-01T01:05:00.000Z",
    });

    const serialized = JSON.stringify(payload);
    for (const secretId of [
      "thr_cto_main",
      "thr_cto_alt",
      "thr_eng_main",
      "thr_ops_main",
      "thr_missing",
      "tsk_cto_1",
      "tsk_eng_1",
      "tsk_ops_1",
      "tsk_missing",
    ]) {
      expect(serialized).not.toContain(secretId);
    }

    expect(payload.edges).toEqual([
      {
        sourceBotId: "cto",
        targetBotId: "eng-1",
        kind: "delegation",
        count30d: 2,
        activeCount: 2,
      },
      {
        sourceBotId: "cto",
        targetBotId: "eng-1",
        kind: "dispatch",
        count30d: 3,
        activeCount: 3,
      },
      {
        sourceBotId: "eng-1",
        targetBotId: "ops",
        kind: "handoff",
        count30d: 1,
        activeCount: 1,
      },
      {
        sourceBotId: "ops",
        targetBotId: "cto",
        kind: "notify",
        count30d: 4,
        activeCount: 0,
      },
    ]);
  });

  it("enforces PR-2A schema bounds for counts, blank displayName, bare @ URLs, and whitespace URLs", () => {
    expect(NonNegativeIntSchema.safeParse(0).success).toBe(true);
    expect(NonNegativeIntSchema.safeParse(HUB_TOPOLOGY_MAX_COUNT).success).toBe(true);
    expect(NonNegativeIntSchema.safeParse(HUB_TOPOLOGY_MAX_COUNT + 1).success).toBe(false);
    expect(NonNegativeIntSchema.safeParse(-1).success).toBe(false);

    expect(
      HubTopologyBotNodeSchema.safeParse({
        botId: "cto",
        displayName: "   ",
        role: "cto",
        status: "idle",
        taskStats: { total: 0, inProgress: 0, pendingConfirm: 0, blocked: 0, done: 0 },
        blockedCount: 0,
        activeAgentCount: 0,
        workspaceCount: 0,
        lastActiveAt: null,
      }).success,
    ).toBe(false);

    for (const badUrl of [
      "https://@paseo.example.com",
      "http:example.com",
      "http:@example.com",
      "http:example.com/a/../b",
      " https://paseo.example.com",
      "https://paseo.example.com ",
      "https://paseo.example.com/a b",
      "\thttps://paseo.example.com",
    ]) {
      expect(validateTopologyPaseoUrl(badUrl).ok).toBe(false);
      expect(
        HubTopologySnapshotPayloadSchema.safeParse({
          schemaVersion: 1,
          reportedAt: "2027-01-01T01:05:00.000Z",
          scope: "team",
          paseoUrl: badUrl,
          bots: [],
          edges: [],
          workspaces: { total: 0, active: 0, runningAgents: 0, idle: 0 },
        }).success,
      ).toBe(false);
    }

    const clamped = buildSanitizedTopologySnapshot({
      topology: {
        bots: [
          {
            nodeKey: "bot:cto",
            botId: "cto",
            name: "CTO",
            status: "running",
            activeTaskCount: HUB_TOPOLOGY_MAX_COUNT + 500,
            pendingConfirmTaskCount: 5,
            waitingPermissionCount: HUB_TOPOLOGY_MAX_COUNT + 10,
            blockedByCalleeCount: 20,
            outgoingSummary: {
              agentCount: HUB_TOPOLOGY_MAX_COUNT + 99,
              workspaceCount: HUB_TOPOLOGY_MAX_COUNT + 1,
              blockedCount: HUB_TOPOLOGY_MAX_COUNT + 2,
            },
          },
          { nodeKey: "bot:coo", botId: "coo", name: "COO", status: "idle" },
        ],
        edges: [
          {
            kind: "delegation",
            layer: "active",
            fromNodeKey: "bot:cto",
            toNodeKey: "bot:coo",
            count: HUB_TOPOLOGY_MAX_COUNT - 2,
          },
          {
            kind: "delegation",
            layer: "history_30d",
            fromNodeKey: "bot:cto",
            toNodeKey: "bot:coo",
            count: 100,
          },
        ],
        workspaceGroups: [],
      },
      nowIso: "2027-01-01T01:05:00.000Z",
    });

    const cto = clamped.bots[0]!;
    expect(cto.taskStats.blocked).toBe(HUB_TOPOLOGY_MAX_COUNT);
    expect(cto.taskStats.total).toBe(HUB_TOPOLOGY_MAX_COUNT);
    expect(cto.blockedCount).toBe(HUB_TOPOLOGY_MAX_COUNT);
    expect(cto.activeAgentCount).toBe(HUB_TOPOLOGY_MAX_COUNT);
    expect(cto.workspaceCount).toBe(HUB_TOPOLOGY_MAX_COUNT);
    expect(clamped.edges[0]?.count30d).toBe(HUB_TOPOLOGY_MAX_COUNT);
    expect(clamped.edges[0]?.activeCount).toBe(HUB_TOPOLOGY_MAX_COUNT - 2);
  });

  it("truncates long Emoji and CJK+Emoji displayNames by UTF-16 code units without breaking surrogates", () => {
    const emojiName = "🤖".repeat(30); // 60 UTF-16 code units
    const mixedName = "研发助手".repeat(11) + "🤖🤖🤖"; // 44 + 6 = 50 UTF-16 code units
    const boundaryName = "a".repeat(47) + "🤖"; // 47 + 2 = 49 UTF-16 code units

    const payload = buildSanitizedTopologySnapshot({
      topology: {
        bots: [
          { botId: "b-emoji", name: emojiName, status: "idle" },
          { botId: "b-mixed", name: mixedName, status: "idle" },
          { botId: "b-boundary", name: boundaryName, status: "idle" },
        ],
        edges: [],
        workspaceGroups: [],
      },
      nowIso: "2027-01-01T01:05:00.000Z",
    });

    const bEmoji = payload.bots.find((b) => b.botId === "b-emoji")!;
    expect(bEmoji.displayName).toBe("🤖".repeat(24));
    expect(bEmoji.displayName.length).toBe(48);

    const bMixed = payload.bots.find((b) => b.botId === "b-mixed")!;
    expect(bMixed.displayName).toBe("研发助手".repeat(11) + "🤖🤖");
    expect(bMixed.displayName.length).toBe(48);

    const bBoundary = payload.bots.find((b) => b.botId === "b-boundary")!;
    expect(bBoundary.displayName).toBe("a".repeat(47));
    expect(bBoundary.displayName.length).toBe(47);

    // Ensure no lone surrogate in any displayName
    for (const bot of payload.bots) {
      expect(bot.displayName).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      );
    }
  });

  it("redacts sensitive paths/credentials and strips C1 and BiDi control chars in displayName", () => {
    const sensitiveNames = [
      "/Users/alice/workspace",
      "/home/bob/.config",
      "/etc/passwd",
      "Read MEMORY.md now",
      "Profile USER.md leak",
      "cdah_env_secret123",
      "sk-proj-abc123456789",
      "sk-\u200eproj-abc123456789",
      "Bearer eyJhbGciOiJIUzI1NiJ9",
      "ghp_1234567890abcdef",
    ];
    const bots = sensitiveNames.map((name, i) => ({
      botId: `safe-bot-${i}`,
      name,
      status: "idle",
    }));
    bots.push({
      botId: "bidi-bot",
      name: "Ops\u0085\u009b\u200e\u200f\u202a\u202e\u2066\u2069Team",
      status: "idle",
    });

    const payload = buildSanitizedTopologySnapshot({
      topology: { bots, edges: [], workspaceGroups: [] },
      nowIso: "2027-01-01T01:05:00.000Z",
    });

    for (let i = 0; i < sensitiveNames.length; i += 1) {
      expect(payload.bots[i]?.displayName).toBe(`safe-bot-${i}`);
    }
    expect(payload.bots[sensitiveNames.length]?.displayName).toBe("OpsTeam");
  });

  it("deduplicates bots[] after botId normalization", () => {
    const payload = buildSanitizedTopologySnapshot({
      topology: {
        bots: [
          { botId: "CTO", name: "Primary CTO", scope: "team", status: "running" },
          { botId: "bot:cto", name: "Duplicate CTO", scope: "personal", status: "error" },
          { botId: " cto ", name: "Third CTO", scope: "personal", status: "offline" },
          { botId: "ops", name: "Ops", scope: "team", status: "idle" },
        ],
        edges: [],
        workspaceGroups: [],
      },
      nowIso: "2027-01-01T01:05:00.000Z",
    });

    expect(payload.bots).toHaveLength(2);
    expect(payload.bots.map((b) => b.botId)).toEqual(["cto", "ops"]);
    expect(payload.bots[0]?.displayName).toBe("Primary CTO");
    expect(payload.bots[0]?.status).toBe("running");
    expect(payload.scope).toBe("team");
  });

  it("computes mutually exclusive taskStats buckets (including done) and ignores null workspaceId groups", () => {
    const payload = buildSanitizedTopologySnapshot({
      topology: {
        bots: [
          {
            botId: "cto",
            name: "CTO",
            status: "running",
            // Summary fields should be overridden by mutually exclusive task buckets when tasks exist.
            activeTaskCount: 99,
            pendingConfirmTaskCount: 10,
            driftAlertTaskCount: 5,
            waitingPermissionCount: 1,
            blockedByCalleeCount: 0,
          },
          {
            botId: "coo",
            name: "COO",
            status: "idle",
            // No task entries for coo -> falls back to summary fields.
            activeTaskCount: 3,
            pendingConfirmTaskCount: 1,
            driftAlertTaskCount: 0,
          },
        ],
        tasks: [
          { taskId: "t1", ownerBotId: "cto", status: "done", driftState: "needs_review" }, // done wins
          { taskId: "t2", ownerBotId: "cto", status: "cancelled", driftState: "none" }, // excluded
          { taskId: "t3", ownerBotId: "cto", status: "blocked", driftState: "none" }, // blocked
          { taskId: "t4", ownerBotId: "cto", status: "in_progress", driftState: "needs_review" }, // blocked
          { taskId: "t5", ownerBotId: "cto", status: "waiting", driftState: "none" }, // pendingConfirm
          { taskId: "t6", ownerBotId: "cto", status: "in_progress", driftState: "pending_confirm" }, // pendingConfirm
          { taskId: "t7", ownerBotId: "cto", status: "in_progress", driftState: "none" }, // inProgress
          // Duplicate taskId must not double count
          { taskId: "t7", ownerBotId: "cto", status: "in_progress", driftState: "none" },
        ],
        edges: [],
        workspaceGroups: [
          {
            workspaceId: "ws_1",
            activeAgents: [{ agentId: "a1", runtimeStatus: "running" }],
          },
          {
            workspaceId: "ws_2",
            activeAgents: [],
          },
          // Must be excluded from totals, active, runningAgents, and idle
          {
            workspaceId: null,
            activeAgents: [{ agentId: "a_unbound", runtimeStatus: "running" }],
          },
          {
            workspaceId: "",
            activeAgents: [{ agentId: "a_empty", runtimeStatus: "initializing" }],
          },
          null,
          "invalid-entry",
        ],
      },
      nowIso: "2027-01-01T01:05:00.000Z",
    });

    const cto = payload.bots.find((b) => b.botId === "cto")!;
    expect(cto.taskStats).toEqual({
      total: 6,
      inProgress: 1,
      pendingConfirm: 2,
      blocked: 2,
      done: 1,
    });
    expect(cto.blockedCount).toBe(2);

    const coo = payload.bots.find((b) => b.botId === "coo")!;
    expect(coo.taskStats).toEqual({
      total: 3,
      inProgress: 2,
      pendingConfirm: 1,
      blocked: 0,
      done: 0,
    });

    expect(payload.workspaces).toEqual({
      total: 2,
      active: 1,
      runningAgents: 1,
      idle: 1,
    });
  });

  it("returns disposed without backoff or warn log when getTopology throws after dispose()", async () => {
    let rejectTopology!: (err: unknown) => void;
    const warn = vi.fn();
    const reporter = createTopologyReporter({
      getSettings: () => ({ topologySyncEnabled: true }),
      getTopology: () =>
        new Promise<BotGraphTopologyPayload | null>((_resolve, reject) => {
          rejectTopology = reject;
        }),
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      logger: { warn },
    });

    const pendingRun = reporter.runOnce(10_000);
    reporter.dispose();
    rejectTopology(new DOMException("aborted", "AbortError"));

    expect(await pendingRun).toEqual({ status: "disposed" });
    expect(warn).not.toHaveBeenCalled();
  });

  it("resolveTopologyActorMemberId handles single-owner, multi-member, unmatched, ambiguous, and invalid hints fail-closed", () => {
    const alice = { id: "alice", hubUserId: 11, enabled: true };
    const bob = { id: "bob", hubUserId: 22, enabled: true };
    const unboundCarol = { id: "carol", enabled: true };
    const disabledBob = { id: "bob", hubUserId: 22, enabled: false };
    const sysBot = { id: SYSTEM_BOT_MEMBER_ID, hubUserId: 99, enabled: true };

    // Single-owner host with legacy credentials (no owner ID in credential file)
    expect(resolveTopologyActorMemberId({ hub: {}, roster: [alice] })).toEqual({
      ok: true,
      actorMemberId: "alice",
      source: "single_bound_roster_member",
    });
    // system-bot is ignored when checking sole human member
    expect(resolveTopologyActorMemberId({ hub: {}, roster: [sysBot, alice] })).toEqual({
      ok: true,
      actorMemberId: "alice",
      source: "single_bound_roster_member",
    });

    // Fail-closed fallback cases
    expect(resolveTopologyActorMemberId({ hub: {}, roster: [] })).toEqual({
      ok: false,
      reason: "no_roster_members",
    });
    expect(resolveTopologyActorMemberId({ hub: {}, roster: [unboundCarol] })).toEqual({
      ok: false,
      reason: "no_bound_hub_user",
    });
    expect(resolveTopologyActorMemberId({ hub: {}, roster: [disabledBob] })).toEqual({
      ok: false,
      reason: "owner_disabled",
    });
    // Multi-member hosts ALWAYS fail closed when credentials lack owner ID
    expect(resolveTopologyActorMemberId({ hub: {}, roster: [alice, unboundCarol] })).toEqual({
      ok: false,
      reason: "ambiguous_owner",
    });
    expect(resolveTopologyActorMemberId({ hub: {}, roster: [alice, disabledBob] })).toEqual({
      ok: false,
      reason: "ambiguous_owner",
    });
    expect(resolveTopologyActorMemberId({ hub: {}, roster: [alice, bob] })).toEqual({
      ok: false,
      reason: "ambiguous_owner",
    });

    // Explicit hubUserId / ownerMemberId on multi-member hosts
    expect(resolveTopologyActorMemberId({ hub: { hubUserId: 11 }, roster: [alice, bob] })).toEqual({
      ok: true,
      actorMemberId: "alice",
      source: "credential_hub_user_id",
    });
    expect(
      resolveTopologyActorMemberId({ hub: { ownerMemberId: "BOB" }, roster: [alice, bob] }),
    ).toEqual({
      ok: true,
      actorMemberId: "bob",
      source: "credential_owner_member_id",
    });
    expect(
      resolveTopologyActorMemberId({
        hub: { ownerMemberId: "alice", hubUserId: 11 },
        roster: [alice, bob],
      }),
    ).toEqual({
      ok: true,
      actorMemberId: "alice",
      source: "credential_owner_and_hub_user_id",
    });

    // Unmatched, mismatch, duplicate, disabled, and invalid hints
    expect(resolveTopologyActorMemberId({ hub: { hubUserId: 999 }, roster: [alice, bob] })).toEqual(
      { ok: false, reason: "no_matching_member" },
    );
    expect(
      resolveTopologyActorMemberId({ hub: { ownerMemberId: "dave" }, roster: [alice, bob] }),
    ).toEqual({ ok: false, reason: "no_matching_member" });
    expect(
      resolveTopologyActorMemberId({
        hub: { ownerMemberId: "alice", hubUserId: 22 },
        roster: [alice, bob],
      }),
    ).toEqual({ ok: false, reason: "owner_mismatch" });
    expect(
      resolveTopologyActorMemberId({
        hub: { hubUserId: 11 },
        roster: [alice, { id: "alice-dup", hubUserId: 11, enabled: true }],
      }),
    ).toEqual({ ok: false, reason: "ambiguous_owner" });
    expect(
      resolveTopologyActorMemberId({ hub: { hubUserId: 22 }, roster: [alice, disabledBob] }),
    ).toEqual({ ok: false, reason: "owner_disabled" });
    expect(
      resolveTopologyActorMemberId({
        hub: { ownerMemberId: SYSTEM_BOT_MEMBER_ID },
        roster: [alice],
      }),
    ).toEqual({ ok: false, reason: "invalid_owner_hint" });
    // Explicit invalid/conflicting sentinels MUST NOT fall back even on a single-member host
    expect(resolveTopologyActorMemberId({ hub: { hubUserId: null }, roster: [alice] })).toEqual({
      ok: false,
      reason: "invalid_owner_hint",
    });
    expect(resolveTopologyActorMemberId({ hub: { ownerMemberId: null }, roster: [alice] })).toEqual(
      { ok: false, reason: "invalid_owner_hint" },
    );
  });

  it("logs redacted info only on first report or status/bots/edges/envId changes, never on steady-state repeats", async () => {
    const info = vi.fn();
    const warn = vi.fn();
    let currentCred: HubCredentials = { ...TEST_HUB, envId: 77 };
    let currentTopology = {
      bots: [
        { botId: "secret-bot-alpha", name: "Secret Alpha Name", scope: "personal", status: "idle" },
        {
          botId: "secret-bot-beta",
          name: "Secret Beta Name",
          scope: "personal",
          status: "running",
        },
      ],
      edges: [
        {
          kind: "delegation",
          layer: "active",
          fromNodeKey: "bot:secret-bot-alpha",
          toNodeKey: "bot:secret-bot-beta",
          count: 1,
        },
      ],
      tasks: [
        {
          taskId: "tsk_private_1",
          ownerBotId: "secret-bot-alpha",
          title: "Confidential Task Title",
          status: "in_progress",
        },
      ],
      workspaceGroups: [],
    };
    let nextHttpStatus = 200;

    const reporter = createTopologyReporter({
      getSettings: () => ({ topologySyncEnabled: true }),
      getRoster: () => [{ id: "private-member-id", hubUserId: 11, enabled: true }],
      getTopology: async () => currentTopology as unknown as BotGraphTopologyPayload,
      loadCredentials: () => ({ ok: true, hub: currentCred }),
      postSnapshot: async () => ({ kind: "ok", status: nextHttpStatus }),
      logger: { info, warn },
    });

    // First report logs once with changed=false
    expect(await reporter.runOnce(1_000)).toEqual({ status: "ok", httpStatus: 200 });
    expect(info).toHaveBeenCalledTimes(1);
    const firstLine = String(info.mock.calls[0]?.[0]);
    expect(firstLine).toBe(
      "[TeamCollab] Hub topology snapshot sent status=200 bots=2 edges=1 envId=77 changed=false",
    );
    for (const forbidden of [
      SECRET_CREDENTIAL,
      "cdah_env_",
      "secret-bot-alpha",
      "Secret Alpha Name",
      "Confidential Task Title",
      "private-member-id",
    ]) {
      expect(firstLine).not.toContain(forbidden);
    }

    // Steady-state repeat stays completely silent
    expect(await reporter.runOnce(61_000)).toEqual({ status: "ok", httpStatus: 200 });
    expect(info).toHaveBeenCalledTimes(1);

    // Changing bots count logs changed=true
    currentTopology = { ...currentTopology, bots: currentTopology.bots.slice(0, 1), edges: [] };
    expect(await reporter.runOnce(121_000)).toEqual({ status: "ok", httpStatus: 200 });
    expect(info).toHaveBeenCalledTimes(2);
    expect(info.mock.calls[1]?.[0]).toBe(
      "[TeamCollab] Hub topology snapshot sent status=200 bots=1 edges=0 envId=77 changed=true",
    );

    // Repeating changed state stays silent
    expect(await reporter.runOnce(181_000)).toEqual({ status: "ok", httpStatus: 200 });
    expect(info).toHaveBeenCalledTimes(2);

    // Changing HTTP status logs changed=true
    nextHttpStatus = 202;
    expect(await reporter.runOnce(241_000)).toEqual({ status: "ok", httpStatus: 202 });
    expect(info).toHaveBeenCalledTimes(3);
    expect(info.mock.calls[2]?.[0]).toBe(
      "[TeamCollab] Hub topology snapshot sent status=202 bots=1 edges=0 envId=77 changed=true",
    );

    // Changing envId logs changed=true
    currentCred = { ...TEST_HUB, envId: 78 };
    expect(await reporter.runOnce(301_000)).toEqual({ status: "ok", httpStatus: 202 });
    expect(info).toHaveBeenCalledTimes(4);
    expect(info.mock.calls[3]?.[0]).toBe(
      "[TeamCollab] Hub topology snapshot sent status=202 bots=1 edges=0 envId=78 changed=true",
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it("fails closed with a single deduplicated redacted warn when actorMemberId cannot be resolved", async () => {
    const info = vi.fn();
    const warn = vi.fn();
    const getTopology = vi.fn(async () => null);
    const postSnapshot = vi.fn(async () => ({ kind: "ok" as const, status: 200 }));
    let roster: Array<{ id: string; hubUserId?: number; enabled?: boolean }> = [
      { id: "alice-secret", hubUserId: 11, enabled: true },
      { id: "bob-secret", hubUserId: 22, enabled: true },
    ];
    let currentCred: HubCredentials = { ...TEST_HUB, envId: 55 };

    const reporter = createTopologyReporter({
      getSettings: () => ({ topologySyncEnabled: true }),
      getRoster: () => roster,
      getTopology,
      loadCredentials: () => ({ ok: true, hub: currentCred }),
      postSnapshot,
      logger: { info, warn },
    });

    // Multi-member without hubUserId -> skipped, no getTopology, no postSnapshot, 1 redacted warn
    expect(await reporter.runOnce(1_000)).toEqual({
      status: "skipped",
      reason: "unresolved_actor",
      actorReason: "ambiguous_owner",
    });
    expect(getTopology).not.toHaveBeenCalled();
    expect(postSnapshot).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    const warnLine = String(warn.mock.calls[0]?.[0]);
    expect(warnLine).toBe(
      "[TeamCollab] Hub topology snapshot skipped reason=unresolved_actor actorReason=ambiguous_owner envId=55",
    );
    expect(warnLine).not.toContain("alice-secret");
    expect(warnLine).not.toContain("bob-secret");
    expect(warnLine).not.toContain(SECRET_CREDENTIAL);

    // Steady-state repeat does NOT spam warn
    expect(await reporter.runOnce(61_000)).toEqual({
      status: "skipped",
      reason: "unresolved_actor",
      actorReason: "ambiguous_owner",
    });
    expect(warn).toHaveBeenCalledTimes(1);

    // State change (different actorReason) logs 1 new warn
    roster = [{ id: "alice-secret", enabled: true }];
    expect(await reporter.runOnce(121_000)).toEqual({
      status: "skipped",
      reason: "unresolved_actor",
      actorReason: "no_bound_hub_user",
    });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1]?.[0]).toBe(
      "[TeamCollab] Hub topology snapshot skipped reason=unresolved_actor actorReason=no_bound_hub_user envId=55",
    );

    // Recovery clears dedupe so a subsequent failure warns again
    currentCred = { ...TEST_HUB, envId: 55, hubUserId: 11 };
    roster = [{ id: "alice-secret", hubUserId: 11, enabled: true }];
    expect(await reporter.runOnce(181_000)).toEqual({ status: "ok", httpStatus: 200 });
    expect(getTopology).toHaveBeenCalledTimes(1);
    expect(postSnapshot).toHaveBeenCalledTimes(1);

    currentCred = { ...TEST_HUB, envId: 55, hubUserId: 999 };
    expect(await reporter.runOnce(241_000)).toEqual({
      status: "skipped",
      reason: "unresolved_actor",
      actorReason: "no_matching_member",
    });
    expect(warn).toHaveBeenCalledTimes(3);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("integrates with BotGraphService to report owner personal bots/edges while strictly excluding other members' personal bots", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-topo-auth-"));
    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    const members: TeamMemberProfile[] = [
      {
        id: "alice",
        name: "Alice",
        email: "alice@example.test",
        teams: ["core"],
        hubUserId: 11,
        enabled: true,
      },
      {
        id: "bob",
        name: "Bob",
        email: "bob@example.test",
        teams: ["core"],
        hubUserId: 22,
        enabled: true,
      },
    ];
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "test-host",
      getRosterMembers: () => members,
    });
    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "test-host",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });

    try {
      botStore.upsertBot(
        makeBotDefinition({
          id: "alice-chief",
          name: "Alice Chief",
          scope: "personal",
          ownerMemberId: "alice",
          teamSlug: null,
          primaryAgentId: "ag_alice_chief",
        }),
      );
      botStore.upsertBot(
        makeBotDefinition({
          id: "alice-ops",
          name: "Alice Ops",
          scope: "personal",
          ownerMemberId: "alice",
          teamSlug: null,
          primaryAgentId: "ag_alice_ops",
        }),
      );
      botStore.upsertBot(
        makeBotDefinition({
          id: "bob-private",
          name: "Bob Secret Bot",
          scope: "personal",
          ownerMemberId: "bob",
          teamSlug: null,
          primaryAgentId: "ag_bob_private",
        }),
      );
      botStore.upsertBot(
        makeBotDefinition({
          id: "bob-helper",
          name: "Bob Secret Helper",
          scope: "personal",
          ownerMemberId: "bob",
          teamSlug: null,
          primaryAgentId: "ag_bob_helper",
        }),
      );

      const nowIso = "2027-01-01T00:00:00.000Z";
      memoryStore.createDelegation({
        delegationId: "del_alice_1",
        callerAgentId: "ag_alice_chief",
        callerWorkspaceId: null,
        callerBotId: "alice-chief",
        callerTitle: "Alice Private Task",
        botId: "alice-ops",
        botName: "Alice Ops",
        botThreadId: "thr_alice_1",
        botAgentId: "ag_alice_ops_1",
        actorMemberId: "alice",
        taskSummary: "Check status",
        intent: "task",
        mode: "auto",
        status: "running",
        resultSummary: null,
        callbackDelivered: false,
        updatedAt: nowIso,
        completedAt: null,
        createdAt: nowIso,
      });
      memoryStore.createDelegation({
        delegationId: "del_bob_1",
        callerAgentId: "ag_bob_private",
        callerWorkspaceId: null,
        callerBotId: "bob-private",
        callerTitle: "Bob Private Task",
        botId: "bob-helper",
        botName: "Bob Secret Helper",
        botThreadId: "thr_bob_1",
        botAgentId: "ag_bob_helper_1",
        actorMemberId: "bob",
        taskSummary: "Bob secret work",
        intent: "task",
        mode: "auto",
        status: "running",
        resultSummary: null,
        callbackDelivered: false,
        updatedAt: nowIso,
        completedAt: null,
        createdAt: nowIso,
      });

      // Baseline proof: omitting actorMemberId yields 0 personal bots and 0 edges.
      const emptyTopology = await graphService.getTopology({
        includeHistory30d: true,
        mode: "full",
        includeHidden: false,
        nowMs: Date.parse(nowIso),
      });
      expect(emptyTopology.bots).toHaveLength(0);
      expect(emptyTopology.edges).toHaveLength(0);

      // With explicit hubUserId=11, ONLY Alice's personal bots & edges are reported (zero Bob leak).
      const capturedPayloads: unknown[] = [];
      const info = vi.fn();
      const warn = vi.fn();
      const loadCredentials = vi.fn(() => ({
        ok: true as const,
        hub: { ...TEST_HUB, envId: 88, hubUserId: 11 },
      }));
      const reporter = createTopologyReporter({
        getSettings: () => ({ topologySyncEnabled: true }),
        getRoster: () => members,
        getTopology: async (_signal, context) =>
          graphService.getTopology({
            actorMemberId: context?.actorMemberId ?? null,
            includeHistory30d: true,
            mode: "full",
            includeHidden: false,
            nowMs: Date.parse(nowIso),
          }),
        loadCredentials,
        postSnapshot: async ({ payload }) => {
          capturedPayloads.push(payload);
          return { kind: "ok", status: 200 };
        },
        logger: { info, warn },
      });

      expect(await reporter.runOnce(Date.parse(nowIso))).toEqual({ status: "ok", httpStatus: 200 });
      expect(loadCredentials).toHaveBeenCalledTimes(1);
      expect(capturedPayloads).toHaveLength(1);
      const sent = HubTopologySnapshotPayloadSchema.parse(capturedPayloads[0]);
      expect(sent.envId).toBe(88);
      expect(sent.scope).toBe("personal");
      expect(sent.bots.map((b) => b.botId).sort()).toEqual(["alice-chief", "alice-ops"]);
      expect(sent.edges).toHaveLength(1);
      expect(sent.edges[0]).toMatchObject({
        sourceBotId: "alice-chief",
        targetBotId: "alice-ops",
        kind: "delegation",
      });
      const serialized = JSON.stringify(sent);
      expect(serialized).not.toContain("bob-private");
      expect(serialized).not.toContain("bob-helper");
      expect(serialized).not.toContain("Bob Secret");
      expect(info).toHaveBeenCalledWith(
        "[TeamCollab] Hub topology snapshot sent status=200 bots=2 edges=1 envId=88 changed=false",
      );
      expect(warn).not.toHaveBeenCalled();

      // Multi-member host with NO hubUserId in credentials fails closed with zero post.
      const multiCredReporter = createTopologyReporter({
        getSettings: () => ({ topologySyncEnabled: true }),
        getRoster: () => members,
        getTopology: async (_signal, context) =>
          graphService.getTopology({
            actorMemberId: context?.actorMemberId ?? null,
            includeHistory30d: true,
            mode: "full",
            includeHidden: false,
            nowMs: Date.parse(nowIso),
          }),
        loadCredentials: () => ({ ok: true, hub: { ...TEST_HUB, envId: 88 } }),
        postSnapshot: async ({ payload }) => {
          capturedPayloads.push(payload);
          return { kind: "ok", status: 200 };
        },
        logger: { info, warn },
      });
      expect(await multiCredReporter.runOnce(Date.parse(nowIso))).toEqual({
        status: "skipped",
        reason: "unresolved_actor",
        actorReason: "ambiguous_owner",
      });
      expect(capturedPayloads).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      taskService.dispose();
      memoryStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Phase 1: resolves default topologySyncEnabled for Hub-attached nodes while honoring explicit false/true and standalone states", async () => {
    const emptyTopology = async () =>
      ({
        hostId: "h1",
        generatedAt: "2027-01-01T00:00:00Z",
        bots: [],
        edges: [],
        workspaceGroups: [],
      }) as unknown as BotGraphTopologyPayload;

    // 1. Attached + credentials + unset -> enabled (true)
    const postAttachedUnset = vi.fn(async () => ({ kind: "ok" as const, status: 200 }));
    const reporterAttachedUnset = createTopologyReporter({
      getSettings: () => ({}),
      hasAttachedHubBinding: () => true,
      getTopology: emptyTopology,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      postSnapshot: postAttachedUnset,
      logger: { warn: vi.fn() },
    });
    expect(await reporterAttachedUnset.runOnce(1_000)).toEqual({ status: "ok", httpStatus: 200 });
    expect(postAttachedUnset).toHaveBeenCalledTimes(1);

    // 2. Attached + credentials + explicit false -> disabled (manual off always wins)
    const postAttachedFalse = vi.fn(async () => ({ kind: "ok" as const, status: 200 }));
    const loadCredFalse = vi.fn(() => ({ ok: true as const, hub: TEST_HUB }));
    const bindingCheckFalse = vi.fn(() => true);
    const reporterAttachedFalse = createTopologyReporter({
      getSettings: () => ({ topologySyncEnabled: false }),
      hasAttachedHubBinding: bindingCheckFalse,
      getTopology: emptyTopology,
      loadCredentials: loadCredFalse,
      postSnapshot: postAttachedFalse,
      logger: { warn: vi.fn() },
    });
    expect(await reporterAttachedFalse.runOnce(1_000)).toEqual({
      status: "skipped",
      reason: "disabled",
    });
    expect(postAttachedFalse).not.toHaveBeenCalled();
    expect(loadCredFalse).not.toHaveBeenCalled();
    expect(bindingCheckFalse).not.toHaveBeenCalled();

    // 3. Explicit true -> enabled even without bot_hub_attach binding
    const postExplicitTrue = vi.fn(async () => ({ kind: "ok" as const, status: 200 }));
    const reporterExplicitTrue = createTopologyReporter({
      getSettings: () => ({ topologySyncEnabled: true }),
      hasAttachedHubBinding: () => false,
      getTopology: emptyTopology,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      postSnapshot: postExplicitTrue,
      logger: { warn: vi.fn() },
    });
    expect(await reporterExplicitTrue.runOnce(1_000)).toEqual({ status: "ok", httpStatus: 200 });
    expect(postExplicitTrue).toHaveBeenCalledTimes(1);

    // 4. Unbound / standalone / no_credentials / detached -> skipped (false)
    const postUnbound = vi.fn(async () => ({ kind: "ok" as const, status: 200 }));
    const reporterNoCred = createTopologyReporter({
      getSettings: () => ({}),
      hasAttachedHubBinding: () => true,
      getTopology: emptyTopology,
      loadCredentials: () => ({ ok: false, reason: "file_missing" }),
      postSnapshot: postUnbound,
      logger: { warn: vi.fn() },
    });
    expect(await reporterNoCred.runOnce(1_000)).toEqual({
      status: "skipped",
      reason: "no_credentials",
    });

    const reporterNoBinding = createTopologyReporter({
      getSettings: () => ({}),
      hasAttachedHubBinding: () => false,
      getTopology: emptyTopology,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      postSnapshot: postUnbound,
      logger: { warn: vi.fn() },
    });
    expect(await reporterNoBinding.runOnce(1_000)).toEqual({
      status: "skipped",
      reason: "no_binding",
    });

    const reporterNoCallback = createTopologyReporter({
      getSettings: () => ({}),
      getTopology: emptyTopology,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      postSnapshot: postUnbound,
      logger: { warn: vi.fn() },
    });
    expect(await reporterNoCallback.runOnce(1_000)).toEqual({
      status: "skipped",
      reason: "no_binding",
    });
    expect(postUnbound).not.toHaveBeenCalled();

    // 5. Async hasAttachedHubBinding respects inFlight lock
    let releaseBinding!: (v: boolean) => void;
    const reporterAsyncRace = createTopologyReporter({
      getSettings: () => ({}),
      hasAttachedHubBinding: () =>
        new Promise<boolean>((resolve) => {
          releaseBinding = resolve;
        }),
      getTopology: emptyTopology,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      postSnapshot: async () => ({ kind: "ok" as const, status: 200 }),
      logger: { warn: vi.fn() },
    });
    const first = reporterAsyncRace.runOnce(1_000);
    await Promise.resolve();
    expect(await reporterAsyncRace.runOnce(1_001)).toEqual({ status: "in_flight" });
    releaseBinding(true);
    expect(await first).toEqual({ status: "ok", httpStatus: 200 });

    // 6. R1 M4: waitForReady re-reads settings after async init so persisted explicit false wins
    let persistedSetting: boolean | undefined = undefined;
    let releaseInit!: () => void;
    const loadCredInit = vi.fn(() => ({ ok: true as const, hub: TEST_HUB }));
    const postInit = vi.fn(async () => ({ kind: "ok" as const, status: 200 }));
    const reporterWaitInit = createTopologyReporter({
      getSettings: () => ({ topologySyncEnabled: persistedSetting }),
      waitForReady: () =>
        new Promise<void>((resolve) => {
          releaseInit = resolve;
        }),
      hasAttachedHubBinding: () => true,
      getTopology: emptyTopology,
      loadCredentials: loadCredInit,
      postSnapshot: postInit,
      logger: { warn: vi.fn() },
    });
    const initRun = reporterWaitInit.runOnce(2_000);
    await Promise.resolve();
    expect(await reporterWaitInit.runOnce(2_001)).toEqual({ status: "in_flight" });
    persistedSetting = false;
    releaseInit();
    expect(await initRun).toEqual({ status: "skipped", reason: "disabled" });
    expect(loadCredInit).not.toHaveBeenCalled();
    expect(postInit).not.toHaveBeenCalled();
  });
});
