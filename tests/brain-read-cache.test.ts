// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginRpcContract, SettingsDefinition } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { discoverHostSkills, invalidateHostSkillsCache } from "../server/bot-skills.js";
import { BotStore } from "../server/bot-store.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_BOT_ID_META_KEY,
  teamCollabBotsBrainReadRpc,
  teamCollabBotsKnowledgeSaveRpc,
  teamCollabBotsMarkReadRpc,
  teamCollabBotsMemoryDeleteRpc,
  teamCollabBotsTaskCreateRpc,
  teamCollabBotsTaskUpdateRpc,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function writeSkillFile(dir: string, name: string, description = `Desc for ${name}`): string {
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, "SKILL.md");
  fs.writeFileSync(filePath, `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`);
  return filePath;
}

function countReadFileSyncFor(spy: { mock: { calls: unknown[][] } }, match: string): number {
  return spy.mock.calls.filter((call) => String(call[0]).includes(match)).length;
}

describe("discoverHostSkills TTL and root mtimeMs cache", () => {
  let rootTmp: string;
  let fakeHome: string;
  let skillsRoot: string;
  let trustedRoot: string;

  beforeEach(() => {
    invalidateHostSkillsCache();
    rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-skill-cache-"));
    fakeHome = path.join(rootTmp, "home");
    skillsRoot = path.join(fakeHome, ".agents", "skills");
    trustedRoot = path.join(rootTmp, "external-trusted");
    fs.mkdirSync(skillsRoot, { recursive: true });
    fs.mkdirSync(trustedRoot, { recursive: true });
  });

  afterEach(() => {
    invalidateHostSkillsCache();
    vi.restoreAllMocks();
    vi.useRealTimers();
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });

  it("skips fs.readFileSync on cache hit within 10s TTL and refreshes on expiry, root mtime change, deletion, or manual invalidation", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-29T00:00:00.000Z"));

    writeSkillFile(path.join(skillsRoot, "alpha"), "Alpha Skill");
    // Trusted external symlink (preserves #142 / b77ee56 behavior)
    const externalSkillDir = path.join(trustedRoot, "ext-beta");
    writeSkillFile(externalSkillDir, "Beta External");
    fs.symlinkSync(externalSkillDir, path.join(skillsRoot, "ext-beta"));

    const readSpy = vi.spyOn(fs, "readFileSync");
    const readdirSpy = vi.spyOn(fs, "readdirSync");

    const first = discoverHostSkills([skillsRoot], {
      homeDir: fakeHome,
      trustedRoots: [trustedRoot],
    });
    expect(first.map((s) => s.id)).toEqual(["alpha", "ext-beta"]);
    expect(countReadFileSyncFor(readSpy, "SKILL.md")).toBe(2);
    expect(readdirSpy).toHaveBeenCalledTimes(1);

    // Mutate returned entry/array to prove caller cannot corrupt cache
    first[0]!.name = "CORRUPTED";
    first.push({ id: "fake", name: "Fake", description: "", filePath: "/tmp/fake" });

    // Second call within 10s TTL -> 0 readFileSync, 0 readdirSync
    readSpy.mockClear();
    readdirSpy.mockClear();
    vi.advanceTimersByTime(9_999);
    const second = discoverHostSkills([skillsRoot], {
      homeDir: fakeHome,
      trustedRoots: [trustedRoot],
    });
    expect(second.map((s) => s.id)).toEqual(["alpha", "ext-beta"]);
    expect(second[0]!.name).toBe("Alpha Skill");
    expect(countReadFileSyncFor(readSpy, "SKILL.md")).toBe(0);
    expect(readdirSpy).toHaveBeenCalledTimes(0);

    // Manual invalidation forces re-read within TTL
    invalidateHostSkillsCache();
    const third = discoverHostSkills([skillsRoot], {
      homeDir: fakeHome,
      trustedRoots: [trustedRoot],
    });
    expect(third.map((s) => s.id)).toEqual(["alpha", "ext-beta"]);
    expect(countReadFileSyncFor(readSpy, "SKILL.md")).toBe(2);

    // Root mtimeMs change (adding a new skill dir or updating mtime) misses cache before TTL expires
    readSpy.mockClear();
    writeSkillFile(path.join(skillsRoot, "gamma"), "Gamma Skill");
    const nextRootDate = new Date(Date.now() + 5_000);
    fs.utimesSync(skillsRoot, nextRootDate, nextRootDate);
    const fourth = discoverHostSkills([skillsRoot], {
      homeDir: fakeHome,
      trustedRoots: [trustedRoot],
    });
    expect(fourth.map((s) => s.id)).toEqual(["alpha", "ext-beta", "gamma"]);
    expect(countReadFileSyncFor(readSpy, "SKILL.md")).toBe(3);

    // TTL expiry after 10_000ms forces re-read even with unchanged root mtime
    readSpy.mockClear();
    vi.advanceTimersByTime(10_000);
    const fifth = discoverHostSkills([skillsRoot], {
      homeDir: fakeHome,
      trustedRoots: [trustedRoot],
    });
    expect(fifth.map((s) => s.id)).toEqual(["alpha", "ext-beta", "gamma"]);
    expect(countReadFileSyncFor(readSpy, "SKILL.md")).toBe(3);

    // Root directory deletion returns empty without stale cached entries
    fs.rmSync(skillsRoot, { recursive: true, force: true });
    const afterDelete = discoverHostSkills([skillsRoot], {
      homeDir: fakeHome,
      trustedRoots: [trustedRoot],
    });
    expect(afterDelete).toEqual([]);
  });
});

