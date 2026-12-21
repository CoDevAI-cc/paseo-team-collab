// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import type { HubCredentials } from "../server/hub-credentials.js";
import { promoteSkillForBot } from "../server/hub-skill-promoter.js";
import { UsageLedger } from "../server/usage-ledger.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const FAKE_SECRET = "cdah_env_skill_promote_secret_789";
const TEST_HUB: HubCredentials = {
  hubUrl: "https://hub.example.test",
  envCredential: FAKE_SECRET,
  envId: 5,
  envSlug: "mac-m4",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("hub-skill-promoter", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let usageLedger: UsageLedger;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-hub-promote-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({ dataDir: tmpDir });
  });

  afterEach(() => {
    memoryStore.close();
    usageLedger.close();
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedBot() {
    const bot = botStore.upsertBot(
      makeBotDefinition({
        id: "promote-bot",
        ownerMemberId: "jerry",
      }),
    );
    botStore.ensureBotDir(bot.id, "# Soul\n", "# Memory\n");
    return bot;
  }

  function createProposal(params: {
    botId: string;
    target: "private_skill" | "knowledge" | "soul" | "agents" | "user_override";
    status?: "pending" | "accepted" | "rejected";
    skillId?: string | null;
    targetPath?: string | null;
  }) {
    const proposal = memoryStore.createEvolutionProposal({
      proposalId: `prop_${Math.random().toString(36).slice(2, 10)}`,
      botId: params.botId,
      target: params.target,
      skillId: params.skillId ?? null,
      targetPath: params.targetPath ?? null,
      title: "Clean Guide",
      rationale: "Reusable workflow",
      proposedMarkdown: "# Guide\nStep 1",
      createdAt: "2026-12-21T00:00:00.000Z",
    });
    if (params.status && params.status !== "pending") {
      return memoryStore.resolveEvolutionProposal({
        proposalId: proposal.proposalId,
        status: params.status,
        decidedByMemberId: "jerry",
      })!;
    }
    return proposal;
  }

  it("rejects ambiguous source, non-accepted proposals, forbidden targets, and symlinks", async () => {
    const bot = seedBot();
    const loadCredSpy = vi.fn(() => ({ ok: true as const, hub: TEST_HUB }));
    const fetchSpy = vi.fn<typeof fetch>();

    expect(
      await promoteSkillForBot({
        botId: bot.id,
        botStore,
        memoryStore,
        proposalId: "p1",
        skillId: "s1",
        loadCredentials: loadCredSpy,
        fetchImpl: fetchSpy,
      }),
    ).toMatchObject({ status: "blocked_local", code: "INVALID_SOURCE_SELECTION" });

    const pendingProp = createProposal({
      botId: bot.id,
      target: "private_skill",
      skillId: "my-skill",
      status: "pending",
    });
    expect(
      await promoteSkillForBot({
        botId: bot.id,
        botStore,
        memoryStore,
        proposalId: pendingProp.proposalId,
        loadCredentials: loadCredSpy,
        fetchImpl: fetchSpy,
      }),
    ).toMatchObject({ status: "blocked_local", code: "PROPOSAL_NOT_ACCEPTED" });

    const soulProp = createProposal({
      botId: bot.id,
      target: "soul",
      status: "accepted",
    });
    expect(
      await promoteSkillForBot({
        botId: bot.id,
        botStore,
        memoryStore,
        proposalId: soulProp.proposalId,
        loadCredentials: loadCredSpy,
        fetchImpl: fetchSpy,
      }),
    ).toMatchObject({ status: "blocked_local", code: "FORBIDDEN_TARGET" });

    // Symlink inside skill dir
    const skillDir = path.join(botStore.resolveBotSkillsDir(bot.id), "sym-skill");
    fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Sym Skill\n", "utf8");
    const outside = path.join(tmpDir, "outside.md");
    fs.writeFileSync(outside, "outside secret", "utf8");
    fs.symlinkSync(outside, path.join(skillDir, "references", "escape.md"));

    expect(
      await promoteSkillForBot({
        botId: bot.id,
        botStore,
        skillId: "sym-skill",
        loadCredentials: loadCredSpy,
        fetchImpl: fetchSpy,
      }),
    ).toMatchObject({ status: "blocked_local", code: "INVALID_PATH" });

    expect(loadCredSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("runs local preflight BEFORE loading credentials or calling fetch", async () => {
    const bot = seedBot();
    botStore.writePrivateSkill(bot.id, "leaky-skill", `# Leaky\nDo not leak ${FAKE_SECRET}\n`);
    const loadCredSpy = vi.fn(() => ({ ok: true as const, hub: TEST_HUB }));
    const fetchSpy = vi.fn<typeof fetch>();

    const res = await promoteSkillForBot({
      botId: bot.id,
      botStore,
      usageLedger,
      skillId: "leaky-skill",
      loadCredentials: loadCredSpy,
      fetchImpl: fetchSpy,
    });
    expect(res).toMatchObject({ status: "blocked_local", code: "SECRET_DETECTED" });
    expect(loadCredSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(res)).not.toContain(FAKE_SECRET);
  });

  it("promotes accepted private_skill and knowledge proposals with strict PR-only body and Idempotency-Key", async () => {
    const bot = seedBot();
    botStore.writePrivateSkill(
      bot.id,
      "ops-check",
      "---\nname: ops-check\ndescription: Check\n---\n# Ops\n",
    );
    const prop = createProposal({
      botId: bot.id,
      target: "private_skill",
      skillId: "ops-check",
      status: "accepted",
    });

    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse(
        {
          ok: true,
          status: "pr_opened",
          deduplicated: false,
          candidate_id: "msc_123",
          staged_skill_id: "sk_456",
          skill_slug: "ops-check",
          content_hash: "sha_content",
          source_id: 9,
          branch: "promote/ops-check",
          commit_sha: "abc123",
          pr_url: "https://git.example.com/org/repo/pulls/12",
          pr_number: 12,
          manual_hint: null,
          warnings: [],
        },
        202,
      ),
    );

    const res = await promoteSkillForBot({
      botId: bot.id,
      botStore,
      memoryStore,
      usageLedger,
      actorMemberId: "jerry",
      proposalId: prop.proposalId,
      sourceId: 9,
      idempotencyKey: "idem-001",
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchMock,
    });

    expect(res).toMatchObject({
      status: "ok",
      httpStatus: 202,
      promoteStatus: "pr_opened",
      deduplicated: false,
      candidateId: "msc_123",
      prNumber: 12,
    });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://hub.example.test/api/agent-hub/env-daemon/team-bots/skills/promote");
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${FAKE_SECRET}`);
    expect(headers["Idempotency-Key"]).toBe("idem-001");
    expect(init?.redirect).toBe("error");
    const parsedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(parsedBody.memberId).toBe("jerry");
    expect("member_id" in parsedBody).toBe(false);
    expect(parsedBody.publish_mode).toBe("pull_request");
    expect(parsedBody.source_id).toBe(9);
    expect(parsedBody.include_scripts_acknowledged).toBe(false);

    // Knowledge proposal packaging -> SKILL.md + references/<base>.md without source_id/publish_mode
    botStore.writeKnowledgeDoc(
      "bot",
      "knowledge/deploy-guide.md",
      "# Deploy Guide\nRun checks.\n",
      bot.id,
    );
    const knProp = createProposal({
      botId: bot.id,
      target: "knowledge",
      targetPath: "knowledge/deploy-guide.md",
      status: "accepted",
    });
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          ok: true,
          status: "staged_hub_local",
          deduplicated: true,
          candidate_id: "msc_kn",
          staged_skill_id: "sk_kn",
          skill_slug: "deploy-guide",
          content_hash: "sha_kn",
          source_id: null,
          branch: null,
          commit_sha: null,
          pr_url: null,
          pr_number: null,
          manual_hint: "Review in Hub Console",
          warnings: [],
        },
        200,
      ),
    );
    const knRes = await promoteSkillForBot({
      botId: bot.id,
      botStore,
      memoryStore,
      proposalId: knProp.proposalId,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchMock,
    });
    expect(knRes).toMatchObject({
      status: "ok",
      httpStatus: 200,
      promoteStatus: "staged_hub_local",
      deduplicated: true,
    });
    const knBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as {
      publish_mode?: string;
      source_id?: number;
      files: Array<{ path: string; content: string }>;
    };
    expect("publish_mode" in knBody).toBe(false);
    expect("source_id" in knBody).toBe(false);
    expect(knBody.files.map((f) => f.path)).toEqual(["SKILL.md", "references/deploy-guide.md"]);

    const audits = usageLedger.queryAuditEvents({ limit: 10, offset: 0 }).events;
    expect(audits[0]?.action).toBe("bot.hub.skill_promote");
    expect(JSON.stringify(audits)).not.toContain(FAKE_SECRET);
  });

  it("sanitizes 422 diagnostics and maps 409, 404, 403, 401, 413, and network failures", async () => {
    const bot = seedBot();
    botStore.writePrivateSkill(bot.id, "clean-skill", "# Clean Skill\n");

    const cases: Array<{ res: Response; expected: Record<string, unknown> }> = [
      {
        res: jsonResponse(
          {
            ok: false,
            error: "blocked",
            code: "SECRET_DETECTED",
            candidate_id: "msc_err",
            diagnostics: [
              {
                file: "SKILL.md",
                path: "SKILL.md",
                code: "SECRET_DETECTED",
                category: "hub_env_credential",
                line: 2,
                message: `Echoed ${FAKE_SECRET} leaked`,
              },
            ],
          },
          422,
        ),
        expected: {
          status: "rejected_hub",
          httpStatus: 422,
          code: "SECRET_DETECTED",
          candidateId: "msc_err",
          diagnostics: [
            {
              file: "SKILL.md",
              path: "SKILL.md",
              code: "SECRET_DETECTED",
              category: "hub_env_credential",
              line: 2,
              message: "Echoed [REDACTED] leaked",
            },
          ],
        },
      },
      {
        res: jsonResponse({ ok: false, code: "SKILL_SLUG_CONFLICT" }, 409),
        expected: { status: "conflict", httpStatus: 409, code: "SKILL_SLUG_CONFLICT" },
      },
      {
        res: jsonResponse({ ok: false, code: "SOURCE_NOT_FOUND" }, 404),
        expected: { status: "not_found", httpStatus: 404, code: "SOURCE_NOT_FOUND" },
      },
      {
        res: jsonResponse({ ok: false, error: "not deployed" }, 404),
        expected: { status: "hub_not_deployed", httpStatus: 404 },
      },
      {
        res: jsonResponse({ ok: false, code: "ENV_OWNER_REQUIRED" }, 403),
        expected: { status: "env_owner_required", httpStatus: 403, code: "ENV_OWNER_REQUIRED" },
      },
      {
        res: jsonResponse({ ok: false, code: "UNAUTHORIZED" }, 401),
        expected: { status: "unauthorized", httpStatus: 401 },
      },
      {
        res: jsonResponse({ ok: false, code: "PAYLOAD_TOO_LARGE" }, 413),
        expected: { status: "payload_too_large", httpStatus: 413, code: "PAYLOAD_TOO_LARGE" },
      },
    ];

    for (const tc of cases) {
      const res = await promoteSkillForBot({
        botId: bot.id,
        botStore,
        skillId: "clean-skill",
        loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
        fetchImpl: vi.fn<typeof fetch>(async () => tc.res),
      });
      expect(res).toEqual(tc.expected);
      expect(JSON.stringify(res)).not.toContain(FAKE_SECRET);
    }
  });
});
