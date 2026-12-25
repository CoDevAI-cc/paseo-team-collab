// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeEvolutionContentSha256 } from "../server/bot-evolution-targets.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import { SecretStore } from "../server/secret-store.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
  TEAM_COLLAB_TASK_ID_META_KEY,
  teamCollabBotsEvolutionBatchDecideRpc,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const DEFAULT_ROSTER: TeamMemberProfile[] = [
  { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
  { id: "bob", name: "Bob", email: "bob@acme.example", teams: ["core"], enabled: true },
  { id: "carol", name: "Carol", email: "carol@acme.example", teams: ["ops"], enabled: true },
];

async function openToolsForBot(
  runtime: BotRuntime,
  botId: string,
  agentId: string,
  cwd: string,
  opts?: { threadId?: string; taskId?: string },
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
        labels: opts?.taskId ? { [TEAM_COLLAB_TASK_ID_META_KEY]: opts.taskId } : {},
        metadata: {
          [TEAM_COLLAB_BOT_ID_META_KEY]: botId,
          ...(opts?.threadId ? { [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: opts.threadId } : {}),
          ...(opts?.taskId ? { [TEAM_COLLAB_TASK_ID_META_KEY]: opts.taskId } : {}),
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

describe("evolution review productization (PR-3a)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-evo-pr3a-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("1 & 2. migrates v14 -> v15 idempotently with index/columns and marks NULL-baseline legacy rows as unverified", () => {
    const store = new BotStore({ dataDir: tmpDir });
    fs.mkdirSync(store.botsRootDir, { recursive: true });
    const dbPath = path.join(store.botsRootDir, "bots.sqlite");
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE bot_threads (
        thread_id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        title TEXT NOT NULL,
        is_primary INTEGER NOT NULL DEFAULT 0,
        created_by_member_id TEXT,
        created_at TEXT NOT NULL,
        last_activity_at TEXT NOT NULL
      );
      CREATE TABLE bot_evolution_proposals (
        proposal_id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        target TEXT NOT NULL,
        skill_id TEXT,
        target_path TEXT,
        title TEXT NOT NULL,
        rationale TEXT NOT NULL,
        proposed_markdown TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        decision_note TEXT,
        decided_by_member_id TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      INSERT INTO bot_evolution_proposals (
        proposal_id, bot_id, target, skill_id, target_path, title, rationale, proposed_markdown,
        status, created_at
      ) VALUES (
        'evo_legacy_v14', 'bot-legacy', 'knowledge', NULL, 'knowledge/legacy.md',
        'Legacy Proposal', 'Old v14 row', '# Legacy', 'pending', '2026-12-01T00:00:00.000Z'
      );
      PRAGMA user_version = 14;
    `);
    legacyDb.close();

    store.upsertBot(
      makeBotDefinition({
        id: "bot-legacy",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
      }),
    );

    const mem1 = new BotMemoryStore(store);
    const check1 = new DatabaseSync(dbPath);
    expect(
      (check1.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
    ).toBe(16);

    const evoCols = (
      check1.prepare(`PRAGMA table_info(bot_evolution_proposals)`).all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(evoCols).toEqual(
      expect.arrayContaining([
        "target_path",
        "base_content_sha256",
        "base_existed",
        "source_thread_id",
        "source_task_id",
        "source_agent_id",
        "pre_apply_markdown",
        "pre_apply_existed",
        "applied_content_sha256",
        "rolled_back_at",
        "rolled_back_by_member_id",
      ]),
    );
    const indexes = (
      check1.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{
        name: string;
      }>
    ).map((i) => i.name);
    expect(indexes).toContain("idx_bot_evolution_status_decided");
    check1.close();

    // Legacy NULL-baseline row maps to conflictState = "unverified"
    const legacyRow = mem1.getEvolutionProposal("evo_legacy_v14");
    expect(legacyRow?.conflictState).toBe("unverified");

    const secretStore = new SecretStore({ dataDir: tmpDir });
    const runtime = new BotRuntime({
      botStore: store,
      memoryStore: mem1,
      secretStore,
      getHostId: () => "test-host",
      getRosterMembers: () => DEFAULT_ROSTER,
    });
    const pendingList = runtime.listPendingEvolutionProposals({ actorMemberId: "alice" });
    expect(pendingList.items.find((i) => i.proposalId === "evo_legacy_v14")?.conflictState).toBe(
      "unverified",
    );
    const brain = runtime.readBrain({ botId: "bot-legacy", actorMemberId: "alice" });
    expect(
      brain.evolutionProposals.find((p) => p.proposalId === "evo_legacy_v14")?.conflictState,
    ).toBe("unverified");

    mem1.close();

    // Second open is strictly idempotent
    const mem2 = new BotMemoryStore(store);
    const check2 = new DatabaseSync(dbPath);
    expect(
      (check2.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version,
    ).toBe(16);
    expect(mem2.getEvolutionProposal("evo_legacy_v14")?.title).toBe("Legacy Proposal");
    check2.close();
    mem2.close();
  });

  it("3. detects baseline conflicts, blocks silent CAS overwrites, supports manual merge & supersede", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const usageLedger = new UsageLedger({ dataDir: tmpDir });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      usageLedger,
      getHostId: () => "test-host",
      getRosterMembers: () => DEFAULT_ROSTER,
    });

    const bot = botStore.upsertBot(
      makeBotDefinition({
        id: "bot-cas",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
        primaryAgentId: "ag_cas",
      }),
    );
    memoryStore.upsertThread({
      threadId: "thr_cas",
      botId: bot.id,
      agentId: "ag_cas",
      title: "CAS Thread",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-24T00:00:00.000Z",
      lastActivityAt: "2026-12-24T00:00:00.000Z",
    });

    botStore.writeSoul(bot.id, "# Soul v1\nOriginal rules.");
    const tools = await openToolsForBot(runtime, bot.id, "ag_cas", tmpDir, {
      threadId: "thr_cas",
      taskId: "tsk_cas_1",
    });
    const proposeTool = tools.find((t) => t.name === "bot_propose_evolution")!;
    const toolCtx = {
      agent: {
        id: "ag_cas",
        metadata: {
          [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_cas",
          [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_cas_1",
        },
      },
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof proposeTool.execute>[1];

    const res1 = await proposeTool.execute(
      {
        target: "soul",
        title: "Soul v2",
        rationale: "Add safety check",
        proposedMarkdown: "# Soul v2\nProposed rules.",
      },
      toolCtx,
    );
    expect(res1.isError).toBeUndefined();
    const p1 = (res1.structuredContent as { proposal: { proposalId: string } }).proposal;
    const stored1 = memoryStore.getEvolutionProposal(p1.proposalId)!;
    expect(stored1.baseExisted).toBe(true);
    expect(stored1.baseContentSha256).toBe(
      computeEvolutionContentSha256("# Soul v1\nOriginal rules."),
    );
    expect(stored1.sourceThreadId).toBe("thr_cas");
    expect(stored1.sourceTaskId).toBe("tsk_cas_1");
    expect(stored1.sourceAgentId).toBe("ag_cas");

    // Clean state initially
    expect(
      runtime.listPendingEvolutionProposals({ actorMemberId: "alice" }).items[0]?.conflictState,
    ).toBe("clean");

    // External concurrent edit on disk
    const diskEdit1 = "# Soul v1.5\nHuman edited directly.";
    botStore.writeSoul(bot.id, diskEdit1);
    const diskSha1 = computeEvolutionContentSha256(diskEdit1);

    const pendingAfterEdit = runtime.listPendingEvolutionProposals({ actorMemberId: "alice" });
    expect(pendingAfterEdit.items[0]?.conflictState).toBe("conflicted");
    expect(pendingAfterEdit.items[0]?.currentContentSha256).toBe(diskSha1);

    // Silent accept must be blocked with structured conflict
    const blockedAccept = runtime.resolveEvolutionProposal({
      botId: bot.id,
      proposalId: p1.proposalId,
      actorMemberId: "alice",
      decision: "accept",
    });
    expect(blockedAccept.ok).toBe(false);
    expect(blockedAccept.conflict).toMatchObject({
      proposalId: p1.proposalId,
      botId: bot.id,
      relPath: "SOUL.md",
      reason: "baseline_mismatch",
      currentExisted: true,
      currentSha256: diskSha1,
      currentMarkdown: diskEdit1,
    });
    expect(botStore.readSoul(bot.id)).toBe(diskEdit1);
    expect(memoryStore.getEvolutionProposal(p1.proposalId)?.status).toBe("pending");

    // Stale expectedCurrentSha256 is also blocked even with editedMarkdown
    const staleMerge = runtime.resolveEvolutionProposal({
      botId: bot.id,
      proposalId: p1.proposalId,
      actorMemberId: "alice",
      decision: "accept",
      editedMarkdown: "# Merged stale",
      expectedCurrentSha256: "0000deadbeef",
    });
    expect(staleMerge.ok).toBe(false);
    expect(botStore.readSoul(bot.id)).toBe(diskEdit1);

    // Manual merge with matching expectedCurrentSha256 succeeds
    const mergedContent = "# Soul Merged\nHuman + Bot rules.";
    const mergedRes = runtime.resolveEvolutionProposal({
      botId: bot.id,
      proposalId: p1.proposalId,
      actorMemberId: "alice",
      decision: "accept",
      editedMarkdown: mergedContent,
      expectedCurrentSha256: diskSha1,
      decisionNote: "Merged manually",
    });
    expect(mergedRes.ok).toBe(true);
    expect(mergedRes.proposal.status).toBe("accepted");
    expect(mergedRes.proposal.preApplyMarkdown).toBe(diskEdit1);
    expect(mergedRes.proposal.preApplyExisted).toBe(true);
    expect(mergedRes.proposal.appliedContentSha256).toBe(
      computeEvolutionContentSha256(mergedContent),
    );
    expect(botStore.readSoul(bot.id)).toBe(mergedContent);

    // Supersede closes pending proposal without touching disk
    const res2 = await proposeTool.execute(
      {
        target: "knowledge",
        targetPath: "knowledge/new-note.md",
        title: "New Note",
        rationale: "New doc",
        proposedMarkdown: "# New Note",
      },
      toolCtx,
    );
    const p2Id = (res2.structuredContent as { proposal: { proposalId: string } }).proposal
      .proposalId;
    expect(memoryStore.getEvolutionProposal(p2Id)?.baseExisted).toBe(false);
    expect(memoryStore.getEvolutionProposal(p2Id)?.baseContentSha256).toBe("");

    const superseded = runtime.resolveEvolutionProposal({
      botId: bot.id,
      proposalId: p2Id,
      actorMemberId: "alice",
      decision: "supersede",
      decisionNote: "Replaced by manual runbook",
    });
    expect(superseded.ok).toBe(true);
    expect(superseded.proposal.status).toBe("superseded");
    expect(botStore.readKnowledgeDoc("bot", "knowledge/new-note.md", bot.id)).toBeNull();

    // Single-item resolve without forceConflicted blocks conflict, while forceConflicted: true allows explicit overwrite
    botStore.writeAgents(bot.id, "# Agents v1");
    const agentsProp = memoryStore.createEvolutionProposal({
      proposalId: "evo_agents_force",
      botId: bot.id,
      target: "agents",
      skillId: null,
      targetPath: null,
      title: "Agents v2",
      rationale: "Update agents",
      proposedMarkdown: "# Agents v2",
      createdAt: "2026-12-24T00:10:00.000Z",
      baseExisted: true,
      baseContentSha256: computeEvolutionContentSha256("# Agents v1"),
    });
    botStore.writeAgents(bot.id, "# Agents v1.5");
    const blockedNoForce = runtime.resolveEvolutionProposal({
      botId: bot.id,
      proposalId: agentsProp.proposalId,
      actorMemberId: "alice",
      decision: "accept",
    });
    expect(blockedNoForce.ok).toBe(false);
    expect(blockedNoForce.conflict?.reason).toBe("baseline_mismatch");
    expect(botStore.readAgents(bot.id).content).toBe("# Agents v1.5");

    const allowedWithForce = runtime.resolveEvolutionProposal({
      botId: bot.id,
      proposalId: agentsProp.proposalId,
      actorMemberId: "alice",
      decision: "accept",
      forceConflicted: true,
      decisionNote: "Explicitly force overwrite",
    });
    expect(allowedWithForce.ok).toBe(true);
    expect(allowedWithForce.proposal.status).toBe("accepted");
    expect(botStore.readAgents(bot.id).content).toBe("# Agents v2");

    memoryStore.close();
    usageLedger.close();
  });

  it("4 & 5. supports cross-bot batch decide (low-risk accept, confirmHighRisk gate, idempotent reject anti-preferences, supersede)", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const usageLedger = new UsageLedger({ dataDir: tmpDir });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      usageLedger,
      getHostId: () => "test-host",
      getRosterMembers: () => DEFAULT_ROSTER,
    });

    const botA = botStore.upsertBot(
      makeBotDefinition({
        id: "bot-batch-a",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
      }),
    );
    const botB = botStore.upsertBot(
      makeBotDefinition({
        id: "bot-batch-b",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
      }),
    );

    const kA = memoryStore.createEvolutionProposal({
      proposalId: "evo_ka",
      botId: botA.id,
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/a.md",
      title: "Doc A",
      rationale: "Need A",
      proposedMarkdown: "# Doc A",
      createdAt: "2026-12-24T01:00:00.000Z",
      baseExisted: false,
      baseContentSha256: "",
    });
    const kB = memoryStore.createEvolutionProposal({
      proposalId: "evo_kb",
      botId: botB.id,
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/b.md",
      title: "Doc B",
      rationale: "Need B",
      proposedMarkdown: "# Doc B",
      createdAt: "2026-12-24T01:01:00.000Z",
      baseExisted: false,
      baseContentSha256: "",
    });

    // Cross-bot low-risk knowledge batch accept works without confirmHighRisk
    const lowBatch = runtime.batchDecideEvolutionProposals({
      actorMemberId: "alice",
      decision: "accept",
      decisionNote: "Batch low-risk OK",
      items: [
        { botId: botA.id, proposalId: kA.proposalId },
        { botId: botB.id, proposalId: kB.proposalId },
      ],
    });
    expect(lowBatch.ok).toBe(true);
    expect(lowBatch.decided).toHaveLength(2);
    expect(botStore.readKnowledgeDoc("bot", "knowledge/a.md", botA.id)?.content).toBe("# Doc A");
    expect(botStore.readKnowledgeDoc("bot", "knowledge/b.md", botB.id)?.content).toBe("# Doc B");

    // High-risk batch accept without confirmHighRisk: true must be rejected atomically
    const skillA = memoryStore.createEvolutionProposal({
      proposalId: "evo_skill_a",
      botId: botA.id,
      target: "private_skill",
      skillId: "deploy-flow",
      targetPath: "SKILL.md",
      title: "Deploy Skill",
      rationale: "SOP",
      proposedMarkdown: "# Deploy Flow",
      createdAt: "2026-12-24T01:02:00.000Z",
      baseExisted: false,
      baseContentSha256: "",
    });
    botStore.writeSoul(botB.id, "# Soul B Initial");
    const soulB = memoryStore.createEvolutionProposal({
      proposalId: "evo_soul_b",
      botId: botB.id,
      target: "soul",
      skillId: null,
      targetPath: null,
      title: "Soul Update",
      rationale: "Identity",
      proposedMarkdown: "# Soul B",
      createdAt: "2026-12-24T01:03:00.000Z",
      baseExisted: true,
      baseContentSha256: computeEvolutionContentSha256("# Soul B Initial"),
    });
    const kA2 = memoryStore.createEvolutionProposal({
      proposalId: "evo_ka2",
      botId: botA.id,
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/a2.md",
      title: "Doc A2",
      rationale: "Need A2",
      proposedMarkdown: "# Doc A2",
      createdAt: "2026-12-24T01:04:00.000Z",
      baseExisted: false,
      baseContentSha256: "",
    });

    expect(() =>
      runtime.batchDecideEvolutionProposals({
        actorMemberId: "alice",
        decision: "accept",
        items: [
          { botId: botA.id, proposalId: kA2.proposalId },
          { botId: botA.id, proposalId: skillA.proposalId },
          { botId: botB.id, proposalId: soulB.proposalId },
        ],
      }),
    ).toThrow(/confirmHighRisk/i);
    // Zero partial mutations
    expect(botStore.readKnowledgeDoc("bot", "knowledge/a2.md", botA.id)).toBeNull();
    expect(memoryStore.getEvolutionProposal(kA2.proposalId)?.status).toBe("pending");

    // With confirmHighRisk: true, all 3 succeed atomically
    const highBatch = runtime.batchDecideEvolutionProposals({
      actorMemberId: "alice",
      decision: "accept",
      confirmHighRisk: true,
      items: [
        { botId: botA.id, proposalId: kA2.proposalId },
        { botId: botA.id, proposalId: skillA.proposalId },
        { botId: botB.id, proposalId: soulB.proposalId },
      ],
    });
    expect(highBatch.ok).toBe(true);
    expect(highBatch.decided).toHaveLength(3);
    expect(botStore.readPrivateSkill(botA.id, "deploy-flow")).toBe("# Deploy Flow");
    expect(botStore.readSoul(botB.id)).toBe("# Soul B");

    // Cross-bot batch reject writes anti-preferences.md on each bot (and is idempotent)
    const rejA = memoryStore.createEvolutionProposal({
      proposalId: "evo_rej_a",
      botId: botA.id,
      target: "agents",
      skillId: null,
      targetPath: null,
      title: "Too Verbose A",
      rationale: "test",
      proposedMarkdown: "# Verbose",
      createdAt: "2026-12-24T01:05:00.000Z",
    });
    const rejB = memoryStore.createEvolutionProposal({
      proposalId: "evo_rej_b",
      botId: botB.id,
      target: "user_override",
      skillId: null,
      targetPath: null,
      title: "Too Verbose B",
      rationale: "test",
      proposedMarkdown: "# Verbose B",
      createdAt: "2026-12-24T01:06:00.000Z",
    });
    const rejBatch = runtime.batchDecideEvolutionProposals({
      actorMemberId: "alice",
      decision: "reject",
      decisionNote: "Keep responses concise",
      items: [
        { botId: botA.id, proposalId: rejA.proposalId },
        { botId: botB.id, proposalId: rejB.proposalId },
      ],
    });
    expect(rejBatch.ok).toBe(true);
    expect(rejBatch.decided.every((d) => d.status === "rejected")).toBe(true);
    expect(botStore.readArchiveMemory(botA.id, "memory/anti-preferences.md")?.content).toContain(
      'Avoid agents proposal "Too Verbose A" — reason: Keep responses concise',
    );
    expect(botStore.readArchiveMemory(botB.id, "memory/anti-preferences.md")?.content).toContain(
      'Avoid user_override proposal "Too Verbose B" — reason: Keep responses concise',
    );

    // Calling appendEvolutionAntiPreference again does not duplicate the entry
    const dupAppend = memoryStore.appendEvolutionAntiPreference(
      botA.id,
      "agents",
      "Too Verbose A",
      "Keep responses concise",
      "2026-12-24",
    );
    expect(dupAppend.appended).toBe(false);

    // Cross-bot batch supersede
    const supA = memoryStore.createEvolutionProposal({
      proposalId: "evo_sup_a",
      botId: botA.id,
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/sup.md",
      title: "Superseded A",
      rationale: "old",
      proposedMarkdown: "# Old",
      createdAt: "2026-12-24T01:07:00.000Z",
    });
    const supRes = runtime.batchDecideEvolutionProposals({
      actorMemberId: "alice",
      decision: "supersede",
      decisionNote: "Obsolete",
      items: [{ botId: botA.id, proposalId: supA.proposalId }],
    });
    expect(supRes.ok).toBe(true);
    expect(supRes.decided[0]?.status).toBe("superseded");

    // Batch decide never bypasses conflicts (no forceConflicted on schema or runtime)
    const parsedBatchInput = teamCollabBotsEvolutionBatchDecideRpc.input.parse({
      actorMemberId: "alice",
      decision: "accept",
      forceConflicted: true,
      items: [{ botId: botA.id, proposalId: "evo_any" }],
    });
    expect("forceConflicted" in parsedBatchInput).toBe(false);

    botStore.writeKnowledgeDoc("bot", "knowledge/conflict-batch.md", "# Base Batch", botA.id);
    const conflictBatchProp = memoryStore.createEvolutionProposal({
      proposalId: "evo_batch_conflict",
      botId: botA.id,
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/conflict-batch.md",
      title: "Conflict Batch Doc",
      rationale: "test",
      proposedMarkdown: "# Bot Batch Override",
      createdAt: "2026-12-24T01:08:00.000Z",
      baseExisted: true,
      baseContentSha256: computeEvolutionContentSha256("# Base Batch"),
    });
    const cleanBatchProp = memoryStore.createEvolutionProposal({
      proposalId: "evo_batch_clean_pair",
      botId: botB.id,
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/clean-pair.md",
      title: "Clean Pair Doc",
      rationale: "test",
      proposedMarkdown: "# Clean Pair",
      createdAt: "2026-12-24T01:09:00.000Z",
      baseExisted: false,
      baseContentSha256: "",
    });
    // Modify disk file after proposal creation
    botStore.writeKnowledgeDoc(
      "bot",
      "knowledge/conflict-batch.md",
      "# Human Edited Batch",
      botA.id,
    );

    const conflictBatchRes = runtime.batchDecideEvolutionProposals({
      actorMemberId: "alice",
      decision: "accept",
      items: [
        { botId: botA.id, proposalId: conflictBatchProp.proposalId },
        { botId: botB.id, proposalId: cleanBatchProp.proposalId },
      ],
    });
    expect(conflictBatchRes.ok).toBe(false);
    expect(conflictBatchRes.decided).toEqual([]);
    expect(conflictBatchRes.conflicts).toHaveLength(1);
    expect(conflictBatchRes.conflicts[0]).toMatchObject({
      proposalId: conflictBatchProp.proposalId,
      botId: botA.id,
      reason: "baseline_mismatch",
      currentMarkdown: "# Human Edited Batch",
    });
    // Atomic abort: clean sibling was not written either
    expect(botStore.readKnowledgeDoc("bot", "knowledge/clean-pair.md", botB.id)).toBeNull();
    expect(memoryStore.getEvolutionProposal(cleanBatchProp.proposalId)?.status).toBe("pending");
    expect(memoryStore.getEvolutionProposal(conflictBatchProp.proposalId)?.status).toBe("pending");

    memoryStore.close();
    usageLedger.close();
  });

  it("6. enforces personal bot owner-only approval/reject/supersede/rollback for member-scoped knowledge", () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "test-host",
      getRosterMembers: () => DEFAULT_ROSTER,
    });

    const personalAlice = botStore.upsertBot(
      makeBotDefinition({
        id: "alice-personal-evo",
        scope: "personal",
        ownerMemberId: "alice",
      }),
    );
    // Forged team bot with member knowledge proposal
    const teamBot = botStore.upsertBot(
      makeBotDefinition({
        id: "core-team-evo",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
        maintainerMemberIds: ["bob"],
      }),
    );

    const memProp = memoryStore.createEvolutionProposal({
      proposalId: "evo_mem_owner_1",
      botId: personalAlice.id,
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/members/alice/my-rule.md",
      title: "Alice Member Rule",
      rationale: "personal",
      proposedMarkdown: "# Alice Rule",
      createdAt: "2026-12-24T02:00:00.000Z",
      baseExisted: false,
      baseContentSha256: "",
    });
    const teamForgedProp = memoryStore.createEvolutionProposal({
      proposalId: "evo_team_forged_mem",
      botId: teamBot.id,
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/members/alice/forged.md",
      title: "Forged Team Member",
      rationale: "forged",
      proposedMarkdown: "# Forged",
      createdAt: "2026-12-24T02:01:00.000Z",
      baseExisted: false,
      baseContentSha256: "",
    });

    // Non-owner Bob blocked on resolve (accept/reject/supersede), batchDecide, and forged team bot
    for (const decision of ["accept", "reject", "supersede"] as const) {
      expect(() =>
        runtime.resolveEvolutionProposal({
          botId: personalAlice.id,
          proposalId: memProp.proposalId,
          actorMemberId: "bob",
          decision,
        }),
      ).toThrow(/Permission denied/i);
      expect(() =>
        runtime.batchDecideEvolutionProposals({
          actorMemberId: "bob",
          decision,
          items: [{ botId: personalAlice.id, proposalId: memProp.proposalId }],
        }),
      ).toThrow(/Permission denied/i);
    }

    // Even Alice cannot approve a forged member-scoped proposal on a team bot
    expect(() =>
      runtime.resolveEvolutionProposal({
        botId: teamBot.id,
        proposalId: teamForgedProp.proposalId,
        actorMemberId: "alice",
        decision: "accept",
      }),
    ).toThrow(/Permission denied/i);

    // Owner Alice succeeds on personal bot
    const accepted = runtime.resolveEvolutionProposal({
      botId: personalAlice.id,
      proposalId: memProp.proposalId,
      actorMemberId: "alice",
      decision: "accept",
    });
    expect(accepted.ok).toBe(true);

    // Non-owner Bob cannot rollback Alice's accepted member proposal
    expect(() =>
      runtime.rollbackEvolutionProposal({
        botId: personalAlice.id,
        proposalId: memProp.proposalId,
        actorMemberId: "bob",
      }),
    ).toThrow(/Permission denied/i);

    memoryStore.close();
  });

  it("7. queries decision history across bots and performs SQLite snapshot CAS rollback + audit logging", () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const usageLedger = new UsageLedger({ dataDir: tmpDir });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      usageLedger,
      getHostId: () => "test-host",
      getRosterMembers: () => DEFAULT_ROSTER,
    });

    const bot1 = botStore.upsertBot(
      makeBotDefinition({
        id: "bot-hist-1",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
      }),
    );
    const bot2 = botStore.upsertBot(
      makeBotDefinition({
        id: "bot-hist-2",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
      }),
    );

    // Existing file rollback (pre_apply_existed = 1)
    botStore.writeSoul(bot1.id, "# Soul Original");
    const pExisting = memoryStore.createEvolutionProposal({
      proposalId: "evo_hist_existing",
      botId: bot1.id,
      target: "soul",
      skillId: null,
      targetPath: null,
      title: "Update Soul",
      rationale: "Refine",
      proposedMarkdown: "# Soul Evolved",
      createdAt: "2026-12-24T03:00:00.000Z",
      baseExisted: true,
      baseContentSha256: computeEvolutionContentSha256("# Soul Original"),
    });
    runtime.resolveEvolutionProposal({
      botId: bot1.id,
      proposalId: pExisting.proposalId,
      actorMemberId: "alice",
      decision: "accept",
    });
    expect(botStore.readSoul(bot1.id)).toBe("# Soul Evolved");

    // Non-existent file rollback (pre_apply_existed = 0)
    const pNew = memoryStore.createEvolutionProposal({
      proposalId: "evo_hist_new",
      botId: bot2.id,
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/temp-doc.md",
      title: "Temp Doc",
      rationale: "New",
      proposedMarkdown: "# Temp Doc Content",
      createdAt: "2026-12-24T03:05:00.000Z",
      baseExisted: false,
      baseContentSha256: "",
    });
    runtime.resolveEvolutionProposal({
      botId: bot2.id,
      proposalId: pNew.proposalId,
      actorMemberId: "alice",
      decision: "accept",
    });
    expect(botStore.readKnowledgeDoc("bot", "knowledge/temp-doc.md", bot2.id)?.content).toBe(
      "# Temp Doc Content",
    );

    // Also seed medium (private_skill) and high (user_override) accepted history items to test all risk filters
    const pSkillHist = memoryStore.createEvolutionProposal({
      proposalId: "evo_hist_skill",
      botId: bot1.id,
      target: "private_skill",
      skillId: "hist-skill",
      targetPath: "SKILL.md",
      title: "Skill Hist",
      rationale: "SOP",
      proposedMarkdown: "# Skill Hist",
      createdAt: "2026-12-24T03:06:00.000Z",
      baseExisted: false,
      baseContentSha256: "",
    });
    runtime.resolveEvolutionProposal({
      botId: bot1.id,
      proposalId: pSkillHist.proposalId,
      actorMemberId: "alice",
      decision: "accept",
    });
    const pUserOverrideHist = memoryStore.createEvolutionProposal({
      proposalId: "evo_hist_user_override",
      botId: bot2.id,
      target: "user_override",
      skillId: null,
      targetPath: null,
      title: "User Override Hist",
      rationale: "Override",
      proposedMarkdown: "# User Override Hist",
      createdAt: "2026-12-24T03:07:00.000Z",
      baseExisted: false,
      baseContentSha256: "",
    });
    runtime.resolveEvolutionProposal({
      botId: bot2.id,
      proposalId: pUserOverrideHist.proposalId,
      actorMemberId: "alice",
      decision: "accept",
    });

    // History filters: all, botId, risk (low/medium/high), status
    const allHist = runtime.listEvolutionHistory({ actorMemberId: "alice" });
    expect(allHist.items).toHaveLength(4);
    expect(allHist.items.every((i) => i.hasRollbackSnapshot && i.canRollback)).toBe(true);

    const lowRiskHist = runtime.listEvolutionHistory({ actorMemberId: "alice", risk: "low" });
    expect(lowRiskHist.items.map((i) => i.proposalId)).toEqual([pNew.proposalId]);
    expect(lowRiskHist.items.every((i) => i.riskTier === "low")).toBe(true);

    const mediumRiskHist = runtime.listEvolutionHistory({
      actorMemberId: "alice",
      risk: "medium",
    });
    expect(mediumRiskHist.items.map((i) => i.proposalId)).toEqual([pSkillHist.proposalId]);
    expect(mediumRiskHist.items.every((i) => i.riskTier === "medium")).toBe(true);

    const highRiskHist = runtime.listEvolutionHistory({ actorMemberId: "alice", risk: "high" });
    expect(highRiskHist.items.map((i) => i.proposalId).sort()).toEqual([
      pExisting.proposalId,
      pUserOverrideHist.proposalId,
    ]);
    expect(highRiskHist.items.every((i) => i.riskTier === "high")).toBe(true);

    const bot1Hist = runtime.listEvolutionHistory({ actorMemberId: "alice", botId: bot1.id });
    expect(bot1Hist.items.map((i) => i.proposalId).sort()).toEqual([
      pExisting.proposalId,
      pSkillHist.proposalId,
    ]);

    // Rollback new file -> safely deletes file and marks rolled_back + writes audit log
    const rbNew = runtime.rollbackEvolutionProposal({
      botId: bot2.id,
      proposalId: pNew.proposalId,
      actorMemberId: "alice",
      decisionNote: "Reverted temp doc",
    });
    expect(rbNew.ok).toBe(true);
    expect(rbNew.proposal.status).toBe("rolled_back");
    expect(rbNew.proposal.rolledBackByMemberId).toBe("alice");
    expect(rbNew.proposal.rolledBackAt).toBeTruthy();
    expect(botStore.readKnowledgeDoc("bot", "knowledge/temp-doc.md", bot2.id)).toBeNull();

    // Audit event logged
    const audits = usageLedger
      .queryAuditEvents({ category: "policy_change", limit: 20 })
      .events.filter((e) => e.action === "bot.evolution.rollback");
    expect(audits).toHaveLength(1);
    expect(audits[0]?.summary).toContain(bot2.id);

    // Time range filter (from / to)
    const futureHist = runtime.listEvolutionHistory({
      actorMemberId: "alice",
      from: "2099-01-01T00:00:00.000Z",
    });
    expect(futureHist.items).toEqual([]);

    // Double rollback fails
    expect(() =>
      runtime.rollbackEvolutionProposal({
        botId: bot2.id,
        proposalId: pNew.proposalId,
        actorMemberId: "alice",
      }),
    ).toThrow(/Only accepted/i);

    // Modify Soul after apply -> rollback CAS blocks and returns current disk details
    const modifiedAfterApply = "# Soul Edited Manually Later";
    botStore.writeSoul(bot1.id, modifiedAfterApply);
    const blockedRb = runtime.rollbackEvolutionProposal({
      botId: bot1.id,
      proposalId: pExisting.proposalId,
      actorMemberId: "alice",
    });
    expect(blockedRb.ok).toBe(false);
    expect(blockedRb.conflict).toMatchObject({
      proposalId: pExisting.proposalId,
      botId: bot1.id,
      relPath: "SOUL.md",
      reason: "rollback_modified_after_apply",
      currentExisted: true,
      currentSha256: computeEvolutionContentSha256(modifiedAfterApply),
      currentMarkdown: modifiedAfterApply,
    });
    expect(botStore.readSoul(bot1.id)).toBe(modifiedAfterApply);
    expect(memoryStore.getEvolutionProposal(pExisting.proposalId)?.status).toBe("accepted");

    // When disk matches appliedContentSha256 again, rollback restores original Soul
    botStore.writeSoul(bot1.id, "# Soul Evolved");
    const restored = runtime.rollbackEvolutionProposal({
      botId: bot1.id,
      proposalId: pExisting.proposalId,
      actorMemberId: "alice",
    });
    expect(restored.ok).toBe(true);
    expect(restored.proposal.status).toBe("rolled_back");
    expect(botStore.readSoul(bot1.id)).toBe("# Soul Original");

    // History status=rolled_back filter
    const rolledBackHist = runtime.listEvolutionHistory({
      actorMemberId: "alice",
      status: "rolled_back",
    });
    expect(rolledBackHist.items).toHaveLength(2);
    expect(rolledBackHist.items.every((i) => !i.canRollback)).toBe(true);

    memoryStore.close();
    usageLedger.close();
  });

  it("8. exposes read-only bot_evolution_list scoped strictly to calling bot with no write tools", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "test-host",
      getRosterMembers: () => DEFAULT_ROSTER,
    });

    const botSelf = botStore.upsertBot(
      makeBotDefinition({
        id: "bot-mcp-self",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
        primaryAgentId: "ag_mcp_self",
      }),
    );
    const botOther = botStore.upsertBot(
      makeBotDefinition({
        id: "bot-mcp-other",
        scope: "personal",
        ownerMemberId: "bob",
        primaryAgentId: "ag_mcp_other",
      }),
    );

    memoryStore.createEvolutionProposal({
      proposalId: "evo_self_pending",
      botId: botSelf.id,
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/self-a.md",
      title: "Self Pending",
      rationale: "self",
      proposedMarkdown: "# Self Pending",
      createdAt: "2026-12-24T04:00:00.000Z",
      baseExisted: false,
      baseContentSha256: "",
    });
    const selfAcc = memoryStore.createEvolutionProposal({
      proposalId: "evo_self_accepted",
      botId: botSelf.id,
      target: "soul",
      skillId: null,
      targetPath: null,
      title: "Self Accepted",
      rationale: "self",
      proposedMarkdown: "# Self Soul",
      createdAt: "2026-12-24T04:01:00.000Z",
      baseExisted: false,
      baseContentSha256: "",
    });
    runtime.resolveEvolutionProposal({
      botId: botSelf.id,
      proposalId: selfAcc.proposalId,
      actorMemberId: "alice",
      decision: "accept",
    });

    // Secret proposal belonging to another bot
    memoryStore.createEvolutionProposal({
      proposalId: "evo_other_secret",
      botId: botOther.id,
      target: "soul",
      skillId: null,
      targetPath: null,
      title: "Bob Secret Proposal",
      rationale: "confidential",
      proposedMarkdown: "# Secret",
      createdAt: "2026-12-24T04:02:00.000Z",
    });

    const tools = await openToolsForBot(runtime, botSelf.id, "ag_mcp_self", tmpDir);
    const toolNames = tools.map((t) => t.name);
    expect(toolNames).toContain("bot_evolution_list");
    expect(toolNames).toContain("bot_propose_evolution");

    // Ensure NO evolution approval/edit/supersede/rollback write tools are registered
    for (const name of toolNames) {
      expect(name).not.toMatch(
        /evolution_(?:resolve|accept|reject|batch|supersede|rollback|decide)/i,
      );
    }

    const listTool = tools.find((t) => t.name === "bot_evolution_list")!;
    const ctx = {
      agent: { id: "ag_mcp_self" },
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof listTool.execute>[1];

    const allOwn = await listTool.execute({}, ctx);
    const allOwnItems = (
      allOwn.structuredContent as { items: Array<{ proposalId: string; botId: string }> }
    ).items;
    expect(allOwnItems.map((i) => i.proposalId).sort()).toEqual([
      "evo_self_accepted",
      "evo_self_pending",
    ]);
    expect(allOwnItems.every((i) => i.botId === botSelf.id)).toBe(true);
    expect(allOwn.text).not.toContain("evo_other_secret");
    expect(allOwn.text).not.toContain("Bob Secret Proposal");

    const onlyAccepted = await listTool.execute({ status: "accepted" }, ctx);
    const accItems = (onlyAccepted.structuredContent as { items: Array<{ proposalId: string }> })
      .items;
    expect(accItems.map((i) => i.proposalId)).toEqual(["evo_self_accepted"]);

    const onlyPending = await listTool.execute({ status: "pending" }, ctx);
    const pendItems = (
      onlyPending.structuredContent as {
        items: Array<{ proposalId: string; conflictState?: string }>;
      }
    ).items;
    expect(pendItems).toHaveLength(1);
    expect(pendItems[0]?.conflictState).toBe("clean");

    memoryStore.close();
  });
});