describe("BotStore archive memory and knowledge (mtimeMs, size) stat caches", () => {
  let tmpDir: string;
  let botStore: BotStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-store-stat-cache-"));
    botStore = new BotStore({ dataDir: tmpDir });
    botStore.upsertBot(
      makeBotDefinition({
        id: "bot-stat",
        name: "Stat Bot",
        scope: "personal",
        ownerMemberId: "jerry",
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("caches listArchiveMemories by (mtimeMs, size), keeps private entries cached, refreshes on change, and prunes deleted files/dirs", () => {
    const memoryDir = path.join(botStore.resolveBotDir("bot-stat"), "memory");
    const sharedDir = path.join(memoryDir, "daily");
    const privDir = path.join(memoryDir, "private", "jerry");
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.mkdirSync(privDir, { recursive: true });

    const sharedFile = path.join(sharedDir, "2026-12-28.md");
    const privFile = path.join(privDir, "note.md");
    fs.writeFileSync(sharedFile, "First shared line\nMore detail");
    fs.writeFileSync(privFile, "Private jerry note");
    const fixedTime = new Date("2026-12-28T10:00:00.000Z");
    fs.utimesSync(sharedFile, fixedTime, fixedTime);
    fs.utimesSync(privFile, fixedTime, fixedTime);

    const readSpy = vi.spyOn(fs, "readFileSync");
    const first = botStore.listArchiveMemories("bot-stat", { includePrivate: true });
    expect(first).toHaveLength(2);
    expect(countReadFileSyncFor(readSpy, "2026-12-28.md")).toBe(1);
    expect(countReadFileSyncFor(readSpy, "note.md")).toBe(1);

    // Mutate returned summary object to ensure cache isolation
    first[0]!.snippet = "MUTATED";

    // Second call skips readFileSync for unchanged files
    readSpy.mockClear();
    const second = botStore.listArchiveMemories("bot-stat", { includePrivate: true });
    expect(second.find((d) => d.relPath.endsWith("2026-12-28.md"))?.snippet).toBe(
      "First shared line",
    );
    expect(countReadFileSyncFor(readSpy, "2026-12-28.md")).toBe(0);
    expect(countReadFileSyncFor(readSpy, "note.md")).toBe(0);

    // Filtering out private docs must NOT evict existing private cache entries
    const publicOnly = botStore.listArchiveMemories("bot-stat", { includePrivate: false });
    expect(publicOnly).toHaveLength(1);
    readSpy.mockClear();
    const withPrivateAgain = botStore.listArchiveMemories("bot-stat", { includePrivate: true });
    expect(withPrivateAgain).toHaveLength(2);
    expect(countReadFileSyncFor(readSpy, "note.md")).toBe(0);

    // Modifying file content invalidates only the changed file
    readSpy.mockClear();
    fs.writeFileSync(sharedFile, "Updated shared line!!");
    const third = botStore.listArchiveMemories("bot-stat", { includePrivate: true });
    expect(third.find((d) => d.relPath.endsWith("2026-12-28.md"))?.snippet).toBe(
      "Updated shared line!!",
    );
    expect(countReadFileSyncFor(readSpy, "2026-12-28.md")).toBe(1);
    expect(countReadFileSyncFor(readSpy, "note.md")).toBe(0);

    // Deleting file & re-creating with IDENTICAL mtimeMs + size must re-read because stale key was pruned
    const prevStat = fs.statSync(sharedFile);
    fs.unlinkSync(sharedFile);
    expect(botStore.listArchiveMemories("bot-stat", { includePrivate: true })).toHaveLength(1);
    readSpy.mockClear();
    fs.writeFileSync(sharedFile, "BRAND_NEW_SAME_SIZE!!"); // same length (21 bytes)
    expect(fs.statSync(sharedFile).size).toBe(prevStat.size);
    fs.utimesSync(sharedFile, prevStat.atime, prevStat.mtime);
    const recreated = botStore.listArchiveMemories("bot-stat", { includePrivate: true });
    expect(recreated.find((d) => d.relPath.endsWith("2026-12-28.md"))?.snippet).toBe(
      "BRAND_NEW_SAME_SIZE!!",
    );
    expect(countReadFileSyncFor(readSpy, "2026-12-28.md")).toBe(1);

    // Removing entire memory directory prunes all remaining cache keys
    fs.rmSync(memoryDir, { recursive: true, force: true });
    expect(botStore.listArchiveMemories("bot-stat", { includePrivate: true })).toEqual([]);
    fs.mkdirSync(privDir, { recursive: true });
    fs.writeFileSync(privFile, "Private jerry note");
    fs.utimesSync(privFile, fixedTime, fixedTime);
    readSpy.mockClear();
    expect(botStore.listArchiveMemories("bot-stat", { includePrivate: true })).toHaveLength(1);
    expect(countReadFileSyncFor(readSpy, "note.md")).toBe(1);
  });

  it("caches listKnowledgeInDir by (mtimeMs, size), refreshes on edit, and prunes stale keys on delete", () => {
    const knowledgeDir = botStore.resolveBotKnowledgeDir("bot-stat");
    fs.mkdirSync(knowledgeDir, { recursive: true });
    const docPath = path.join(knowledgeDir, "runbook.md");
    const initialContent = "---\ntitle: Runbook V1\nwhenToUse: debugging\n---\nBody one.\n";
    fs.writeFileSync(docPath, initialContent);
    const fixedTime = new Date("2026-12-28T11:00:00.000Z");
    fs.utimesSync(docPath, fixedTime, fixedTime);

    const readSpy = vi.spyOn(fs, "readFileSync");
    const first = botStore.listBotKnowledge("bot-stat");
    expect(first).toHaveLength(1);
    expect(first[0]?.title).toBe("Runbook V1");
    expect(countReadFileSyncFor(readSpy, "runbook.md")).toBe(1);

    // Caller mutation must not corrupt cached metadata
    first[0]!.title = "CORRUPTED";

    // Cache hit -> 0 readFileSync
    readSpy.mockClear();
    const second = botStore.listBotKnowledge("bot-stat");
    expect(second[0]?.title).toBe("Runbook V1");
    expect(countReadFileSyncFor(readSpy, "runbook.md")).toBe(0);

    // Delete + recreate with identical (mtimeMs, size) -> must re-read after prune
    const prevStat = fs.statSync(docPath);
    fs.unlinkSync(docPath);
    expect(botStore.listBotKnowledge("bot-stat")).toEqual([]);
    const replacedContent = "---\ntitle: Runbook V2\nwhenToUse: debugging\n---\nBody one.\n";
    expect(Buffer.byteLength(replacedContent, "utf8")).toBe(prevStat.size);
    fs.writeFileSync(docPath, replacedContent);
    fs.utimesSync(docPath, prevStat.atime, prevStat.mtime);
    readSpy.mockClear();
    const third = botStore.listBotKnowledge("bot-stat");
    expect(third[0]?.title).toBe("Runbook V2");
    expect(countReadFileSyncFor(readSpy, "runbook.md")).toBe(1);

    // Modify size -> re-reads immediately
    readSpy.mockClear();
    fs.writeFileSync(docPath, "---\ntitle: Runbook V3 Updated\nwhenToUse: ops\n---\nNew body.\n");
    const fourth = botStore.listBotKnowledge("bot-stat");
    expect(fourth[0]?.title).toBe("Runbook V3 Updated");
    expect(countReadFileSyncFor(readSpy, "runbook.md")).toBe(1);

    // deleteBotDir prunes both archive memory and knowledge stat caches for that bot
    const memDir = path.join(botStore.resolveBotDir("bot-stat"), "memory", "daily");
    const memFile = path.join(memDir, "2026-12-29.md");
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(memFile, "Archive V1");
    fs.utimesSync(memFile, fixedTime, fixedTime);
    const savedDocStat = fs.statSync(docPath);
    expect(botStore.listArchiveMemories("bot-stat")).toHaveLength(1);
    expect(botStore.listBotKnowledge("bot-stat")).toHaveLength(1);

    botStore.deleteBotDir("bot-stat");

    fs.mkdirSync(memDir, { recursive: true });
    fs.mkdirSync(knowledgeDir, { recursive: true });
    fs.writeFileSync(memFile, "Archive V2"); // same length (10 bytes)
    fs.utimesSync(memFile, fixedTime, fixedTime);
    const sameSizeKnowledge = "---\ntitle: Runbook V4 Updated\nwhenToUse: ops\n---\nNew body.\n";
    expect(Buffer.byteLength(sameSizeKnowledge, "utf8")).toBe(savedDocStat.size);
    fs.writeFileSync(docPath, sameSizeKnowledge);
    fs.utimesSync(docPath, savedDocStat.atime, savedDocStat.mtime);
    readSpy.mockClear();
    expect(botStore.listArchiveMemories("bot-stat")[0]?.snippet).toBe("Archive V2");
    expect(botStore.listBotKnowledge("bot-stat")[0]?.title).toBe("Runbook V4 Updated");
    expect(countReadFileSyncFor(readSpy, "2026-12-29.md")).toBe(1);
    expect(countReadFileSyncFor(readSpy, "runbook.md")).toBe(1);
  });
});

function createTestPluginServer() {
  const rpcs = new Map<string, PluginRpcContract>();
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
  const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();

  const server: PluginServerContext = {
    registerSettings(definition: SettingsDefinition) {
      return {
        read: async () => ({
          status: "ready" as const,
          revision: "rev_1",
          values: definition.schema.parse({
            ...DEFAULT_TEAM_COLLAB_SETTINGS,
            members: [
              {
                id: "jerry",
                name: "Jerry",
                email: "jerry@acme.example",
                teams: ["core"],
                enabled: true,
              },
            ],
          }),
        }),
        subscribe: () => () => {},
      };
    },
    handle(
      contract: PluginRpcContract | { name: string },
      handler: (input: unknown, ctx: unknown) => Promise<unknown>,
    ) {
      if ("output" in contract) {
        rpcs.set(contract.name, contract);
        handlers.set(contract.name, handler);
      }
    },
    addHook(name: string, handler: (payload: unknown, ctx: unknown) => unknown) {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
      return () => {};
    },
    on() {
      return () => {};
    },
    before() {
      return () => {};
    },
    notifications: {
      send: () => {},
    },
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
    paseo: null,
  } as unknown as PluginServerContext;

  return { server, rpcs, handlers, hooks };
}

describe("index.server.ts bots.brain_read cache fan-out and narrow invalidation", () => {
  let tmpDir: string;
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    invalidateHostSkillsCache();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-brain-rpc-"));
  });

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
    invalidateHostSkillsCache();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("handles desktop direct + relay reconnect 6-bot burst with 1 agents.list, 0 blocking refresh, and narrow invalidation", async () => {
    const { server, handlers, hooks } = createTestPluginServer();
    const res = contribute(server, { dataDir: tmpDir });
    cleanup = typeof res === "function" ? res : undefined;

    let agentListCalls = 0;
    let blockingRefreshCalls = 0;
    const paseo = {
      host: {
        get: async () => ({ id: "m4-test", label: "M4 Test" }),
      },
      workspaces: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        create: async () => ({ id: "ws_1" }),
      },
      agents: {
        list: async () => {
          agentListCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
        },
        ref: () => ({
          refresh: () => {
            blockingRefreshCalls += 1;
            return new Promise<never>(() => {});
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
      providers: {
        snapshot: async () => ({ entries: [] }),
      },
    };

    const ctx = { paseo };
    const callRpc = (contract: PluginRpcContract, input: unknown) => {
      const handler = handlers.get(contract.name);
      if (!handler) throw new Error(`Missing handler for ${contract.name}`);
      return handler(input, ctx);
    };

    // Create 6 bots and give each a thread missing from agents.list
    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    const botIds = ["br-1", "br-2", "br-3", "br-4", "br-5", "br-6"];
    try {
      for (const botId of botIds) {
        botStore.upsertBot(
          makeBotDefinition({
            id: botId,
            name: `Bot ${botId}`,
            scope: "personal",
            ownerMemberId: "jerry",
            primaryAgentId: `${botId}_ag_0`,
          }),
        );
        memoryStore.upsertThread({
          threadId: `${botId}_thr_0`,
          botId,
          agentId: `${botId}_ag_0`,
          title: "Historical",
          titleSource: "user",
          isPrimary: true,
          createdByMemberId: "jerry",
          createdAt: "2026-12-20T00:00:00.000Z",
          lastActivityAt: "2026-12-20T00:00:00.000Z",
        });
      }
      // Also write an archive memory doc for br-1 so we can verify 0 repeated readFileSync
      const memDir = path.join(botStore.resolveBotDir("br-1"), "memory", "daily");
      fs.mkdirSync(memDir, { recursive: true });
      fs.writeFileSync(path.join(memDir, "2026-12-28.md"), "Cached archive line");
    } finally {
      memoryStore.close();
    }

    const readSpy = vi.spyOn(fs, "readFileSync");

    // Simulate desktop direct + relay reconnect firing 6-bot fan-out concurrently (12 RPCs)
    const burst = await Promise.all([
      ...botIds.map((botId) =>
        callRpc(teamCollabBotsBrainReadRpc, { botId, actorMemberId: "jerry" }),
      ),
      ...botIds.map((botId) =>
        callRpc(teamCollabBotsBrainReadRpc, { botId, actorMemberId: "jerry" }),
      ),
    ]);
    expect(burst).toHaveLength(12);
    expect(agentListCalls).toBe(1);
    expect(blockingRefreshCalls).toBeLessThanOrEqual(6 * 3);

    // Immediate repeated read hits bots.brain_read cache -> same ref, 0 new agents.list, 0 archive readFileSync
    readSpy.mockClear();
    const cachedBeforeUnrelated = await callRpc(teamCollabBotsBrainReadRpc, {
      botId: "br-1",
      actorMemberId: "jerry",
    });
    expect(cachedBeforeUnrelated).toBe(burst[0]);
    expect(agentListCalls).toBe(1);
    expect(countReadFileSyncFor(readSpy, "2026-12-28.md")).toBe(0);

    // Unrelated task create/update MUST NOT invalidate bots.brain_read
    const createdTask = (await callRpc(teamCollabBotsTaskCreateRpc, {
      title: "Unrelated task",
      ownerBotId: "br-1",
      actorMemberId: "jerry",
    })) as { task: { taskId: string } };
    await callRpc(teamCollabBotsTaskUpdateRpc, {
      taskId: createdTask.task.taskId,
      title: "Unrelated task updated",
      actorMemberId: "jerry",
    });

    // Unrelated human agent.permission.before MUST NOT invalidate bots.brain_read
    const permHooks = hooks.get("agent.permission.before") ?? [];
    for (const hook of permHooks) {
      await hook(
        {
          agent: { id: "human-ag-1", metadata: {} },
          request: { id: "perm-1", name: "Bash", actions: [] },
        },
        ctx,
      );
    }

    // Confirm br-1 still hits bots.brain_read cache (same object reference, no new agents.list)
    const afterUnrelated = await callRpc(teamCollabBotsBrainReadRpc, {
      botId: "br-1",
      actorMemberId: "jerry",
    });
    expect(afterUnrelated).toBe(cachedBeforeUnrelated);
    expect(agentListCalls).toBe(1);

    // bots.mark_read DOES affect threads[i].unread -> MUST invalidate bots.brain_read
    await callRpc(teamCollabBotsMarkReadRpc, { botId: "br-1", actorMemberId: "jerry" });
    const afterMarkRead = await callRpc(teamCollabBotsBrainReadRpc, {
      botId: "br-1",
      actorMemberId: "jerry",
    });
    expect(afterMarkRead).not.toBe(cachedBeforeUnrelated);
    // After bots.mark_read, brain_read recomputed; verify with knowledge_save & memory_delete as well
    readSpy.mockClear();
    await callRpc(teamCollabBotsKnowledgeSaveRpc, {
      scope: "bot",
      scopeId: "br-1",
      relPath: "knowledge/cache-test.md",
      title: "Cache Test",
      whenToUse: "testing",
      content: "body",
      actorMemberId: "jerry",
    });
    const brainAfterKnowledge = (await callRpc(teamCollabBotsBrainReadRpc, {
      botId: "br-1",
      actorMemberId: "jerry",
    })) as { knowledgeDocs: Array<{ relPath: string }> };
    expect(brainAfterKnowledge.knowledgeDocs.map((d) => d.relPath)).toContain(
      "knowledge/cache-test.md",
    );

    // bots.memory_delete invalidates bots.brain_read
    await callRpc(teamCollabBotsMemoryDeleteRpc, {
      botId: "br-1",
      relPath: "memory/daily/2026-12-28.md",
      actorMemberId: "jerry",
    });
    const brainAfterDelete = (await callRpc(teamCollabBotsBrainReadRpc, {
      botId: "br-1",
      actorMemberId: "jerry",
    })) as { memoryDocs: Array<{ relPath: string }> };
    expect(brainAfterDelete.memoryDocs).toEqual([]);

    // Managed bot permission hook invalidates bots.brain_read (assert via reference identity)
    const cachedBrainRef = await callRpc(teamCollabBotsBrainReadRpc, {
      botId: "br-1",
      actorMemberId: "jerry",
    });
    const sameRefOnHit = await callRpc(teamCollabBotsBrainReadRpc, {
      botId: "br-1",
      actorMemberId: "jerry",
    });
    expect(sameRefOnHit).toBe(cachedBrainRef);

    for (const hook of permHooks) {
      await hook(
        {
          agent: { id: "br-1_ag_0", metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "br-1" } },
          request: { id: "perm-2", name: "Bash", actions: [] },
        },
        ctx,
      );
    }
    const freshAfterManagedPerm = await callRpc(teamCollabBotsBrainReadRpc, {
      botId: "br-1",
      actorMemberId: "jerry",
    });
    expect(freshAfterManagedPerm).not.toBe(cachedBrainRef);
  });
});
