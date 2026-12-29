// @vitest-environment node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_SKILLS,
  computeSkillSha256,
  getBuiltinSkillById,
  matchBuiltinSkillToolGroup,
  resolveBuiltinSkillReadResult,
} from "../server/builtin-skills/index.js";
import {
  BUILTIN_SKILLS_SIDECAR_FILENAME,
  getBuiltinSkillsStatus,
  installBuiltinSkills,
} from "../server/builtin-skills/installer.js";
import {
  discoverHostSkills,
  invalidateHostSkillsCache,
  parseSkillFrontmatter,
  resolveBotSkills,
} from "../server/bot-skills.js";
import { BotStore } from "../server/bot-store.js";
import { createBotBuiltinTools } from "../server/bot-tools.js";
import { BotDefinitionSchema } from "../shared/bots.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const FORBIDDEN_PRIVATE_TERMS = [
  "飞书报价表",
  "报价表",
  "智会",
  "AIMeeting",
  "ai-meeting",
  "codevai-hub",
  "core-vue",
  "paseo-team-collab",
];

describe("builtin skills baseline & installer", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let hostRoot: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-builtin-skills-"));
    hostRoot = path.join(tmpDir, ".agents", "skills");
    botStore = new BotStore({ dataDir: path.join(tmpDir, "data") });
    invalidateHostSkillsCache();
  });

  afterEach(() => {
    invalidateHostSkillsCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("ships 4 concise, generic, bundle-safe SKILL.md modules (<=150 lines, no private terms)", () => {
    expect(BUILTIN_SKILLS.map((s) => s.id)).toEqual([
      "team-collab-delegation",
      "team-collab-tasks",
      "team-collab-memory-knowledge",
      "team-collab-setup",
    ]);

    for (const skill of BUILTIN_SKILLS) {
      const lines = skill.markdown.trimEnd().split("\n");
      expect(lines.length, `${skill.id} line count`).toBeLessThanOrEqual(150);
      expect(skill.markdown).toContain("## 触发场景");
      expect(skill.markdown).toContain("决策表");
      expect(skill.markdown).toContain("## 禁用反模式");
      expect(skill.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(skill.sha256).toBe(computeSkillSha256(skill.markdown));

      const parsed = parseSkillFrontmatter(skill.markdown, skill.id);
      expect(parsed.name).toBe(skill.id);
      expect(parsed.description.length).toBeGreaterThan(5);

      for (const forbidden of FORBIDDEN_PRIVATE_TERMS) {
        expect(skill.markdown, `${skill.id} should not contain ${forbidden}`).not.toContain(
          forbidden,
        );
      }
    }
  });

  it("binds toolGroups strictly by bot tools/capabilities", () => {
    const delegation = getBuiltinSkillById("team-collab-delegation")!;
    const tasks = getBuiltinSkillById("team-collab-tasks")!;
    const memKnowledge = getBuiltinSkillById("team-collab-memory-knowledge")!;
    const setup = getBuiltinSkillById("team-collab-setup")!;

    // Always group mounts regardless of tools
    expect(matchBuiltinSkillToolGroup(tasks, { enabledToolNames: [] })).toBe(true);
    expect(matchBuiltinSkillToolGroup(memKnowledge, { enabledToolNames: [] })).toBe(true);

    // Delegation mounts only with delegate/dispatch tool when enabledToolNames is explicit
    expect(
      matchBuiltinSkillToolGroup(delegation, {
        enabledToolNames: new Set(["bot_skill_read", "bot_knowledge_read"]),
        enabledBuiltinToolGroups: ["orchestration"],
      }),
    ).toBe(false);
    expect(
      matchBuiltinSkillToolGroup(delegation, {
        enabledToolNames: new Set(["bot_dispatch_agent"]),
      }),
    ).toBe(true);
    expect(
      matchBuiltinSkillToolGroup(delegation, {
        enabledToolNames: new Set(["team_bot_delegate"]),
      }),
    ).toBe(true);

    // Setup mounts only for ops/host-admin contexts
    expect(
      matchBuiltinSkillToolGroup(setup, {
        templateId: "general",
        enabledBuiltinToolGroups: ["orchestration"],
        isHostAdmin: false,
      }),
    ).toBe(false);
    expect(
      matchBuiltinSkillToolGroup(setup, {
        templateId: "ops",
        enabledBuiltinToolGroups: [],
      }),
    ).toBe(true);
    expect(
      matchBuiltinSkillToolGroup(setup, {
        enabledBuiltinToolGroups: ["ops"],
      }),
    ).toBe(true);
    expect(
      matchBuiltinSkillToolGroup(setup, {
        enabledBuiltinToolGroups: [],
        isHostAdmin: true,
      }),
    ).toBe(true);
  });

  it("keeps backward compatibility for legacy BotDefinition JSON without disabledBuiltinSkillIds", () => {
    const legacy = makeBotDefinition({ id: "legacy-bot" }) as Record<string, unknown>;
    delete legacy.disabledBuiltinSkillIds;
    const parsed = BotDefinitionSchema.parse(legacy);
    expect(parsed.disabledBuiltinSkillIds ?? []).toEqual([]);
  });

  it("enforces precedence private > enabled host > builtin and respects disabledBuiltinSkillIds", () => {
    const bot = makeBotDefinition({
      id: "alpha",
      enabledBuiltinToolGroups: ["orchestration", "ops"],
      enabledHostSkillIds: ["team-collab-tasks"],
      disabledBuiltinSkillIds: ["team-collab-setup"],
    });
    botStore.ensureBotDir(bot.id, "# Soul", "", "# Agents");

    // Host skill overrides builtin only when enabled
    const hostTaskDir = path.join(hostRoot, "team-collab-tasks");
    fs.mkdirSync(hostTaskDir, { recursive: true });
    fs.writeFileSync(
      path.join(hostTaskDir, "SKILL.md"),
      "---\nname: Host Tasks Override\ndescription: Custom host task rules\n---\n# Host\n",
      "utf8",
    );

    const hostDelegDir = path.join(hostRoot, "team-collab-delegation");
    fs.mkdirSync(hostDelegDir, { recursive: true });
    fs.writeFileSync(
      path.join(hostDelegDir, "SKILL.md"),
      "---\nname: Disabled Host Delegation\ndescription: Not enabled\n---\n# Host\n",
      "utf8",
    );

    // Private skill overrides builtin and host
    botStore.writePrivateSkill(
      bot.id,
      "team-collab-memory-knowledge",
      "---\nname: Private Memory Rules\ndescription: Bot specific override\n---\n# Private\n",
    );

    invalidateHostSkillsCache();
    const resolved = resolveBotSkills(bot, botStore, [hostRoot], {
      enabledToolNames: new Set(["team_bot_delegate"]),
    });

    const builtinTasks = resolved.summaries.find(
      (s) => s.id === "team-collab-tasks" && s.source === "builtin",
    );
    expect(builtinTasks?.enabled).toBe(false);
    expect(resolved.promptBlock).toContain("Host Tasks Override (team-collab-tasks)");

    const builtinDeleg = resolved.summaries.find(
      (s) => s.id === "team-collab-delegation" && s.source === "builtin",
    );
    expect(builtinDeleg?.enabled).toBe(true);
    expect(resolved.promptBlock).toContain("team-collab-delegation");

    const builtinMemory = resolved.summaries.find(
      (s) => s.id === "team-collab-memory-knowledge" && s.source === "builtin",
    );
    expect(builtinMemory?.enabled).toBe(false);
    expect(resolved.promptBlock).toContain("Private Memory Rules (team-collab-memory-knowledge)");

    const builtinSetup = resolved.summaries.find(
      (s) => s.id === "team-collab-setup" && s.source === "builtin",
    );
    expect(builtinSetup?.enabled).toBe(false);
    expect(builtinSetup?.builtinDisabled).toBe(true);
    expect(resolved.promptBlock).not.toContain("(team-collab-setup)");
  });

  it("reads built-in skills via bot_skill_read fallback and blocks disabled ones", async () => {
    const bot = makeBotDefinition({
      id: "reader",
      disabledBuiltinSkillIds: ["team-collab-setup"],
    });
    botStore.ensureBotDir(bot.id, "# Soul", "", "# Agents");

    const tools = createBotBuiltinTools({
      bot,
      hostId: "srv_local",
      botStore,
    });
    const readTool = tools.find((t) => t.name === "bot_skill_read")!;
    expect(readTool).toBeDefined();

    const okRes = await readTool.execute({ skillId: "team-collab-tasks" }, {} as never);
    expect(okRes.isError).toBeUndefined();
    expect(okRes.text).toContain("任务台账与双端汇报规程");
    expect((okRes.structuredContent as { source?: string }).source).toBe("builtin");

    const disabledRes = await readTool.execute({ skillId: "team-collab-setup" }, {} as never);
    expect(disabledRes.isError).toBe(true);
    expect(disabledRes.text).toContain("disabled");

    const missingRes = await readTool.execute({ skillId: "does-not-exist" }, {} as never);
    expect(missingRes.isError).toBe(true);

    expect(resolveBuiltinSkillReadResult("team-collab-tasks", bot).status).toBe("found");
    expect(resolveBuiltinSkillReadResult("team-collab-setup", bot).status).toBe("disabled");
    expect(resolveBuiltinSkillReadResult("unknown-skill", bot).status).toBe("not_found");
  });

  it("installs idempotently, updates via sidecar history, protects overrides, and rejects traversal", () => {
    const invalidateSpy = vi.fn();

    // Initial status: all not_installed
    const s0 = getBuiltinSkillsStatus({ homeDir: tmpDir, targetDir: hostRoot });
    expect(s0.skills.every((s) => s.installStatus === "not_installed")).toBe(true);

    // First install writes all 4 skills + sidecar, without polluting SKILL.md frontmatter
    const r1 = installBuiltinSkills({
      homeDir: tmpDir,
      targetDir: hostRoot,
      onCacheInvalidate: invalidateSpy,
    });
    expect(r1.installed).toHaveLength(4);
    expect(r1.updated).toEqual([]);
    expect(r1.unchanged).toEqual([]);
    expect(r1.skipped).toEqual([]);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);

    // discoverHostSkills ignores dotfile sidecar
    const discovered = discoverHostSkills([hostRoot], { homeDir: tmpDir });
    expect(discovered.map((d) => d.id).sort()).toEqual(BUILTIN_SKILLS.map((s) => s.id).sort());
    expect(fs.existsSync(path.join(hostRoot, BUILTIN_SKILLS_SIDECAR_FILENAME))).toBe(true);

    // Re-running is idempotent (unchanged, no cache invalidation)
    const r2 = installBuiltinSkills({
      homeDir: tmpDir,
      targetDir: hostRoot,
      onCacheInvalidate: invalidateSpy,
    });
    expect(r2.installed).toEqual([]);
    expect(r2.updated).toEqual([]);
    expect(r2.unchanged).toHaveLength(4);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);

    // Simulate older managed version on disk -> updatable -> updated
    const tasksSkill = getBuiltinSkillById("team-collab-tasks")!;
    const oldContent = "---\nname: team-collab-tasks\ndescription: old v0.9\n---\n# Old\n";
    const oldSha = computeSkillSha256(oldContent);
    fs.writeFileSync(path.join(hostRoot, tasksSkill.id, "SKILL.md"), oldContent, "utf8");
    const sidecarPath = path.join(hostRoot, BUILTIN_SKILLS_SIDECAR_FILENAME);
    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, "utf8")) as {
      schemaVersion: number;
      managedSkills: Record<
        string,
        { version: string; sha256: string; previousSha256s: string[]; updatedAt: string }
      >;
    };
    sidecar.managedSkills[tasksSkill.id]!.previousSha256s.push(oldSha);
    fs.writeFileSync(sidecarPath, JSON.stringify(sidecar, null, 2), "utf8");

    // Simulate user custom edit on setup -> overridden -> skipped safely
    const setupSkill = getBuiltinSkillById("team-collab-setup")!;
    fs.writeFileSync(
      path.join(hostRoot, setupSkill.id, "SKILL.md"),
      "---\nname: team-collab-setup\ndescription: user custom\n---\n# Custom\n",
      "utf8",
    );

    const sMid = getBuiltinSkillsStatus({ homeDir: tmpDir, targetDir: hostRoot });
    expect(sMid.skills.find((s) => s.id === tasksSkill.id)?.installStatus).toBe("updatable");
    expect(sMid.skills.find((s) => s.id === setupSkill.id)?.installStatus).toBe("overridden");

    const r3 = installBuiltinSkills({
      homeDir: tmpDir,
      targetDir: hostRoot,
      onCacheInvalidate: invalidateSpy,
    });
    expect(r3.updated).toEqual([tasksSkill.id]);
    expect(r3.skipped).toEqual([{ id: setupSkill.id, reason: "overridden_by_custom_skill" }]);
    expect(fs.readFileSync(path.join(hostRoot, setupSkill.id, "SKILL.md"), "utf8")).toContain(
      "user custom",
    );

    // Force mode overwrites overridden skill
    const r4 = installBuiltinSkills({
      homeDir: tmpDir,
      targetDir: hostRoot,
      force: true,
      skillIds: [setupSkill.id],
      onCacheInvalidate: invalidateSpy,
    });
    expect(r4.updated).toEqual([setupSkill.id]);
    expect(fs.readFileSync(path.join(hostRoot, setupSkill.id, "SKILL.md"), "utf8")).toBe(
      setupSkill.markdown,
    );

    // skipIds respected
    const r5 = installBuiltinSkills({
      homeDir: tmpDir,
      targetDir: hostRoot,
      skipIds: ["team-collab-delegation"],
    });
    expect(r5.skipped).toEqual([{ id: "team-collab-delegation", reason: "skipped_by_option" }]);

    // Path traversal & disallowed target rejected
    expect(() =>
      installBuiltinSkills({
        homeDir: tmpDir,
        targetDir: `${hostRoot}/../escape`,
      }),
    ).toThrow(/traversal/i);
    expect(() =>
      installBuiltinSkills({
        homeDir: tmpDir,
        targetDir: path.join(tmpDir, "unlisted-dir"),
      }),
    ).toThrow(/allowed host skills root/i);
  });

  it("supports CLI --status --target <tmp> smoke check", () => {
    const cliTarget = path.join(tmpDir, "cli-skills");
    const stdout = execFileSync(
      process.execPath,
      ["scripts/install-builtin-skills.mjs", "--status", "--json", "--target", cliTarget],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(stdout) as {
      targetDir: string;
      skills: Array<{ id: string; installStatus: string }>;
    };
    expect(parsed.targetDir).toBe(path.resolve(cliTarget));
    expect(parsed.skills).toHaveLength(4);
    expect(parsed.skills.every((s) => s.installStatus === "not_installed")).toBe(true);
  });
});
