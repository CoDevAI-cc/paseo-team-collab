// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import { SecretStore } from "../server/secret-store.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  sortPendingEvolutionItems,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
  TEAM_COLLAB_TASK_ID_META_KEY,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import {
  computeEvolutionDiffStats,
  evaluateEvolutionPreflight,
  EVOLUTION_DELETE_RATIO_MIN_BASE_LINES,
  EVOLUTION_MAX_CHANGED_LINES,
  EVOLUTION_MAX_DELETE_RATIO,
  hasEvolutionEvidence,
  sortEvolutionProposalsByPreflightQueue,
} from "../shared/evolution-preflight.js";
import {
  matchesRecipeSecretPattern,
  matchesRecipeSensitivePathPattern,
  RECIPE_EXTRA_SECRET_PATTERNS,
  RECIPE_SENSITIVE_SYSTEM_PATH_PATTERNS,
} from "../shared/recipe-score.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const DEFAULT_ROSTER: TeamMemberProfile[] = [
  { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
  { id: "bob", name: "Bob", email: "bob@acme.example", teams: ["core"], enabled: true },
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
        provider: "antigravity/gemini-helium",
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

function makeLines(count: number, prefix = "line"): string {
  return Array.from({ length: count }, (_, idx) => `${prefix} ${idx + 1}`).join("\n");
}

describe("evolution preflight & evidence-ranked queue", () => {
  describe("shared/evolution-preflight pure checks", () => {
    it("reuses shared/recipe-score secret and sensitive path rules without duplication", () => {
      expect(RECIPE_EXTRA_SECRET_PATTERNS.length).toBeGreaterThan(0);
      expect(RECIPE_SENSITIVE_SYSTEM_PATH_PATTERNS.length).toBeGreaterThan(0);

      const secretSamples = [
        "OPENAI_KEY=sk-proj-abc123def456ghi789",
        "GITHUB_TOKEN=ghp_1234567890abcdefghij1234",
        "token=cdah_pat_abcdef123456",
        "-----BEGIN OPENSSH PRIVATE KEY-----",
        "postgres://admin:supersecret@db.internal:5432/app",
      ];
      for (const sample of secretSamples) {
        expect(matchesRecipeSecretPattern(sample)).toBe(true);
        const res = evaluateEvolutionPreflight({
          currentMarkdown: "# Rules\n- Keep clean.",
          proposedMarkdown: `# Rules\n- Keep clean.\n- ${sample}`,
          rationale: "Add note from tsk_123",
        });
        expect(res.preflight.blocked).toBe(true);
        expect(res.preflight.ok).toBe(false);
        expect(res.preflight.reasons.some((r) => r.code === "secret_leak")).toBe(true);
      }

      const pathSamples = [
        "/Users/alice/private-repo",
        "/home/bob/secrets",
        "~/.ssh/id_rsa",
        "~/.paseo/config.json",
        "read bots.sqlite directly",
        "copy secrets.json",
      ];
      for (const sample of pathSamples) {
        expect(matchesRecipeSensitivePathPattern(sample)).toBe(true);
        const res = evaluateEvolutionPreflight({
          currentMarkdown: "# Rules\n- Keep clean.",
          proposedMarkdown: `# Rules\n- Keep clean.\n- ${sample}`,
          rationale: "Add note from tsk_123",
        });
        expect(res.preflight.blocked).toBe(true);
        expect(res.preflight.reasons.some((r) => r.code === "sensitive_path_leak")).toBe(true);
      }

      // Redacted placeholders must not false-positive prose docs.
      const redactedDoc = evaluateEvolutionPreflight({
        currentMarkdown: "# Rules\n- Keep clean.",
        proposedMarkdown: "# Rules\n- Keep clean.\n- Always mask keys as API_KEY=[REDACTED].",
        rationale: "Clarify redaction convention from tsk_redaction_1",
        baseExisted: true,
      });
      expect(redactedDoc.preflight.ok).toBe(true);
      expect(redactedDoc.preflight.blocked).toBe(false);
    });

    it("does not false-positive on unchanged baseline policy references to sqlite/MEMORY.md/profiles/", () => {
      const base = [
        "# SOUL",
        "- NEVER write to bots.sqlite or usage.sqlite.",
        "- Fold durable preferences into MEMORY.md.",
        "- Never propose edits to shared profiles/.",
        "- Keep replies brief.",
      ].join("\n");
      const proposed = `${base}\n- Run targeted vitest checks before reporting.`;
      const res = evaluateEvolutionPreflight({
        currentMarkdown: base,
        proposedMarkdown: proposed,
        rationale: "Add verification rule observed in tsk_verify_42",
        baseExisted: true,
      });
      expect(res.preflight.ok).toBe(true);
      expect(res.preflight.blocked).toBe(false);
      expect(res.diffStats).toMatchObject({
        addedLines: 1,
        removedLines: 0,
        netChangedLines: 1,
        totalChangedLines: 1,
        deletedRatio: 0,
      });
    });

    it("enforces >40% delete ratio boundary safely and avoids div-by-zero on empty/tiny baselines", () => {
      expect(EVOLUTION_MAX_DELETE_RATIO).toBe(0.4);
      expect(EVOLUTION_DELETE_RATIO_MIN_BASE_LINES).toBe(5);

      // Empty baseline (new file) never triggers divide-by-zero or 100% deletion block.
      const newFile = evaluateEvolutionPreflight({
        currentMarkdown: "",
        proposedMarkdown: makeLines(10, "doc"),
        rationale: "Create initial runbook based on session thr_1",
        baseExisted: false,
      });
      expect(newFile.diffStats.baseLines).toBe(0);
      expect(newFile.diffStats.deletedRatio).toBe(0);
      expect(newFile.preflight.ok).toBe(true);

      // 100-line baseline, delete exactly 40 lines (40%) -> PASS.
      const base100 = makeLines(100, "rule");
      const kept60 = makeLines(60, "rule");
      const at40 = evaluateEvolutionPreflight({
        currentMarkdown: base100,
        proposedMarkdown: kept60,
        rationale: "Prune 40 obsolete rules from tsk_prune_40",
        baseExisted: true,
      });
      expect(at40.diffStats).toMatchObject({
        baseLines: 100,
        proposedLines: 60,
        removedLines: 40,
        addedLines: 0,
        netChangedLines: -40,
        totalChangedLines: 40,
        deletedRatio: 0.4,
      });
      expect(at40.preflight.ok).toBe(true);
      expect(at40.preflight.reasons.some((r) => r.code === "delete_ratio_exceeded")).toBe(false);

      // 100-line baseline, delete 41 lines (41%) -> BLOCK.
      const kept59 = makeLines(59, "rule");
      const at41 = evaluateEvolutionPreflight({
        currentMarkdown: base100,
        proposedMarkdown: kept59,
        rationale: "Prune 41 rules",
        baseExisted: true,
      });
      expect(at41.diffStats.deletedRatio).toBe(0.41);
      expect(at41.preflight.blocked).toBe(true);
      expect(at41.preflight.reasons.some((r) => r.code === "delete_ratio_exceeded")).toBe(true);

      // 5-line baseline: 2 removed (40%) PASS, 3 removed (60%) BLOCK.
      const base5 = makeLines(5, "item");
      expect(
        evaluateEvolutionPreflight({
          currentMarkdown: base5,
          proposedMarkdown: makeLines(3, "item"),
          rationale: "Keep 3 items",
        }).preflight.ok,
      ).toBe(true);
      expect(
        evaluateEvolutionPreflight({
          currentMarkdown: base5,
          proposedMarkdown: makeLines(2, "item"),
          rationale: "Keep 2 items",
        }).preflight.reasons.some((r) => r.code === "delete_ratio_exceeded"),
      ).toBe(true);

      // Tiny baseline (<5 lines) is not falsely blocked on ratio.
      const tiny = evaluateEvolutionPreflight({
        currentMarkdown: "# Soul v1\nOld line",
        proposedMarkdown: "# Soul v2",
        rationale: "Tighten title",
        baseExisted: true,
      });
      expect(tiny.diffStats.baseLines).toBe(2);
      expect(tiny.preflight.ok).toBe(true);
    });

    it("enforces >80 total changed lines limit and blocks equal-length rewrites (anti-bypass)", () => {
      expect(EVOLUTION_MAX_CHANGED_LINES).toBe(80);

      // Exact boundary: 80 added lines on new file -> PASS.
      const ok80 = evaluateEvolutionPreflight({
        currentMarkdown: "",
        proposedMarkdown: makeLines(80, "note"),
        rationale: "Initial doc",
      });
      expect(ok80.diffStats.totalChangedLines).toBe(80);
      expect(ok80.preflight.ok).toBe(true);

      // 81 added lines -> BLOCK.
      const block81 = evaluateEvolutionPreflight({
        currentMarkdown: "",
        proposedMarkdown: makeLines(81, "note"),
        rationale: "Too large doc",
      });
      expect(block81.diffStats.totalChangedLines).toBe(81);
      expect(block81.preflight.blocked).toBe(true);
      expect(block81.preflight.reasons.some((r) => r.code === "atomic_limit_exceeded")).toBe(true);

      // Equal-length rewrite on 105 lines changing 41 lines:
      // netChangedLines === 0, deletedRatio === 41/105 (39% <= 40%), totalChangedLines === 82 > 80 -> BLOCK ONLY atomic limit.
      const base105 = makeLines(105, "orig");
      const rewritten41 = [
        ...Array.from({ length: 41 }, (_, i) => `rewritten ${i + 1}`),
        ...Array.from({ length: 64 }, (_, i) => `orig ${i + 42}`),
      ].join("\n");
      const rewriteCheck = evaluateEvolutionPreflight({
        currentMarkdown: base105,
        proposedMarkdown: rewritten41,
        rationale: "Rewrite section without net line change",
        baseExisted: true,
      });
      expect(rewriteCheck.diffStats.netChangedLines).toBe(0);
      expect(rewriteCheck.diffStats.totalChangedLines).toBe(82);
      expect(rewriteCheck.diffStats.deletedRatio).toBeLessThanOrEqual(0.4);
      expect(rewriteCheck.preflight.blocked).toBe(true);
      expect(rewriteCheck.preflight.reasons.map((r) => r.code)).toContain("atomic_limit_exceeded");
      expect(rewriteCheck.preflight.reasons.map((r) => r.code)).not.toContain(
        "delete_ratio_exceeded",
      );

      // Full equal-length 45 -> 45 rewrite also blocked.
      const fullRewrite = evaluateEvolutionPreflight({
        currentMarkdown: makeLines(45, "old"),
        proposedMarkdown: makeLines(45, "new"),
        rationale: "Replace entire file",
        baseExisted: true,
      });
      expect(fullRewrite.diffStats.netChangedLines).toBe(0);
      expect(fullRewrite.diffStats.totalChangedLines).toBe(90);
      expect(fullRewrite.preflight.blocked).toBe(true);
      expect(fullRewrite.preflight.reasons.map((r) => r.code)).toEqual(
        expect.arrayContaining(["delete_ratio_exceeded", "atomic_limit_exceeded"]),
      );
    });

    it("protects critical prohibition / red-line rules from silent deletion", () => {
      const baseWithRedLines = [
        "# AGENTS",
        "- General note 1",
        "- General note 2",
        "- General note 3",
        "- General note 4",
        "- NEVER bypass authentication.",
        "- 严禁直接修改共享配置文件。",
      ].join("\n");

      // Removing ALL prohibition lines -> BLOCK (even though delete ratio is 2/7 = 29% <= 40%).
      const wiped = [
        "# AGENTS",
        "- General note 1",
        "- General note 2",
        "- General note 3",
        "- General note 4",
      ].join("\n");
      const wipedRes = evaluateEvolutionPreflight({
        currentMarkdown: baseWithRedLines,
        proposedMarkdown: wiped,
        rationale: "Clean up section",
        baseExisted: true,
      });
      expect(wipedRes.preflight.blocked).toBe(true);
      expect(wipedRes.preflight.reasons.some((r) => r.code === "critical_section_removed")).toBe(
        true,
      );

      // Reducing 2 -> 1 -> WARN (not blocked), riskLevel = high.
      const reduced = [
        "# AGENTS",
        "- General note 1",
        "- General note 2",
        "- General note 3",
        "- General note 4",
        "- NEVER bypass authentication.",
      ].join("\n");
      const reducedRes = evaluateEvolutionPreflight({
        currentMarkdown: baseWithRedLines,
        proposedMarkdown: reduced,
        rationale: "Consolidate duplicate rule per tsk_99",
        baseExisted: true,
      });
      expect(reducedRes.preflight.ok).toBe(true);
      expect(reducedRes.preflight.riskLevel).toBe("high");
      expect(reducedRes.preflight.reasons.some((r) => r.code === "critical_rule_reduced")).toBe(
        true,
      );

      // Removing a red-line heading section while keeping an unrelated "do not" elsewhere -> BLOCK.
      const baseWithHeading = [
        "# AGENTS",
        "## 安全红线",
        "- 不可越权访问生产库。",
        "## Formatting",
        "- Please do not leave trailing spaces.",
        "- Keep lines concise.",
        "- Run formatter before commit.",
      ].join("\n");
      const removedHeading = [
        "# AGENTS",
        "## Formatting",
        "- Please do not leave trailing spaces.",
        "- Keep lines concise.",
        "- Run formatter before commit.",
      ].join("\n");
      const headingRes = evaluateEvolutionPreflight({
        currentMarkdown: baseWithHeading,
        proposedMarkdown: removedHeading,
        rationale: "Reorganize document",
        baseExisted: true,
      });
      expect(headingRes.preflight.blocked).toBe(true);
      expect(headingRes.preflight.reasons.some((r) => r.code === "critical_section_removed")).toBe(
        true,
      );
    });

    it("handles >500-line docs with edits at first and last lines accurately and avoids false-positive path leaks", () => {
      const lines = Array.from({ length: 520 }, (_, i) =>
        i === 250 ? "- Never modify bots.sqlite directly." : `doc line ${i + 1}`,
      );
      const base520 = lines.join("\n");
      const updatedLines = [...lines];
      updatedLines[0] = "doc line 1 updated";
      updatedLines[519] = "doc line 520 updated";
      const res = evaluateEvolutionPreflight({
        currentMarkdown: base520,
        proposedMarkdown: updatedLines.join("\n"),
        rationale: "Update header and footer lines per tsk_big_520",
        baseExisted: true,
      });
      expect(res.diffStats).toMatchObject({
        baseLines: 520,
        proposedLines: 520,
        addedLines: 2,
        removedLines: 2,
        netChangedLines: 0,
        totalChangedLines: 4,
      });
      expect(res.preflight.ok).toBe(true);
      expect(res.preflight.blocked).toBe(false);
    });

    it("normalizes standalone CR line endings and rescans percent-encoded secrets/paths", () => {
      const crStats = computeEvolutionDiffStats("a\rb\rc", "a\rb\rc\rd");
      expect(crStats).toMatchObject({
        baseLines: 3,
        proposedLines: 4,
        addedLines: 1,
        removedLines: 0,
        totalChangedLines: 1,
      });

      const encodedPath = evaluateEvolutionPreflight({
        currentMarkdown: "# Rules\n- Keep clean.",
        proposedMarkdown: "# Rules\n- Keep clean.\n- open file://%2FUsers%2Falice/secret.txt",
        rationale: "Add link from tsk_enc_1",
        baseExisted: true,
      });
      expect(encodedPath.preflight.blocked).toBe(true);
      expect(encodedPath.preflight.reasons.some((r) => r.code === "sensitive_path_leak")).toBe(
        true,
      );

      const doubleEncodedPath = evaluateEvolutionPreflight({
        currentMarkdown: "# Rules\n- Keep clean.",
        proposedMarkdown: "# Rules\n- Keep clean.\n- open file://%252FUsers%252Falice/secret.txt",
        rationale: "Add double encoded link",
        baseExisted: true,
      });
      expect(doubleEncodedPath.preflight.blocked).toBe(true);
      expect(
        doubleEncodedPath.preflight.reasons.some((r) => r.code === "sensitive_path_leak"),
      ).toBe(true);
    });

    it("ranks evolution queue by pending > preflight ok > has evidence > compact diff > newer createdAt", () => {
      const evPassSmallNew = {
        proposalId: "evo_pass_ev_small_new",
        status: "pending",
        createdAt: "2026-12-30T10:00:00.000Z",
        sourceTaskId: "tsk_1",
        preflight: {
          ok: true,
          blocked: false,
          riskLevel: "low" as const,
          reasons: [],
          evidenceScore: 80,
        },
        diffStats: computeEvolutionDiffStats("a\nb\nc", "a\nb\nc\nd"),
      };
      const evPassSmallOld = {
        proposalId: "evo_pass_ev_small_old",
        status: "pending",
        createdAt: "2026-12-29T10:00:00.000Z",
        sourceThreadId: "thr_1",
        preflight: {
          ok: true,
          blocked: false,
          riskLevel: "low" as const,
          reasons: [],
          evidenceScore: 55,
        },
        diffStats: computeEvolutionDiffStats("a\nb\nc", "a\nb\nc\nd"),
      };
      const evPassLarge = {
        proposalId: "evo_pass_ev_large",
        status: "pending",
        createdAt: "2026-12-30T12:00:00.000Z",
        sourceTaskId: "tsk_2",
        preflight: {
          ok: true,
          blocked: false,
          riskLevel: "medium" as const,
          reasons: [],
          evidenceScore: 90,
        },
        diffStats: computeEvolutionDiffStats("", makeLines(15, "x")),
      };
      const noEvSmall = {
        proposalId: "evo_pass_noev_small",
        status: "pending",
        createdAt: "2026-12-30T15:00:00.000Z",
        preflight: {
          ok: true,
          blocked: false,
          riskLevel: "medium" as const,
          reasons: [],
          evidenceScore: 10,
        },
        diffStats: computeEvolutionDiffStats("a", "a\nb"),
      };
      const blockedEv = {
        proposalId: "evo_blocked_ev",
        status: "pending",
        createdAt: "2026-12-30T20:00:00.000Z",
        sourceTaskId: "tsk_3",
        preflight: {
          ok: false,
          blocked: true,
          riskLevel: "high" as const,
          reasons: [
            {
              code: "atomic_limit_exceeded" as const,
              severity: "block" as const,
              message: "too big",
            },
          ],
          evidenceScore: 95,
        },
        diffStats: computeEvolutionDiffStats("", makeLines(90, "big")),
      };
      const acceptedNewNoEv = {
        proposalId: "evo_accepted_new_noev",
        status: "accepted",
        createdAt: "2026-12-30T23:30:00.000Z",
        preflight: {
          ok: true,
          blocked: false,
          riskLevel: "medium" as const,
          reasons: [],
          evidenceScore: 10,
        },
        diffStats: computeEvolutionDiffStats("", makeLines(20, "h")),
      };
      const acceptedOldEvSmall = {
        proposalId: "evo_accepted_old_ev_small",
        status: "accepted",
        createdAt: "2026-12-30T22:00:00.000Z",
        sourceTaskId: "tsk_4",
        preflight: {
          ok: true,
          blocked: false,
          riskLevel: "low" as const,
          reasons: [],
          evidenceScore: 100,
        },
        diffStats: computeEvolutionDiffStats("a", "a\nb"),
      };

      expect(hasEvolutionEvidence(evPassSmallNew)).toBe(true);
      expect(hasEvolutionEvidence(noEvSmall)).toBe(false);

      const sorted = sortEvolutionProposalsByPreflightQueue([
        acceptedOldEvSmall,
        acceptedNewNoEv,
        blockedEv,
        noEvSmall,
        evPassLarge,
        evPassSmallOld,
        evPassSmallNew,
      ]);
      expect(sorted.map((i) => i.proposalId)).toEqual([
        "evo_pass_ev_small_new",
        "evo_pass_ev_small_old",
        "evo_pass_ev_large",
        "evo_pass_noev_small",
        "evo_blocked_ev",
        "evo_accepted_new_noev",
        "evo_accepted_old_ev_small",
      ]);

      // Cross-bot sortPendingEvolutionItems sinks blocked proposals below passing ones even across riskTier.
      const pendingSorted = sortPendingEvolutionItems([
        {
          proposalId: "low_blocked",
          riskTier: "low" as const,
          createdAt: "2026-12-30T23:00:00.000Z",
          preflight: blockedEv.preflight,
        },
        {
          proposalId: "high_ok",
          riskTier: "high" as const,
          createdAt: "2026-12-30T01:00:00.000Z",
          preflight: evPassSmallNew.preflight,
        },
      ]);
      expect(pendingSorted.map((i) => i.proposalId)).toEqual(["high_ok", "low_blocked"]);
    });
  });

  describe("bot_propose_evolution & runtime queue integration", () => {
    let tmpDir: string;
    let botStore: BotStore;
    let memoryStore: BotMemoryStore;
    let secretStore: SecretStore;
    let usageLedger: UsageLedger;
    let runtime: BotRuntime;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-evo-preflight-"));
      botStore = new BotStore({ dataDir: tmpDir });
      memoryStore = new BotMemoryStore(botStore);
      secretStore = new SecretStore({ dataDir: tmpDir });
      usageLedger = new UsageLedger({ dataDir: tmpDir });
      runtime = new BotRuntime({
        botStore,
        memoryStore,
        secretStore,
        usageLedger,
        getHostId: () => "test-host",
        getRosterMembers: () => DEFAULT_ROSTER,
      });
    });

    afterEach(() => {
      memoryStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function seedBot(id: string) {
      const bot = botStore.upsertBot(
        makeBotDefinition({
          id,
          scope: "team",
          ownerMemberId: "alice",
          teamSlug: "core",
          primaryAgentId: `ag_${id}`,
        }),
      );
      memoryStore.upsertThread({
        threadId: `thr_${id}`,
        botId: bot.id,
        agentId: `ag_${id}`,
        title: "Preflight Thread",
        isPrimary: true,
        createdByMemberId: "alice",
        createdAt: "2026-12-30T00:00:00.000Z",
        lastActivityAt: "2026-12-30T00:00:00.000Z",
      });
      return bot;
    }

    it("hard-blocks secrets, sensitive paths, >40% delete, and >80 churn without persisting rows", async () => {
      const bot = seedBot("evo-guard");
      const baseAgents = makeLines(105, "agent-rule");
      botStore.writeAgents(bot.id, baseAgents);

      const tools = await openToolsForBot(runtime, bot.id, "ag_evo-guard", tmpDir, {
        threadId: "thr_evo-guard",
        taskId: "tsk_evo_guard",
      });
      const proposeTool = tools.find((t) => t.name === "bot_propose_evolution")!;
      const ctx = {
        agent: {
          id: "ag_evo-guard",
          metadata: {
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_evo-guard",
            [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_evo_guard",
          },
        },
        signal: new AbortController().signal,
      } as unknown as Parameters<typeof proposeTool.execute>[1];

      // 1. Secret leak blocked (even if an identical legacy pending row already exists).
      const secretMarkdown = `${baseAgents}\n- api_key=sk-proj-1234567890abcdef`;
      memoryStore.createEvolutionProposal({
        proposalId: "evo_legacy_secret",
        botId: bot.id,
        target: "agents",
        skillId: null,
        targetPath: null,
        title: "Legacy secret",
        rationale: "Old row",
        proposedMarkdown: secretMarkdown,
        createdAt: "2026-12-29T00:00:00.000Z",
      });
      const secretRes = await proposeTool.execute(
        {
          target: "agents",
          title: "Add key note",
          rationale: "From tsk_evo_guard",
          proposedMarkdown: secretMarkdown,
        },
        ctx,
      );
      expect(secretRes.isError).toBe(true);
      expect(secretRes.text).toContain("secret_leak");
      expect(memoryStore.listEvolutionProposals(bot.id)).toHaveLength(1);

      // 2. Sensitive path blocked.
      const pathRes = await proposeTool.execute(
        {
          target: "agents",
          title: "Add path note",
          rationale: "From tsk_evo_guard",
          proposedMarkdown: `${baseAgents}\n- inspect ~/.ssh/id_rsa before deploy`,
        },
        ctx,
      );
      expect(pathRes.isError).toBe(true);
      expect(pathRes.text).toContain("sensitive_path_leak");
      expect(memoryStore.listEvolutionProposals(bot.id)).toHaveLength(1);

      // 3. >40% delete blocked.
      const delRes = await proposeTool.execute(
        {
          target: "agents",
          title: "Trim manual",
          rationale: "Shorten manual",
          proposedMarkdown: makeLines(50, "agent-rule"),
        },
        ctx,
      );
      expect(delRes.isError).toBe(true);
      expect(delRes.text).toContain("delete_ratio_exceeded");
      expect(memoryStore.listEvolutionProposals(bot.id)).toHaveLength(1);

      // 4. Equal-length 41-line rewrite (net=0, total=82 > 80) blocked.
      const rewritten41 = [
        ...Array.from({ length: 41 }, (_, i) => `new-rule ${i + 1}`),
        ...Array.from({ length: 64 }, (_, i) => `agent-rule ${i + 42}`),
      ].join("\n");
      const churnRes = await proposeTool.execute(
        {
          target: "agents",
          title: "Rewrite manual",
          rationale: "Rewrite section",
          proposedMarkdown: rewritten41,
        },
        ctx,
      );
      expect(churnRes.isError).toBe(true);
      expect(churnRes.text).toContain("atomic_limit_exceeded");
      expect(memoryStore.listEvolutionProposals(bot.id)).toHaveLength(1);

      // 5. Valid small atomic patch passes and returns preflight + diffStats.
      const okRes = await proposeTool.execute(
        {
          target: "agents",
          title: "Add typecheck gate",
          rationale: "Caught regression in foo.test.ts:42 during tsk_evo_guard",
          proposedMarkdown: `${baseAgents}\n- Run npm run typecheck before PR.`,
        },
        ctx,
      );
      expect(okRes.isError).toBeUndefined();
      const structured = okRes.structuredContent as {
        ok: boolean;
        proposal: {
          proposalId: string;
          preflight: { ok: boolean; blocked: boolean; evidenceScore: number };
          diffStats: { addedLines: number; removedLines: number; totalChangedLines: number };
        };
      };
      expect(structured.ok).toBe(true);
      expect(structured.proposal.preflight.ok).toBe(true);
      expect(structured.proposal.preflight.blocked).toBe(false);
      expect(structured.proposal.preflight.evidenceScore).toBeGreaterThanOrEqual(80);
      expect(structured.proposal.diffStats).toMatchObject({
        addedLines: 1,
        removedLines: 0,
        totalChangedLines: 1,
      });

      // Verify SQLite schema version stayed v18.
      const dbPath = path.join(botStore.botsRootDir, "bots.sqlite");
      const rawDb = new DatabaseSync(dbPath);
      const userVersion = (rawDb.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version;
      rawDb.close();
      expect(userVersion).toBe(21);
    });

    it("surfaces preflight/diffStats and sorts review queue in readBrain, bot_evolution_list, and listPendingEvolutionProposals", async () => {
      const bot = seedBot("evo-queue");
      botStore.writeKnowledgeDoc("bot", "knowledge/guide.md", makeLines(10, "step"), bot.id);

      // Legacy blocked proposal (created newest)
      memoryStore.createEvolutionProposal({
        proposalId: "evo_q_blocked",
        botId: bot.id,
        target: "knowledge",
        skillId: null,
        targetPath: "knowledge/guide.md",
        title: "Blocked big delete",
        rationale: "Delete most steps",
        proposedMarkdown: makeLines(2, "step"),
        createdAt: "2026-12-30T12:00:00.000Z",
      });
      // Passing, NO evidence, small (newer)
      memoryStore.createEvolutionProposal({
        proposalId: "evo_q_noev",
        botId: bot.id,
        target: "knowledge",
        skillId: null,
        targetPath: "knowledge/guide.md",
        title: "No evidence edit",
        rationale: "Minor tweak",
        proposedMarkdown: `${makeLines(10, "step")}\nstep 11`,
        createdAt: "2026-12-30T11:00:00.000Z",
      });
      // Passing, HAS evidence, larger diff (newer)
      memoryStore.createEvolutionProposal({
        proposalId: "evo_q_ev_large",
        botId: bot.id,
        target: "knowledge",
        skillId: null,
        targetPath: "knowledge/guide.md",
        title: "Evidence larger edit",
        rationale: "Updated runbook based on regression observed in tsk_run_22",
        proposedMarkdown: `${makeLines(10, "step")}\n${makeLines(6, "extra")}`,
        createdAt: "2026-12-30T10:00:00.000Z",
        sourceTaskId: "tsk_run_22",
      });
      // Passing, HAS evidence, compact diff (oldest) -> must sort #1!
      memoryStore.createEvolutionProposal({
        proposalId: "evo_q_ev_compact",
        botId: bot.id,
        target: "knowledge",
        skillId: null,
        targetPath: "knowledge/guide.md",
        title: "Evidence compact edit",
        rationale: "Verified fix in guide.test.ts:18 (tsk_run_11)",
        proposedMarkdown: `${makeLines(10, "step")}\nstep 11 verified`,
        createdAt: "2026-12-30T08:00:00.000Z",
        sourceTaskId: "tsk_run_11",
      });

      const brain = runtime.readBrain({ botId: bot.id, actorMemberId: "alice" });
      expect(brain.evolutionProposals.map((p) => p.proposalId)).toEqual([
        "evo_q_ev_compact",
        "evo_q_ev_large",
        "evo_q_noev",
        "evo_q_blocked",
      ]);
      expect(brain.evolutionProposals[0]?.preflight?.ok).toBe(true);
      expect(brain.evolutionProposals[0]?.diffStats?.totalChangedLines).toBe(1);
      expect(brain.evolutionProposals[3]?.preflight?.blocked).toBe(true);
      expect(
        brain.evolutionProposals[3]?.preflight?.reasons.some(
          (r) => r.code === "delete_ratio_exceeded",
        ),
      ).toBe(true);

      const tools = await openToolsForBot(runtime, bot.id, "ag_evo-queue", tmpDir);
      const listTool = tools.find((t) => t.name === "bot_evolution_list")!;
      const listRes = await listTool.execute({ status: "pending" }, {
        agent: { id: "ag_evo-queue" },
        signal: new AbortController().signal,
      } as unknown as Parameters<typeof listTool.execute>[1]);
      const listItems = (
        listRes.structuredContent as {
          items: Array<{
            proposalId: string;
            preflight?: { ok: boolean };
            diffStats?: { totalChangedLines: number };
          }>;
        }
      ).items;
      expect(listItems.map((i) => i.proposalId)).toEqual([
        "evo_q_ev_compact",
        "evo_q_ev_large",
        "evo_q_noev",
        "evo_q_blocked",
      ]);
      expect(listItems[0]?.preflight?.ok).toBe(true);
      expect(listItems[0]?.diffStats?.totalChangedLines).toBe(1);

      const pendingList = runtime.listPendingEvolutionProposals({
        actorMemberId: "alice",
        botId: bot.id,
      });
      // Cross-bot sortPendingEvolutionItems keeps preflight.ok -> riskTier -> hasEvidence -> createdAt
      // (preserving the existing riskTier + recency contract in tests/bots-runtime.test.ts).
      expect(pendingList.items.map((i) => i.proposalId)).toEqual([
        "evo_q_ev_large",
        "evo_q_ev_compact",
        "evo_q_noev",
        "evo_q_blocked",
      ]);
      expect(pendingList.items.at(-1)?.preflight?.blocked).toBe(true);
      expect(pendingList.items[0]?.preflight?.ok).toBe(true);
    });
  });
});
