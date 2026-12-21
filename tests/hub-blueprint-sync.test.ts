// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotStore } from "../server/bot-store.js";
import { applyBlueprintForBot, previewBlueprintForBot } from "../server/hub-blueprint-sync.js";
import type { HubCredentials } from "../server/hub-credentials.js";
import { UsageLedger } from "../server/usage-ledger.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const FAKE_SECRET = "cdah_env_blueprint_sync_secret_456";
const TEST_HUB: HubCredentials = {
  hubUrl: "https://hub.example.test",
  envCredential: FAKE_SECRET,
  envId: 12,
  envSlug: "mac-studio",
};

function makeDetailBody(overrides?: Record<string, unknown>) {
  return {
    id: 42,
    slug: "ops-bp",
    name: "Ops Blueprint",
    role_description: "Ops assistant",
    updated_at: "2026-12-21T02:00:00.000Z",
    content_sha256: "sha_detail_v1",
    blueprint_content_sha256: "sha_bp_v1",
    style_content_sha256: "sha_style_v1",
    soul: "# Soul\nBe pragmatic.",
    agents: "# Agents\nCheck logs first.",
    style: {
      id: 7,
      slug: "pragmatic",
      name: "Pragmatic",
      description: null,
      tone_rules: null,
      output_constraints: null,
      engineering_clauses: [],
      custom_prompt: null,
      rendered_markdown: "### Style: Pragmatic",
      content_sha256: "sha_style_v1",
      updated_at: "2026-12-21T01:00:00.000Z",
    },
    skills: [
      {
        skill_id: "sk_1",
        skill_name: "health-check",
        version_policy: "latest",
        pinned_version: null,
        resolved_version: "1.2.0",
        source: "global",
      },
    ],
    knowledge_loadout: {
      code_graph_ids: ["cg_1"],
      wiki_ids: [],
      auto_mount_mcp: false,
      inject_index_summary: true,
    },
    memory_policy: {
      capture_mode: "auto",
      read_scopes: ["team"],
      write_scope: "private",
      auto_mount_mcp: false,
      inject_core_profile: true,
    },
    capability_intent: { readOnly: false, canDispatch: true },
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("hub-blueprint-sync", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let usageLedger: UsageLedger;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-hub-bp-sync-"));
    botStore = new BotStore({ dataDir: tmpDir });
    usageLedger = new UsageLedger({ dataDir: tmpDir });
  });

  afterEach(() => {
    usageLedger.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedBot(overrides?: {
    lastSyncedDigest?: string | null;
    lastSyncedDetailDigest?: string | null;
    lastSyncedAt?: string | null;
    soul?: string;
    agents?: string | null;
  }) {
    const bot = botStore.upsertBot(
      makeBotDefinition({
        id: "bp-bot",
        ownerMemberId: "jerry",
        hubBinding: {
          hubUrl: TEST_HUB.hubUrl,
          envId: TEST_HUB.envId,
          envSlug: TEST_HUB.envSlug,
          blueprintId: "42",
          state: "attached",
          lastSyncedDigest: overrides?.lastSyncedDigest ?? null,
          lastSyncedDetailDigest: overrides?.lastSyncedDetailDigest ?? null,
          lastSyncedAt: overrides?.lastSyncedAt ?? null,
          lastSeenDigest: null,
          lastSeenAt: null,
        },
      }),
    );
    botStore.ensureBotDir(
      bot.id,
      overrides?.soul ?? "",
      "# Protected Memory\n",
      overrides?.agents === null ? undefined : (overrides?.agents ?? undefined),
    );
    botStore.writeUserOverride(bot.id, "# Protected User Override\n");
    botStore.writeArchiveMemory(bot.id, "memory/notes.md", "# Protected Archive\n");
    botStore.writeMemberProfile("jerry", "# Protected Member Profile\n");
    return bot;
  }

  it("previews first sync as conflict for non-empty SOUL and clean fast-forward for missing AGENTS without writing", async () => {
    const bot = seedBot({ soul: "# Existing Local Soul", agents: null });
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(makeDetailBody()));
    vi.stubGlobal("fetch", fetchMock);

    const preview = await previewBlueprintForBot({
      botId: bot.id,
      botStore,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
    });

    expect(preview.status).toBe("ok");
    if (preview.status === "ok") {
      expect(preview.notModified).toBe(false);
      expect(preview.httpStatus).toBe(200);
      expect(preview.hasBaseSnapshot).toBe(false);
      expect(preview.expectedDetailDigest).toBe("sha_detail_v1");
      expect(preview.soul.status).toBe("conflict");
      expect(preview.agents.status).toBe("clean");
      expect(preview.agents.merged).toBe("# Agents\nCheck logs first.");
      expect(preview.hasConflicts).toBe(true);
    }

    // Read-only invariant
    expect(botStore.readSoul(bot.id)).toBe("# Existing Local Soul");
    expect(botStore.readAgents(bot.id).exists).toBe(false);
    expect(botStore.readHubBaselineSnapshot(bot.id)).toBeNull();
    expect(botStore.getBot(bot.id)?.hubBinding?.lastSyncedDetailDigest).toBeNull();
  });

  it("omits If-None-Match when local snapshot is missing or symlinked", async () => {
    const bot = seedBot({
      lastSyncedDigest: "sha_bp_v1",
      lastSyncedDetailDigest: "sha_detail_v1",
      lastSyncedAt: "2026-12-21T00:00:00.000Z",
    });
    const botDir = botStore.resolveBotDir(bot.id);
    const outsideFile = path.join(tmpDir, "outside-snapshot.json");
    fs.writeFileSync(outsideFile, "{}", "utf8");
    fs.symlinkSync(outsideFile, path.join(botDir, "hub-baseline-snapshot.json"));
    expect(botStore.readHubBaselineSnapshot(bot.id)).toBeNull();

    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(makeDetailBody()));
    vi.stubGlobal("fetch", fetchMock);

    const preview = await previewBlueprintForBot({
      botId: bot.id,
      botStore,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
    });
    expect(preview.status).toBe("ok");
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers["If-None-Match"]).toBeUndefined();
  });

  it("uses local snapshot for 304 Not Modified preview and updates files/snapshot/audit on apply", async () => {
    const bot = seedBot({ soul: "", agents: "" });
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    // First apply
    fetchMock.mockResolvedValueOnce(jsonResponse(makeDetailBody()));
    const applied = await applyBlueprintForBot({
      botId: bot.id,
      botStore,
      usageLedger,
      actorMemberId: "jerry",
      expectedDetailDigest: "sha_detail_v1",
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      now: () => new Date("2026-12-21T03:00:00.000Z"),
    });
    expect(applied).toMatchObject({
      status: "ok",
      applied: true,
      notModified: false,
      blueprintContentSha256: "sha_bp_v1",
      detailContentSha256: "sha_detail_v1",
      soulUpdated: true,
      agentsUpdated: true,
      syncedAt: "2026-12-21T03:00:00.000Z",
    });

    const afterBot = botStore.getBot(bot.id)!;
    expect(afterBot.hubBinding?.lastSyncedDigest).toBe("sha_bp_v1");
    expect(afterBot.hubBinding?.lastSyncedDetailDigest).toBe("sha_detail_v1");
    expect(afterBot.hubBinding?.lastSyncedAt).toBe("2026-12-21T03:00:00.000Z");
    expect(botStore.readSoul(bot.id)).toBe("# Soul\nBe pragmatic.");
    expect(botStore.readAgents(bot.id).content).toBe("# Agents\nCheck logs first.");

    // Verify protected layers remain untouched
    expect(botStore.readUserOverride(bot.id)).toBe("# Protected User Override\n");
    expect(botStore.readCoreMemory(bot.id).content).toBe("# Protected Memory\n");
    expect(botStore.readArchiveMemory(bot.id, "memory/notes.md")?.content).toBe(
      "# Protected Archive\n",
    );
    expect(botStore.readMemberProfile("jerry").markdown).toBe("# Protected Member Profile\n");

    // Verify audit event is metadata-only
    const audits = usageLedger.queryAuditEvents({ limit: 10, offset: 0 }).events;
    expect(audits[0]?.action).toBe("bot.hub.blueprint_apply");
    expect(JSON.stringify(audits)).not.toContain(FAKE_SECRET);
    expect(JSON.stringify(audits)).not.toContain("Be pragmatic");

    // Subsequent preview receives 304 Not Modified
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 304, headers: { ETag: '"sha_detail_v1"' } }),
    );
    const preview304 = await previewBlueprintForBot({
      botId: bot.id,
      botStore,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
    });
    const sentHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>;
    expect(sentHeaders["If-None-Match"]).toBe('"sha_detail_v1"');
    expect(preview304.status).toBe("ok");
    if (preview304.status === "ok") {
      expect(preview304.notModified).toBe(true);
      expect(preview304.httpStatus).toBe(304);
      expect(preview304.soul.status).toBe("unchanged");
      expect(preview304.agents.status).toBe("unchanged");
    }
  });

  it("rejects stale_preview, merge conflicts, and conflict markers with zero writes", async () => {
    const bot = seedBot({ soul: "# Local Soul", agents: null });
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    // 1. Stale digest
    fetchMock.mockResolvedValueOnce(
      jsonResponse(makeDetailBody({ content_sha256: "sha_detail_v2" })),
    );
    const stale = await applyBlueprintForBot({
      botId: bot.id,
      botStore,
      expectedDetailDigest: "sha_detail_v1",
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
    });
    expect(stale).toEqual({
      status: "stale_preview",
      expectedDetailDigest: "sha_detail_v1",
      actualDetailDigest: "sha_detail_v2",
    });

    // 2. Default merge conflict
    fetchMock.mockResolvedValueOnce(jsonResponse(makeDetailBody()));
    const conflict = await applyBlueprintForBot({
      botId: bot.id,
      botStore,
      expectedDetailDigest: "sha_detail_v1",
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
    });
    expect(conflict.status).toBe("conflict");
    if (conflict.status === "conflict") {
      expect(conflict.reason).toBe("merge_conflict");
    }

    // 3. Resolved markdown containing unresolved conflict markers
    fetchMock.mockResolvedValueOnce(jsonResponse(makeDetailBody()));
    const markerReject = await applyBlueprintForBot({
      botId: bot.id,
      botStore,
      expectedDetailDigest: "sha_detail_v1",
      resolvedSoulMarkdown: "<<<<<<< LOCAL\na\n=======\nb\n>>>>>>> HUB",
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
    });
    expect(markerReject.status).toBe("conflict");
    if (markerReject.status === "conflict") {
      expect(markerReject.reason).toBe("unresolved_conflict_markers");
    }

    expect(botStore.readSoul(bot.id)).toBe("# Local Soul");
    expect(botStore.readAgents(bot.id).exists).toBe(false);
    expect(botStore.readHubBaselineSnapshot(bot.id)).toBeNull();

    // 4. Clean keep_local + use_remote succeeds
    fetchMock.mockResolvedValueOnce(jsonResponse(makeDetailBody()));
    const okApply = await applyBlueprintForBot({
      botId: bot.id,
      botStore,
      expectedDetailDigest: "sha_detail_v1",
      soulStrategy: "keep_local",
      agentsStrategy: "use_remote",
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
    });
    expect(okApply.status).toBe("ok");
    expect(botStore.readSoul(bot.id)).toBe("# Local Soul");
    expect(botStore.readAgents(bot.id).content).toBe("# Agents\nCheck logs first.");
  });

  it("aborts with binding_changed and zero disk writes if detached while fetch is in flight", async () => {
    const bot = seedBot({ soul: "# Original", agents: "" });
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

    const pending = applyBlueprintForBot({
      botId: bot.id,
      botStore,
      expectedDetailDigest: "sha_detail_v1",
      soulStrategy: "use_remote",
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
    });

    botStore.patchBot(bot.id, (current) => ({
      ...current,
      hubBinding: {
        ...current.hubBinding!,
        state: "detached",
      },
    }));

    resolveFetch(jsonResponse(makeDetailBody()));
    const result = await pending;
    expect(result).toEqual({ status: "error", reason: "binding_changed" });
    expect(botStore.readSoul(bot.id)).toBe("# Original");
    expect(botStore.readHubBaselineSnapshot(bot.id)).toBeNull();
  });

  it("maps 401, 403 subcodes, 404 blueprint_not_found vs hub_not_deployed, and network errors safely", async () => {
    const bot = seedBot();
    const cases: Array<{ res: Response; expected: Record<string, unknown> }> = [
      {
        res: jsonResponse({ code: "UNAUTHORIZED" }, 401),
        expected: { status: "unauthorized", httpStatus: 401 },
      },
      {
        res: jsonResponse({ code: "ENV_OWNER_REQUIRED" }, 403),
        expected: { status: "env_owner_required", httpStatus: 403, code: "ENV_OWNER_REQUIRED" },
      },
      {
        res: jsonResponse({ code: "MEMBER_ENV_MISMATCH" }, 403),
        expected: { status: "forbidden", httpStatus: 403, code: "MEMBER_ENV_MISMATCH" },
      },
      {
        res: jsonResponse({ code: "MEMBER_INACTIVE" }, 403),
        expected: { status: "forbidden", httpStatus: 403, code: "MEMBER_INACTIVE" },
      },
      {
        res: jsonResponse({ code: "NOT_FOUND" }, 404),
        expected: { status: "blueprint_not_found", httpStatus: 404, code: "NOT_FOUND" },
      },
      {
        res: jsonResponse({ error: "route missing" }, 404),
        expected: { status: "hub_not_deployed", httpStatus: 404 },
      },
    ];

    for (const tc of cases) {
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async () => tc.res),
      );
      const res = await previewBlueprintForBot({
        botId: bot.id,
        botStore,
        loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      });
      expect(res).toEqual(tc.expected);
      expect(JSON.stringify(res)).not.toContain(FAKE_SECRET);
    }

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => {
        throw new Error(`boom ${FAKE_SECRET}`);
      }),
    );
    const netErr = await previewBlueprintForBot({
      botId: bot.id,
      botStore,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
    });
    expect(netErr).toEqual({ status: "hub_unreachable", reason: "network" });
    expect(JSON.stringify(netErr)).not.toContain(FAKE_SECRET);
  });
});
