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
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import {
  discoverHostSkills,
  invalidateHostSkillsCache,
  parseSkillFrontmatter,
  resolveBotSkills,
} from "../server/bot-skills.js";
import { BotStore } from "../server/bot-store.js";
import { createBotBuiltinTools } from "../server/bot-tools.js";
import { SecretStore } from "../server/secret-store.js";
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

  it("rejects nested subdirectories, symlinked target/skillDir/sidecar/SKILL.md in RPC mode", () => {
    const outsideDir = path.join(tmpDir, "outside-secret");
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, "SKILL.md");
    fs.writeFileSync(outsideFile, "SECRET OUTSIDE\n", "utf8");

    // Nested subdirectory inside allowed root rejected when allowCustomTarget is false
    expect(() =>
      installBuiltinSkills({
        homeDir: tmpDir,
        targetDir: path.join(hostRoot, "nested"),
        allowedRoots: [hostRoot],
      }),
    ).toThrow(/exactly match/i);

    // Symlinked targetDir rejected
    const symlinkRoot = path.join(tmpDir, ".agents", "symlink-skills");
    fs.mkdirSync(path.dirname(symlinkRoot), { recursive: true });
    fs.symlinkSync(outsideDir, symlinkRoot);
    expect(() =>
      getBuiltinSkillsStatus({
        homeDir: tmpDir,
        targetDir: symlinkRoot,
        allowedRoots: [symlinkRoot],
      }),
    ).toThrow(/symlink/i);

    // Symlinked skillDir -> overridden in status, skipped safely, rejected on force
    fs.mkdirSync(hostRoot, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(hostRoot, "team-collab-tasks"));
    const s1 = getBuiltinSkillsStatus({
      homeDir: tmpDir,
      targetDir: hostRoot,
      allowedRoots: [hostRoot],
    });
    expect(s1.skills.find((s) => s.id === "team-collab-tasks")?.installStatus).toBe("overridden");
    const rSafe = installBuiltinSkills({
      homeDir: tmpDir,
      targetDir: hostRoot,
      allowedRoots: [hostRoot],
      skillIds: ["team-collab-tasks"],
    });
    expect(rSafe.skipped).toContainEqual({
      id: "team-collab-tasks",
      reason: "overridden_by_custom_skill",
    });
    expect(rSafe.skipped.filter((s) => s.reason === "filtered_out")).toHaveLength(3);
    expect(() =>
      installBuiltinSkills({
        homeDir: tmpDir,
        targetDir: hostRoot,
        allowedRoots: [hostRoot],
        skillIds: ["team-collab-tasks"],
        force: true,
      }),
    ).toThrow(/symlink/i);
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("SECRET OUTSIDE\n");
    fs.unlinkSync(path.join(hostRoot, "team-collab-tasks"));

    // Symlinked SKILL.md -> overridden in status, rejected on force (does not overwrite target)
    const delegDir = path.join(hostRoot, "team-collab-delegation");
    fs.mkdirSync(delegDir, { recursive: true });
    fs.symlinkSync(outsideFile, path.join(delegDir, "SKILL.md"));
    const s2 = getBuiltinSkillsStatus({
      homeDir: tmpDir,
      targetDir: hostRoot,
      allowedRoots: [hostRoot],
    });
    expect(s2.skills.find((s) => s.id === "team-collab-delegation")?.installStatus).toBe(
      "overridden",
    );
    expect(() =>
      installBuiltinSkills({
        homeDir: tmpDir,
        targetDir: hostRoot,
        allowedRoots: [hostRoot],
        skillIds: ["team-collab-delegation"],
        force: true,
      }),
    ).toThrow(/symlink/i);
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("SECRET OUTSIDE\n");

    // Symlinked sidecar -> ignored on read, rejected on write
    const outsideSidecar = path.join(outsideDir, "sidecar.json");
    fs.writeFileSync(outsideSidecar, "{}", "utf8");
    fs.symlinkSync(outsideSidecar, path.join(hostRoot, BUILTIN_SKILLS_SIDECAR_FILENAME));
    expect(() =>
      installBuiltinSkills({
        homeDir: tmpDir,
        targetDir: hostRoot,
        allowedRoots: [hostRoot],
        skillIds: ["team-collab-setup"],
      }),
    ).toThrow(/symlink/i);
    expect(fs.readFileSync(outsideSidecar, "utf8")).toBe("{}");
  });

  it("ignores __proto__/unknown sidecar keys and merges concurrent sidecar entries", () => {
    fs.mkdirSync(hostRoot, { recursive: true });
    const sidecarPath = path.join(hostRoot, BUILTIN_SKILLS_SIDECAR_FILENAME);
    fs.writeFileSync(
      sidecarPath,
      JSON.stringify({
        schemaVersion: 1,
        managedSkills: {
          __proto__: { version: "9.9.9", sha256: "bad", previousSha256s: [], updatedAt: "" },
          constructor: { version: "9.9.9", sha256: "bad", previousSha256s: [], updatedAt: "" },
          "unknown-skill": { version: "1.0.0", sha256: "abc", previousSha256s: [], updatedAt: "" },
          "team-collab-setup": {
            version: "0.9.0",
            sha256: "old-setup-sha",
            previousSha256s: ["older-setup-sha"],
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      }),
      "utf8",
    );

    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const res = installBuiltinSkills({
      homeDir: tmpDir,
      targetDir: hostRoot,
      allowedRoots: [hostRoot],
      skillIds: ["team-collab-tasks"],
    });
    expect(res.installed).toEqual(["team-collab-tasks"]);

    const written = JSON.parse(fs.readFileSync(sidecarPath, "utf8")) as {
      managedSkills: Record<string, { version: string; previousSha256s: string[] }>;
    };
    expect(Object.keys(written.managedSkills).sort()).toEqual([
      "team-collab-setup",
      "team-collab-tasks",
    ]);
    expect(written.managedSkills["team-collab-setup"]?.previousSha256s).toEqual([
      "older-setup-sha",
    ]);
  });

  it("enforces roster auth and canInstall on status RPC, preferSource=builtin preview, and preserves isHostAdmin on private skill writes", () => {
    const dataDir = path.join(tmpDir, "rt-data");
    const rtBotStore = new BotStore({ dataDir });
    const memoryStore = new BotMemoryStore(rtBotStore);
    const secretStore = new SecretStore({ dataDir });
    const runtime = new BotRuntime({
      botStore: rtBotStore,
      memoryStore,
      secretStore,
      getHostId: () => "srv_local",
      getRosterMembers: () => [
        { id: "admin", name: "Admin", email: "admin@acme.example", teams: ["core"], enabled: true },
        { id: "dev", name: "Dev", email: "dev@acme.example", teams: ["core"], enabled: true },
      ],
      getPolicies: () => ({ enforceWorktreeOnCreate: false, hostAdminMemberIds: ["admin"] }),
      hostSkillRoots: [hostRoot],
    });

    const bot = rtBotStore.upsertBot(
      makeBotDefinition({
        id: "ops-bot",
        scope: "team",
        teamSlug: "core",
        ownerMemberId: "admin",
        maintainerMemberIds: ["admin"],
        enabledBuiltinToolGroups: ["orchestration"],
        disabledBuiltinSkillIds: ["team-collab-setup"],
      }),
    );
    rtBotStore.ensureBotDir(bot.id, "# Soul", "", "# Agents");

    // Non-roster member rejected when botId is omitted
    expect(() =>
      runtime.getBuiltinSkillsStatus({
        actorMemberId: "stranger",
        targetDir: hostRoot,
      }),
    ).toThrow(/Permission denied/i);

    // canInstall reflects hostAdminMemberIds accurately
    const adminStatus = runtime.getBuiltinSkillsStatus({
      actorMemberId: "admin",
      targetDir: hostRoot,
    });
    expect(adminStatus.canInstall).toBe(true);

    const devStatus = runtime.getBuiltinSkillsStatus({
      actorMemberId: "dev",
      targetDir: hostRoot,
    });
    expect(devStatus.canInstall).toBe(false);

    // Override a built-in skill with a private skill and keep setup disabled
    rtBotStore.writePrivateSkill(
      bot.id,
      "team-collab-tasks",
      "---\nname: Private Tasks\ndescription: Custom\n---\n# Private Override\n",
    );

    const preferredOverride = runtime.readPrivateSkillFile({
      botId: bot.id,
      skillId: "team-collab-tasks",
      relPath: "SKILL.md",
      actorMemberId: "admin",
      preferSource: "builtin",
    });
    expect(preferredOverride.found).toBe(true);
    expect(preferredOverride.source).toBe("builtin");
    expect(preferredOverride.content).toContain("任务台账与双端汇报规程");

    const preferredDisabled = runtime.readPrivateSkillFile({
      botId: bot.id,
      skillId: "team-collab-setup",
      relPath: "SKILL.md",
      actorMemberId: "admin",
      preferSource: "builtin",
    });
    expect(preferredDisabled.found).toBe(true);
    expect(preferredDisabled.source).toBe("builtin");
    expect(preferredDisabled.disabled).toBe(true);
    expect(preferredDisabled.content).toContain("Team Collab 配置与排障指南");

    // Re-enable setup and verify savePrivateSkill preserves isHostAdmin for team-collab-setup
    rtBotStore.upsertBot({
      ...bot,
      disabledBuiltinSkillIds: [],
    });
    const saved = runtime.savePrivateSkill({
      botId: bot.id,
      skillId: "helper-note",
      markdown: "---\nname: Helper\ndescription: Note\n---\n# Helper\n",
      actorMemberId: "admin",
    });
    const setupAfterSave = saved.skills.find(
      (s) => s.id === "team-collab-setup" && s.source === "builtin",
    );
    expect(setupAfterSave?.enabled).toBe(true);

    memoryStore.close();
  });
});
