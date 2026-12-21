// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotStore } from "../server/bot-store.js";
import { fetchTeamBotsBaseline, syncBaselineForBot } from "../server/hub-baseline-client.js";
import type { HubCredentials } from "../server/hub-credentials.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const FAKE_SECRET = "cdah_env_super_secret_test_value_999";
const TEST_HUB: HubCredentials = {
  hubUrl: "https://hub.example.test",
  envCredential: FAKE_SECRET,
  envId: 17,
  envSlug: "dev-mac-01",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("hub-baseline-client", () => {
  let tmpDir: string;
  let botStore: BotStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-hub-baseline-"));
    botStore = new BotStore({ dataDir: tmpDir });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedAttachedBot(overrides?: {
    blueprintId?: string;
    lastSyncedDigest?: string | null;
    state?: "attached" | "detached";
  }) {
    return botStore.upsertBot(
      makeBotDefinition({
        id: "bot-sync-test",
        ownerMemberId: "jerry",
        hubBinding: {
          hubUrl: TEST_HUB.hubUrl,
          envId: TEST_HUB.envId,
          envSlug: TEST_HUB.envSlug,
          blueprintId: overrides?.blueprintId ?? "42",
          state: overrides?.state ?? "attached",
          lastSyncedDigest: overrides?.lastSyncedDigest ?? null,
          lastSeenDigest: null,
          lastSeenAt: null,
        },
      }),
    );
  }

  it("sends Authorization Bearer header and encoded memberId on 200 without leaking credential", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        generated_at: "2026-12-21T00:00:00.000Z",
        styles: [
          {
            id: 1,
            slug: "pragmatic",
            name: "Pragmatic",
            description: null,
            content_sha256: "sha_style_1",
            updated_at: "2026-12-20T00:00:00.000Z",
          },
        ],
        blueprints: [
          {
            id: 42,
            slug: "ops-assistant",
            name: "Ops Assistant",
            role_description: "Handles ops",
            style_id: 1,
            content_sha256: "sha_bp_42",
            updated_at: "2026-12-20T12:00:00.000Z",
            skill_names: ["health-check"],
            knowledge_loadout: {
              code_graph_ids: [],
              wiki_ids: [],
              auto_mount_mcp: false,
              inject_index_summary: true,
            },
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await fetchTeamBotsBaseline({
      hub: TEST_HUB,
      memberId: "jerry+ops@team",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      "https://hub.example.test/api/agent-hub/env-daemon/team-bots/baseline?memberId=jerry%2Bops%40team",
    );
    expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${FAKE_SECRET}`);
    expect(init?.redirect).toBe("error");
    expect(res.kind).toBe("ok");
    if (res.kind === "ok") {
      expect(res.body.blueprints).toHaveLength(1);
      expect(res.body.blueprints[0]?.content_sha256).toBe("sha_bp_42");
    }
    expect(JSON.stringify(res)).not.toContain(FAKE_SECRET);
  });

  it("maps 401, 403 ENV_OWNER_REQUIRED, 403 other, 404, 500, and strips credential-bearing codes", async () => {
    const bot = seedAttachedBot();
    const cases: Array<{
      httpStatus: number;
      body: unknown;
      expected: Record<string, unknown>;
      expectedFetchCode?: string;
    }> = [
      {
        httpStatus: 401,
        body: { error: "bad", code: "UNAUTHORIZED" },
        expected: { status: "unauthorized", httpStatus: 401 },
        expectedFetchCode: "UNAUTHORIZED",
      },
      {
        httpStatus: 403,
        body: { error: "owner required", code: "ENV_OWNER_REQUIRED" },
        expected: { status: "env_owner_required", httpStatus: 403, code: "ENV_OWNER_REQUIRED" },
        expectedFetchCode: "ENV_OWNER_REQUIRED",
      },
      {
        httpStatus: 403,
        body: { error: "denied", code: "GROUP_MISMATCH" },
        expected: { status: "forbidden", httpStatus: 403, code: "GROUP_MISMATCH" },
        expectedFetchCode: "GROUP_MISMATCH",
      },
      {
        httpStatus: 403,
        body: { error: "denied", code: `bad_${FAKE_SECRET}` },
        expected: { status: "forbidden", httpStatus: 403 },
      },
      {
        httpStatus: 404,
        body: { error: "not found" },
        expected: { status: "hub_not_deployed", httpStatus: 404 },
      },
      {
        httpStatus: 500,
        body: { error: "boom", code: "INTERNAL_ERROR" },
        expected: { status: "http_error", httpStatus: 500, code: "INTERNAL_ERROR" },
        expectedFetchCode: "INTERNAL_ERROR",
      },
    ];

    for (const tc of cases) {
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async () => jsonResponse(tc.body, tc.httpStatus)),
      );
      const rawRes = await fetchTeamBotsBaseline({ hub: TEST_HUB, memberId: "jerry" });
      expect(rawRes.kind).toBe("http");
      if (rawRes.kind === "http") {
        expect(rawRes.status).toBe(tc.httpStatus);
        expect(rawRes.code).toBe(tc.expectedFetchCode);
      }
      expect(JSON.stringify(rawRes)).not.toContain(FAKE_SECRET);

      const syncRes = await syncBaselineForBot({
        botId: bot.id,
        botStore,
        loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      });
      expect(syncRes).toEqual(tc.expected);
      expect(JSON.stringify(syncRes)).not.toContain(FAKE_SECRET);
    }
  });

  it("returns invalid_response for malformed JSON or missing blueprints array", async () => {
    const bot = seedAttachedBot();

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => new Response("not-json", { status: 200 })),
    );
    expect(await fetchTeamBotsBaseline({ hub: TEST_HUB })).toEqual({ kind: "invalid_response" });

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => jsonResponse({ styles: [] }, 200)),
    );
    const syncRes = await syncBaselineForBot({
      botId: bot.id,
      botStore,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
    });
    expect(syncRes).toEqual({ status: "invalid_response" });
    expect(JSON.stringify(syncRes)).not.toContain(FAKE_SECRET);
  });

  it("returns network failure without leaking credential", async () => {
    const bot = seedAttachedBot();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => {
        throw new TypeError(`connect failed with ${FAKE_SECRET}`);
      }),
    );

    const rawRes = await fetchTeamBotsBaseline({ hub: TEST_HUB, memberId: "jerry" });
    expect(rawRes).toEqual({ kind: "network" });
    expect(JSON.stringify(rawRes)).not.toContain(FAKE_SECRET);

    const syncRes = await syncBaselineForBot({
      botId: bot.id,
      botStore,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
    });
    expect(syncRes).toEqual({ status: "hub_unreachable", reason: "network" });
    expect(JSON.stringify(syncRes)).not.toContain(FAKE_SECRET);
  });

  it("aborts and returns timeout using fake timers", async () => {
    vi.useFakeTimers();
    const bot = seedAttachedBot();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(
        async (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          }),
      ),
    );

    const pending = syncBaselineForBot({
      botId: bot.id,
      botStore,
      timeoutMs: 250,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
    });
    await vi.advanceTimersByTimeAsync(250);
    const result = await pending;
    expect(result).toEqual({ status: "hub_unreachable", reason: "timeout" });
    expect(JSON.stringify(result)).not.toContain(FAKE_SECRET);
  });

  it("does not overwrite hubBinding if detached while baseline fetch is in flight", async () => {
    const bot = seedAttachedBot({ lastSyncedDigest: "sha_old" });
    let resolveFetch!: (res: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      ),
    );

    const pending = syncBaselineForBot({
      botId: bot.id,
      botStore,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      now: () => new Date("2026-12-21T01:00:00.000Z"),
    });

    // Simulate concurrent detach before fetch resolves.
    botStore.patchBot(bot.id, (current) => ({
      ...current,
      hubBinding: {
        ...current.hubBinding!,
        state: "detached",
      },
    }));

    resolveFetch(
      jsonResponse({
        blueprints: [
          {
            id: 42,
            slug: "ops-assistant",
            name: "Ops Assistant",
            content_sha256: "sha_new",
          },
        ],
      }),
    );

    await pending;
    const after = botStore.getBot(bot.id);
    expect(after?.hubBinding?.state).toBe("detached");
    expect(after?.hubBinding?.lastSeenDigest).toBeNull();
    expect(after?.hubBinding?.lastSyncedDigest).toBe("sha_old");
  });
});
