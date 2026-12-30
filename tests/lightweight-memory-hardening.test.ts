// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import { applyBlueprintForBot } from "../server/hub-blueprint-sync.js";
import { SecretStore } from "../server/secret-store.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  BOT_SOUL_MAX_BYTES,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const DEFAULT_ROSTER: TeamMemberProfile[] = [
  { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
];

function utf8StringOfBytes(targetBytes: number): string {
  // Use a mix of 3-byte CJK chars and ASCII to verify UTF-8 byte counting (not UTF-16 length).
  const cjkUnits = Math.floor(targetBytes / 3);
  const remainder = targetBytes - cjkUnits * 3;
  return `${"魂".repeat(cjkUnits)}${"a".repeat(remainder)}`;
}

async function openToolsForBot(
  runtime: BotRuntime,
  botId: string,
  agentId: string,
  cwd: string,
  threadId = "thr_mem_hardening",
) {
  const opened = await runtime.handleAgentOpenBefore(
    {
      request: {
        agentId,
        workspaceId: null,
        provider: "antigravity/gemini-4-hydrogen",
        cwd,
        reason: "resume",
        purpose: "interactive",
        title: botId,
        background: false,
        labels: {},
        metadata: {
          [TEAM_COLLAB_BOT_ID_META_KEY]: botId,
          [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: threadId,
        },
        tools: [],
        env: {},
        mcpServers: {},
      },
    },
    { paseo: null, signal: new AbortController().signal } as unknown as PluginHookContext,
  );
  return opened!.tools;
}

describe("lightweight memory hardening", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let usageLedger: UsageLedger;
  let secretStore: SecretStore;
  let runtime: BotRuntime;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-mem-harden-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({ dataDir: tmpDir });
    secretStore = new SecretStore({ dataDir: tmpDir });
    runtime = new BotRuntime({
      botStore,
      memoryStore,
      usageLedger,
      secretStore,
      getHostId: () => "local",
      getRosterMembers: () => DEFAULT_ROSTER,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    memoryStore?.close();
    usageLedger?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedBot(id: string, overrides?: Partial<ReturnType<typeof makeBotDefinition>>) {
    const base = makeBotDefinition({
      id,
      name: `Bot ${id}`,
      ownerMemberId: "alice",
      scope: "personal",
      ...overrides,
    });
    botStore.ensureBotDir(base.id, "# Soul\nBe concise.", "- Keep tests green.");
    botStore.upsertBot(base);
    return base;
  }

  describe("1. automatic weekly daily-memory folding & archival", () => {
    it("folds strictly >7-day daily logs by month, skips <=7-day/invalid/symlink files, and is idempotent", () => {
      const bot = seedBot("fold-bot");
      const nowMs = Date.parse("2026-12-30T01:00:00.000Z");

      // Cross-month expired files (>7 days old)
      botStore.writeArchiveMemory(
        bot.id,
        "memory/daily/2026-11-30.md",
        "# 2026-11-30\n- Nov fact A\n- Keep tests green.",
      );
      botStore.writeArchiveMemory(
        bot.id,
        "memory/daily/2026-12-22.md",
        "# 2026-12-22\n- Dec fact B",
      );
      // Exactly 7 days old -> MUST NOT fold
      botStore.writeArchiveMemory(
        bot.id,
        "memory/daily/2026-12-23.md",
        "# 2026-12-23\n- Boundary day 7",
      );
      // Recent file -> MUST NOT fold
      botStore.writeArchiveMemory(
        bot.id,
        "memory/daily/2026-12-29.md",
        "# 2026-12-29\n- Yesterday",
      );
      // Invalid calendar date & non-date filename -> ignored
      botStore.writeArchiveMemory(
        bot.id,
        "memory/daily/2026-02-30.md",
        "# Invalid\n- Should ignore",
      );
      botStore.writeArchiveMemory(bot.id, "memory/daily/notes.md", "# Notes\n- Should ignore");

      // Symlinked daily file -> skipped without reading target
      const secretFile = path.join(tmpDir, "outside-secret.md");
      fs.writeFileSync(secretFile, "- LEAKED SECRET", "utf8");
      const dailyDir = path.join(botStore.botsRootDir, bot.id, "memory", "daily");
      fs.symlinkSync(secretFile, path.join(dailyDir, "2026-12-01.md"));

      const first = runtime.foldExpiredDailyMemoriesForAllBots({ olderThanDays: 7, nowMs });
      expect(first.botsScanned).toBe(1);
      expect(first.botsFolded).toBe(1);
      expect(first.errors).toEqual([]);
      expect(first.appendedLines).toBe(2);
      expect(first.foldedFiles).toEqual([
        "fold-bot:memory/daily/2026-11-30.md",
        "fold-bot:memory/daily/2026-12-22.md",
      ]);

      // Cross-month files archived separately under their own YYYY-MM topic doc
      const novTopic = botStore.readArchiveMemory(bot.id, "memory/topics/folded-2026-11.md");
      const decTopic = botStore.readArchiveMemory(bot.id, "memory/topics/folded-2026-12.md");
      expect(novTopic?.content).toContain("## 2026-11-30");
      expect(novTopic?.content).toContain("Nov fact A");
      expect(decTopic?.content).toContain("## 2026-12-22");
      expect(decTopic?.content).toContain("Dec fact B");
      expect(decTopic?.content).not.toContain("2026-11-30");
      expect(decTopic?.content).not.toContain("LEAKED SECRET");

      // Expired daily files removed; <=7 day & invalid files retained
      expect(botStore.readArchiveMemory(bot.id, "memory/daily/2026-11-30.md")).toBeNull();
      expect(botStore.readArchiveMemory(bot.id, "memory/daily/2026-12-22.md")).toBeNull();
      expect(botStore.readArchiveMemory(bot.id, "memory/daily/2026-12-23.md")).not.toBeNull();
      expect(botStore.readArchiveMemory(bot.id, "memory/daily/2026-12-29.md")).not.toBeNull();
      expect(botStore.readArchiveMemory(bot.id, "memory/daily/2026-02-30.md")).not.toBeNull();
      expect(botStore.readArchiveMemory(bot.id, "memory/daily/notes.md")).not.toBeNull();

      const coreAfter = botStore.readCoreMemory(bot.id).content;
      expect(coreAfter).toContain("[2026-11-30] Nov fact A");
      expect(coreAfter).toContain("[2026-12-22] Dec fact B");
      expect(coreAfter).not.toContain("Boundary day 7");
      expect(coreAfter).not.toContain("LEAKED SECRET");

      // Second run is a complete no-op
      const second = runtime.foldExpiredDailyMemoriesForAllBots({ olderThanDays: 7, nowMs });
      expect(second.botsFolded).toBe(0);
      expect(second.foldedFiles).toEqual([]);
      expect(second.appendedLines).toBe(0);

      // Re-introducing an already-archived daily file must NOT duplicate topic section or MEMORY.md bullet
      botStore.writeArchiveMemory(
        bot.id,
        "memory/daily/2026-12-22.md",
        "# 2026-12-22\n- Dec fact B",
      );
      const third = runtime.foldExpiredDailyMemoriesForAllBots({ olderThanDays: 7, nowMs });
      expect(third.botsFolded).toBe(1);
      expect(third.appendedLines).toBe(0);
      const decTopicAfter = botStore.readArchiveMemory(
        bot.id,
        "memory/topics/folded-2026-12.md",
      )!.content;
      expect(decTopicAfter.match(/^## 2026-12-22$/gm)).toHaveLength(1);
      const coreThird = botStore.readCoreMemory(bot.id).content;
      expect(coreThird.match(/Dec fact B/g)).toHaveLength(1);
    });

    it("isolates per-bot failures and archives expired daily files even when MEMORY.md would overflow", () => {
      const brokenBot = seedBot("broken-bot");
      const healthyBot = seedBot("healthy-bot", {
        memoryPolicy: {
          mode: "local",
          externalMcpIds: [],
          autoExtractMemory: true,
          coreMemoryMaxBytes: 1024,
        },
      });
      const nowMs = Date.parse("2026-12-30T00:00:00.000Z");

      // Replace broken-bot's memory/daily with a symlink to a directory outside botDir
      const outsideDir = path.join(tmpDir, "outside-daily");
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, "2026-12-01.md"), "- outside", "utf8");
      const brokenMemDir = path.join(botStore.botsRootDir, brokenBot.id, "memory");
      fs.mkdirSync(brokenMemDir, { recursive: true });
      fs.symlinkSync(outsideDir, path.join(brokenMemDir, "daily"));

      // Healthy bot has >1024B expired daily entry -> MEMORY.md append skipped, archive still completes
      botStore.writeArchiveMemory(
        healthyBot.id,
        "memory/daily/2026-12-10.md",
        `# 2026-12-10\n- ${"X".repeat(1200)}`,
      );
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const res = runtime.foldExpiredDailyMemoriesForAllBots({ olderThanDays: 7, nowMs });
      expect(res.botsScanned).toBe(2);
      expect(res.errors).toHaveLength(1);
      expect(res.errors[0]?.botId).toBe("broken-bot");
      expect(res.botsFolded).toBe(1);
      expect(res.coreSkippedOverflow).toBe(1);
      expect(res.appendedLines).toBe(0);
      expect(botStore.readArchiveMemory(healthyBot.id, "memory/daily/2026-12-10.md")).toBeNull();
      expect(
        botStore.readArchiveMemory(healthyBot.id, "memory/topics/folded-2026-12.md")?.content,
      ).toContain("X".repeat(100));
      expect(botStore.readCoreMemory(healthyBot.id).content).toBe("- Keep tests green.");
      expect(warnSpy).toHaveBeenCalled();

      // deleteArchiveMemory refuses symlink without deleting target
      const targetFile = path.join(tmpDir, "keep-me.md");
      fs.writeFileSync(targetFile, "keep", "utf8");
      const healthyTopicDir = path.join(botStore.botsRootDir, healthyBot.id, "memory", "topics");
      fs.mkdirSync(healthyTopicDir, { recursive: true });
      fs.symlinkSync(targetFile, path.join(healthyTopicDir, "link.md"));
      expect(() => botStore.deleteArchiveMemory(healthyBot.id, "memory/topics/link.md")).toThrow(
        /symlink/i,
      );
      expect(fs.existsSync(targetFile)).toBe(true);
    });
  });

  describe("2. SOUL.md write byte-limit validation", () => {
    it("allows <=8192 UTF-8 bytes (including 2655B and exact 8192B multi-byte) and rejects 8193B across all write paths", async () => {
      const bot = seedBot("soul-limit-bot");
      const valid2655 = utf8StringOfBytes(2655);
      const exact8192 = utf8StringOfBytes(BOT_SOUL_MAX_BYTES);
      const over8193 = utf8StringOfBytes(BOT_SOUL_MAX_BYTES + 1);

      expect(Buffer.byteLength(valid2655, "utf8")).toBe(2655);
      expect(Buffer.byteLength(exact8192, "utf8")).toBe(BOT_SOUL_MAX_BYTES);
      expect(exact8192.length).toBeLessThan(BOT_SOUL_MAX_BYTES);
      expect(Buffer.byteLength(over8193, "utf8")).toBe(BOT_SOUL_MAX_BYTES + 1);

      // BotStore.writeSoul accepts 2655B and exact 8192B
      botStore.writeSoul(bot.id, valid2655);
      expect(botStore.readSoul(bot.id)).toBe(valid2655);
      botStore.writeSoul(bot.id, exact8192);
      expect(botStore.readSoul(bot.id)).toBe(exact8192);

      // BotStore.writeSoul rejects 8193B with byte counts in error
      expect(() => botStore.writeSoul(bot.id, over8193)).toThrow(/8193.*8192/);
      expect(botStore.readSoul(bot.id)).toBe(exact8192);

      // BotStore.ensureBotDir rejects oversized initialSoul before creating directory
      const oversizedId = "soul-oversized-init";
      expect(() => botStore.ensureBotDir(oversizedId, over8193)).toThrow(/8193.*8192/);
      expect(fs.existsSync(path.join(botStore.botsRootDir, oversizedId))).toBe(false);

      // BotRuntime.saveBrain validates atomically BEFORE persisting memoryPolicy changes
      const prevPolicy = botStore.getBot(bot.id)!.memoryPolicy;
      expect(() =>
        runtime.saveBrain({
          botId: bot.id,
          actorMemberId: "alice",
          soulMarkdown: over8193,
          memoryPolicy: { ...prevPolicy, coreMemoryMaxBytes: 4096 },
        }),
      ).toThrow(/8193.*8192/);
      expect(botStore.getBot(bot.id)!.memoryPolicy.coreMemoryMaxBytes).toBe(
        prevPolicy.coreMemoryMaxBytes,
      );
      expect(botStore.readSoul(bot.id)).toBe(exact8192);

      // bot_propose_evolution rejects oversized target='soul'
      const tools = await openToolsForBot(runtime, bot.id, "ag_soul", tmpDir);
      const proposeTool = tools.find((t) => t.name === "bot_propose_evolution")!;
      const toolCtx = {
        agent: { id: "ag_soul" },
        signal: new AbortController().signal,
      } as unknown as Parameters<typeof proposeTool.execute>[1];
      const oversizedProposalRes = await proposeTool.execute(
        {
          target: "soul",
          title: "Too big soul",
          rationale: "test",
          proposedMarkdown: over8193,
        },
        toolCtx,
      );
      expect(oversizedProposalRes.isError).toBe(true);
      expect(oversizedProposalRes.text).toMatch(/8193.*8192/);
      expect(memoryStore.listEvolutionProposals(bot.id)).toHaveLength(0);

      // resolveEvolutionProposal rejects oversized editedMarkdown for target='soul'
      const validProposal = memoryStore.createEvolutionProposal({
        proposalId: "evo_soul_edit_over",
        botId: bot.id,
        target: "soul",
        skillId: null,
        targetPath: null,
        title: "Valid proposal",
        rationale: "test",
        proposedMarkdown: valid2655,
        createdAt: "2026-12-30T00:00:00.000Z",
      });
      expect(() =>
        runtime.resolveEvolutionProposal({
          botId: bot.id,
          proposalId: validProposal.proposalId,
          decision: "accept",
          actorMemberId: "alice",
          editedMarkdown: over8193,
          forceConflicted: true,
        }),
      ).toThrow(/8193.*8192/);
      expect(memoryStore.getEvolutionProposal(validProposal.proposalId)?.status).toBe("pending");

      // batchResolveEvolutionProposals rejects oversized stored soul proposal before applying ANY item
      const knowProp = memoryStore.createEvolutionProposal({
        proposalId: "evo_batch_know",
        botId: bot.id,
        target: "knowledge",
        skillId: null,
        targetPath: "knowledge/note.md",
        title: "Clean note",
        rationale: "test",
        proposedMarkdown: "# Note\nSafe.",
        createdAt: "2026-12-30T00:00:01.000Z",
      });
      const overSoulProp = memoryStore.createEvolutionProposal({
        proposalId: "evo_batch_soul_over",
        botId: bot.id,
        target: "soul",
        skillId: null,
        targetPath: null,
        title: "Oversized soul",
        rationale: "test",
        proposedMarkdown: over8193,
        createdAt: "2026-12-30T00:00:02.000Z",
      });
      expect(() =>
        runtime.batchDecideEvolutionProposals({
          items: [
            { proposalId: knowProp.proposalId, botId: bot.id },
            { proposalId: overSoulProp.proposalId, botId: bot.id },
          ],
          decision: "accept",
          actorMemberId: "alice",
          confirmHighRisk: true,
        }),
      ).toThrow(/8193.*8192/);
      expect(memoryStore.getEvolutionProposal(knowProp.proposalId)?.status).toBe("pending");
      expect(botStore.readKnowledgeDoc("bot", "knowledge/note.md", bot.id)).toBeNull();

      // applyBlueprintForBot rejects oversized SOUL.md BEFORE writing AGENTS.md
      const hubBot = seedBot("hub-soul-bot", {
        hubBinding: {
          blueprintId: "bp-1",
          hubUrl: "https://hub.example.test",
          envId: 1,
          envSlug: "prod",
          state: "attached",
          lastSeenDigest: null,
          lastSeenAt: null,
          lastSyncedDigest: null,
          lastSyncedDetailDigest: null,
          lastSyncedAt: null,
        },
      });
      botStore.writeAgents(hubBot.id, "# Local Agents");
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(
          async () =>
            new Response(
              JSON.stringify({
                id: 1,
                slug: "bp-1",
                name: "BP 1",
                role_description: "test",
                updated_at: "2026-12-30T00:00:00.000Z",
                content_sha256: "sha_detail",
                blueprint_content_sha256: "sha_bp",
                style_content_sha256: null,
                soul: over8193,
                agents: "# Remote Agents",
                style: null,
                skills: [],
                knowledge_loadout: {
                  code_graph_ids: [],
                  wiki_ids: [],
                  auto_mount_mcp: false,
                  inject_index_summary: false,
                },
                memory_policy: {
                  capture_mode: "auto",
                  read_scopes: ["team"],
                  write_scope: "private",
                  auto_mount_mcp: false,
                  inject_core_profile: true,
                },
                capability_intent: {},
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
        ),
      );
      await expect(
        applyBlueprintForBot({
          botId: hubBot.id,
          botStore,
          expectedDetailDigest: "sha_detail",
          soulStrategy: "use_remote",
          agentsStrategy: "use_remote",
          loadCredentials: () => ({
            ok: true,
            hub: {
              hubUrl: "https://hub.example.test",
              envId: 1,
              envSlug: "prod",
              envCredential: "cdah_env_test_secret",
            },
          }),
        }),
      ).rejects.toThrow(/8193.*8192/);
      expect(botStore.readAgents(hubBot.id).content).toBe("# Local Agents");
      expect(botStore.readHubBaselineSnapshot(hubBot.id)).toBeNull();
    });
  });

  describe("3. bot_propose_evolution strict parameter validation", () => {
    it("emits additionalProperties: false, rejects targetRelPath/unknown keys, and accepts valid targetPath", async () => {
      const bot = seedBot("evo-strict-bot");
      const tools = await openToolsForBot(runtime, bot.id, "ag_strict", tmpDir);
      const proposeTool = tools.find((t) => t.name === "bot_propose_evolution")!;
      const toolCtx = {
        agent: { id: "ag_strict" },
        signal: new AbortController().signal,
      } as unknown as Parameters<typeof proposeTool.execute>[1];

      // JSON Schema advertises additionalProperties: false
      const jsonSchema = z.toJSONSchema(proposeTool.input) as { additionalProperties?: boolean };
      expect(jsonSchema.additionalProperties).toBe(false);

      // Zod parse rejects targetRelPath with guidance to use targetPath
      const parsedBadAlias = proposeTool.input.safeParse({
        target: "knowledge",
        targetRelPath: "knowledge/env-map.md",
        title: "Env map",
        rationale: "Update map",
        proposedMarkdown: "# Env Map",
      });
      expect(parsedBadAlias.success).toBe(false);
      if (!parsedBadAlias.success) {
        expect(parsedBadAlias.error.issues[0]?.message).toContain("targetRelPath");
        expect(parsedBadAlias.error.issues[0]?.message).toContain("targetPath");
      }

      // Zod parse rejects arbitrary unknown keys
      const parsedUnknown = proposeTool.input.safeParse({
        target: "knowledge",
        targetPath: "knowledge/env-map.md",
        extraFoo: 123,
        title: "Env map",
        rationale: "Update map",
        proposedMarkdown: "# Env Map",
      });
      expect(parsedUnknown.success).toBe(false);
      if (!parsedUnknown.success) {
        expect(parsedUnknown.error.issues[0]?.message).toContain("extraFoo");
      }

      // Direct execute() call also refuses targetRelPath & unknown keys without creating proposals
      const execAlias = await proposeTool.execute(
        {
          target: "knowledge",
          targetRelPath: "knowledge/env-map.md",
          title: "Env map",
          rationale: "Update map",
          proposedMarkdown: "# Env Map",
        },
        toolCtx,
      );
      expect(execAlias.isError).toBe(true);
      expect(execAlias.text).toContain("targetRelPath");
      expect(execAlias.text).toContain("targetPath");
      expect(memoryStore.listEvolutionProposals(bot.id)).toHaveLength(0);

      const execUnknown = await proposeTool.execute(
        {
          target: "knowledge",
          targetPath: "knowledge/env-map.md",
          unexpectedKey: "oops",
          title: "Env map",
          rationale: "Update map",
          proposedMarkdown: "# Env Map",
        },
        toolCtx,
      );
      expect(execUnknown.isError).toBe(true);
      expect(execUnknown.text).toContain("unexpectedKey");
      expect(memoryStore.listEvolutionProposals(bot.id)).toHaveLength(0);

      // Valid targetPath passes both safeParse and execute()
      const validPayload = {
        target: "knowledge" as const,
        targetPath: "knowledge/env-map.md",
        title: "Env map",
        rationale: "Update map",
        proposedMarkdown: "# Env Map\n- host: m4",
      };
      expect(proposeTool.input.safeParse(validPayload).success).toBe(true);
      const okRes = await proposeTool.execute(validPayload, toolCtx);
      expect(okRes.isError).toBeUndefined();
      const created = memoryStore.listEvolutionProposals(bot.id);
      expect(created).toHaveLength(1);
      expect(created[0]?.targetPath).toBe("knowledge/env-map.md");
    });
  });
});
