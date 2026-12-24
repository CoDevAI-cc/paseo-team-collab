// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  buildMemberKnowledgeEvolutionTargetPath,
  formatKnowledgeIndexBlock,
  KNOWLEDGE_INDEX_MAX_BYTES,
  parseKnowledgeEvolutionTargetPath,
} from "../server/bot-knowledge-access.js";
import { BotMemoryStore, buildBotPromptInstructions } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { assertRealpathInside, BotStore, normalizeKnowledgeRelPath } from "../server/bot-store.js";
import { BotTextOptimizer } from "../server/bot-text-optimizer.js";
import type { HubCredentials } from "../server/hub-credentials.js";
import { promoteSkillForBot } from "../server/hub-skill-promoter.js";
import { SecretStore } from "../server/secret-store.js";
import {
  BOT_KNOWLEDGE_MAX_TEAM_SLUGS,
  BOT_KNOWLEDGE_SCOPES,
  BotKnowledgeDocSummarySchema,
  BotKnowledgePolicySchema,
  BotKnowledgeScopeEnumSchema,
  BotKnowledgeScopeSchema,
  cloneDefaultBotKnowledgePolicy,
  DEFAULT_BOT_KNOWLEDGE_POLICY,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  MEMBER_ID_PATTERN,
  normalizeBotKnowledgeScope,
  normalizeBotKnowledgeTeamSlugs,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_SLUG_PATTERN,
  teamCollabBotsBrainReadRpc,
  teamCollabBotsKnowledgeDeleteRpc,
  teamCollabBotsKnowledgeListRpc,
  teamCollabBotsKnowledgeMoveRpc,
  teamCollabBotsKnowledgeReadRpc,
  teamCollabBotsKnowledgeSaveRpc,
  TeamCollabPoliciesSchema,
  teamCollabSettings,
  TeamCollabSettingsSchema,
  TeamMemberIdSchema,
  TeamMetadataEntrySchema,
  TeamSlugSchema,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import { makeBotDefinition, makeEvolutionProposal } from "./helpers/bot-fixtures.js";

const TEST_HUB: HubCredentials = {
  hubUrl: "https://hub.example.test",
  envCredential: "cdah_env_secret_knowledge_test_123456",
  envId: 42,
  envSlug: "dev-node",
};

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("knowledge four-layer scopes (PR-1)", () => {
  let tmpDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-k4-data-"));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-k4-outside-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  describe("schemas, JSON Schema, and zero-migration compatibility", () => {
    it("exports identity primitives and normalizes 'shared' to 'host' without .transform()", () => {
      expect(BOT_KNOWLEDGE_SCOPES).toEqual(["host", "team", "member", "bot"]);
      expect(MEMBER_ID_PATTERN.test("alice_01.dev-1")).toBe(true);
      expect(TEAM_SLUG_PATTERN.test("core-team")).toBe(true);
      expect(TeamMemberIdSchema.safeParse("alice").success).toBe(true);
      expect(TeamSlugSchema.safeParse("core").success).toBe(true);

      expect(BotKnowledgeScopeEnumSchema.parse("host")).toBe("host");
      expect(BotKnowledgeScopeEnumSchema.safeParse("shared").success).toBe(false);

      expect(BotKnowledgeScopeSchema.parse("shared")).toBe("host");
      expect(BotKnowledgeScopeSchema.parse("host")).toBe("host");
      expect(BotKnowledgeScopeSchema.parse("team")).toBe("team");
      expect(BotKnowledgeScopeSchema.parse("member")).toBe("member");
      expect(BotKnowledgeScopeSchema.parse("bot")).toBe("bot");
      expect(BotKnowledgeScopeSchema.safeParse("global").success).toBe(false);

      expect(normalizeBotKnowledgeScope("shared")).toBe("host");
      expect(normalizeBotKnowledgeScope("team")).toBe("team");

      expect(() => z.toJSONSchema(BotKnowledgeScopeSchema)).not.toThrow();
      expect(() => z.toJSONSchema(teamCollabSettings.schema)).not.toThrow();
      const settingsJsonSchema = z.toJSONSchema(teamCollabSettings.schema);
      expect(settingsJsonSchema).toMatchObject({
        type: "object",
        properties: expect.objectContaining({
          hostAdminMemberIds: expect.any(Object),
          teamMetadata: expect.any(Object),
        }),
      });
    });

    it("extends BotKnowledgePolicySchema with safe defaults, isolated clones, and slug normalization", () => {
      const legacyParsed = BotKnowledgePolicySchema.parse({
        mode: "hybrid",
        externalMcpIds: ["wiki-mcp"],
        includeHostShared: false,
      });
      expect(legacyParsed).toEqual({
        mode: "hybrid",
        externalMcpIds: ["wiki-mcp"],
        includeHostShared: false,
        includeTeamKnowledge: true,
        includeMemberKnowledge: true,
        teamSlugs: [],
      });

      const cloneA = cloneDefaultBotKnowledgePolicy();
      const cloneB = cloneDefaultBotKnowledgePolicy();
      expect(cloneA).toEqual(DEFAULT_BOT_KNOWLEDGE_POLICY);
      cloneA.teamSlugs.push("core");
      cloneA.externalMcpIds.push("mcp-1");
      expect(cloneB.teamSlugs).toEqual([]);
      expect(cloneB.externalMcpIds).toEqual([]);

      const tooManySlugs = Array.from(
        { length: BOT_KNOWLEDGE_MAX_TEAM_SLUGS + 3 },
        (_, i) => `team-${i}`,
      );
      const fallbackTooMany = BotKnowledgePolicySchema.parse({
        mode: "hub",
        includeTeamKnowledge: false,
        teamSlugs: tooManySlugs,
      });
      expect(fallbackTooMany.mode).toBe("hub");
      expect(fallbackTooMany.includeTeamKnowledge).toBe(false);
      expect(fallbackTooMany.teamSlugs).toEqual([]);

      const fallbackInvalid = BotKnowledgePolicySchema.parse({
        mode: "local",
        includeMemberKnowledge: false,
        teamSlugs: ["VALID_NOT_LOWER"],
      });
      expect(fallbackInvalid.includeMemberKnowledge).toBe(false);
      expect(fallbackInvalid.teamSlugs).toEqual([]);

      const normalized = normalizeBotKnowledgeTeamSlugs([
        "  Core ",
        "core",
        "INVALID SLUG",
        "../evil",
        "alpha",
        ...tooManySlugs,
      ]);
      expect(normalized).toHaveLength(BOT_KNOWLEDGE_MAX_TEAM_SLUGS);
      expect(normalized.slice(0, 4)).toEqual(["core", "alpha", "team-0", "team-1"]);
    });

    it("loads legacy bots-registry.json without migration", () => {
      const botsDir = path.join(tmpDir, "bots");
      fs.mkdirSync(botsDir, { recursive: true });
      fs.writeFileSync(
        path.join(botsDir, "bots-registry.json"),
        JSON.stringify({
          version: 1,
          bots: [
            {
              id: "legacy-bot",
              name: "Legacy Bot",
              ownerMemberId: "alice",
              knowledgePolicy: {
                mode: "local",
                externalMcpIds: ["ext-1"],
                includeHostShared: true,
              },
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          ],
          mcpTemplates: [],
        }),
      );

      const store = new BotStore({ dataDir: tmpDir });
      const loaded = store.getBot("legacy-bot");
      expect(loaded).not.toBeNull();
      expect(loaded?.knowledgePolicy).toEqual({
        mode: "local",
        externalMcpIds: ["ext-1"],
        includeHostShared: true,
        includeTeamKnowledge: true,
        includeMemberKnowledge: true,
        teamSlugs: [],
      });
    });

    it("validates TeamCollabSettingsSchema v1 hostAdminMemberIds and teamMetadata hubGroupId", () => {
      expect(teamCollabSettings.version).toBe(1);
      expect(DEFAULT_TEAM_COLLAB_SETTINGS.hostAdminMemberIds).toEqual([]);
      expect(DEFAULT_TEAM_COLLAB_SETTINGS.teamMetadata).toEqual({});

      const valid = TeamCollabSettingsSchema.parse({
        hostAdminMemberIds: ["alice", "bob"],
        teamMetadata: {
          core: {
            displayName: "Core Platform",
            description: "Shared runtime",
            hubGroupId: 108,
          },
        },
      });
      expect(valid.hostAdminMemberIds).toEqual(["alice", "bob"]);
      expect(valid.teamMetadata.core).toEqual({
        displayName: "Core Platform",
        description: "Shared runtime",
        hubGroupId: 108,
      });

      for (const badHubGroupId of [0, -5, 1.5, "108", null]) {
        const parsedEntry = TeamMetadataEntrySchema.parse({
          displayName: "Core",
          hubGroupId: badHubGroupId,
        });
        expect(parsedEntry.displayName).toBe("Core");
        expect(parsedEntry.hubGroupId).toBeUndefined();
      }

      const fallbackAdmins = TeamCollabSettingsSchema.parse({
        retentionDays: 30,
        hostAdminMemberIds: Array.from({ length: 65 }, (_, i) => `member-${i}`),
        teamMetadata: { "BAD SLUG": { displayName: "x" } },
      });
      expect(fallbackAdmins.retentionDays).toBe(30);
      expect(fallbackAdmins.hostAdminMemberIds).toEqual([]);
      expect(fallbackAdmins.teamMetadata).toEqual({});

      expect(
        TeamCollabPoliciesSchema.parse({ hostAdminMemberIds: ["alice"] }).hostAdminMemberIds,
      ).toEqual(["alice"]);
      expect(
        TeamCollabPoliciesSchema.safeParse({ hostAdminMemberIds: ["INVALID ID"] }).success,
      ).toBe(false);
    });

    it("parses knowledge RPC contracts and summary schema with scopeId and legacy alias", () => {
      const readIn = teamCollabBotsKnowledgeReadRpc.input.parse({
        scope: "shared",
        relPath: "knowledge/sop.md",
      });
      expect(readIn.scope).toBe("host");
      expect(readIn.scopeId).toBeUndefined();

      const readOut = teamCollabBotsKnowledgeReadRpc.output.parse({
        found: true,
        scope: "shared",
        relPath: "knowledge/sop.md",
        title: "SOP",
        whenToUse: "",
        content: "# SOP",
      });
      expect(readOut.scope).toBe("host");
      expect(readOut.scopeId).toBeNull();

      const saveIn = teamCollabBotsKnowledgeSaveRpc.input.parse({
        scope: "shared",
        scopeId: "ignored-check",
        relPath: "knowledge/sop.md",
        content: "# SOP",
        actorMemberId: "alice",
      });
      expect(saveIn.scope).toBe("host");
      expect(saveIn.scopeId).toBe("ignored-check");

      const deleteIn = teamCollabBotsKnowledgeDeleteRpc.input.parse({
        scope: "team",
        scopeId: "core",
        relPath: "knowledge/sop.md",
        actorMemberId: "alice",
      });
      expect(deleteIn.scope).toBe("team");
      expect(deleteIn.scopeId).toBe("core");

      const moveIn = teamCollabBotsKnowledgeMoveRpc.input.parse({
        fromScope: "shared",
        fromRelPath: "knowledge/sop.md",
        toScope: "team",
        toScopeId: "core",
        actorMemberId: "alice",
      });
      expect(moveIn.fromScope).toBe("host");
      expect(moveIn.toScope).toBe("team");
      expect(moveIn.toScopeId).toBe("core");
      expect(moveIn.toRelPath).toBeUndefined();
      expect(moveIn.overwrite).toBeUndefined();
      expect(() => z.toJSONSchema(teamCollabBotsKnowledgeMoveRpc.input)).not.toThrow();
      expect(() => z.toJSONSchema(teamCollabBotsKnowledgeMoveRpc.output)).not.toThrow();

      const summary = BotKnowledgeDocSummarySchema.parse({
        scope: "shared",
        scopeId: "core",
        relPath: "knowledge/sop.md",
        title: "SOP",
        bytes: 12,
        updatedAt: "2026-12-23T00:00:00.000Z",
        canEdit: false,
      });
      expect(summary.scope).toBe("host");
      expect(summary.scopeId).toBe("core");
      expect(summary.canEdit).toBe(false);
    });
  });

  describe("4-layer CRUD and POSIX permissions", () => {
    it("creates host/teams/members dirs with 0o700, does not create shared/, and CRUDs all 4 scopes", () => {
      const store = new BotStore({ dataDir: tmpDir });

      expect(fs.existsSync(store.knowledgeRootDir)).toBe(true);
      expect(fs.existsSync(store.hostKnowledgeDir)).toBe(true);
      expect(fs.existsSync(store.teamKnowledgeRootDir)).toBe(true);
      expect(fs.existsSync(store.memberKnowledgeRootDir)).toBe(true);
      expect(fs.existsSync(store.sharedKnowledgeDir)).toBe(false);

      const hostDoc = store.writeKnowledgeDoc("host", "ops/deploy.md", "# Deploy\nRun checks.");
      const teamDoc = store.writeKnowledgeDoc("team", "guides/api.md", "# API\nUse Zod.", "core");
      const memberDoc = store.writeKnowledgeDoc(
        "member",
        "notes/prefs.md",
        "# Prefs\nConcise.",
        "alice",
      );
      const botDoc = store.writeKnowledgeDoc(
        "bot",
        "runbooks/triage.md",
        "# Triage\nCheck.",
        "bot-1",
      );

      expect(hostDoc.scope).toBe("host");
      expect("scopeId" in hostDoc).toBe(false);
      expect(teamDoc.scope).toBe("team");
      expect(teamDoc.scopeId).toBe("core");
      expect(memberDoc.scope).toBe("member");
      expect(memberDoc.scopeId).toBe("alice");
      expect(botDoc.scope).toBe("bot");
      expect(botDoc.scopeId).toBe("bot-1");

      expect(store.readKnowledgeDoc("host", "ops/deploy.md")).toMatchObject({
        scope: "host",
        scopeId: null,
        relPath: "knowledge/ops/deploy.md",
      });
      expect(store.readKnowledgeDoc("team", "guides/api.md", "core")).toMatchObject({
        scope: "team",
        scopeId: "core",
        relPath: "knowledge/guides/api.md",
      });
      expect(store.readKnowledgeDoc("member", "notes/prefs.md", "alice")).toMatchObject({
        scope: "member",
        scopeId: "alice",
        relPath: "knowledge/notes/prefs.md",
      });
      expect(store.readKnowledgeDoc("bot", "runbooks/triage.md", "bot-1")).toMatchObject({
        scope: "bot",
        scopeId: "bot-1",
        relPath: "knowledge/runbooks/triage.md",
      });

      expect(store.listKnowledgeByScope("host").map((d) => d.relPath)).toEqual([
        "knowledge/ops/deploy.md",
      ]);
      expect(store.listTeamKnowledge("core").map((d) => d.scopeId)).toEqual(["core"]);
      expect(store.listMemberKnowledge("alice").map((d) => d.scopeId)).toEqual(["alice"]);
      expect(store.listBotKnowledge("bot-1").map((d) => d.scopeId)).toEqual(["bot-1"]);
      expect(store.listKnowledgeByScope("team", "core").map((d) => d.relPath)).toEqual([
        "knowledge/guides/api.md",
      ]);

      if (process.platform !== "win32") {
        expect(fs.statSync(store.hostKnowledgeDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(store.resolveTeamKnowledgeDir("core")).mode & 0o777).toBe(0o700);
        expect(fs.statSync(store.resolveMemberKnowledgeDir("alice")).mode & 0o777).toBe(0o700);
        expect(fs.statSync(path.join(store.hostKnowledgeDir, "ops")).mode & 0o777).toBe(0o700);
        expect(
          fs.statSync(path.join(store.hostKnowledgeDir, "ops", "deploy.md")).mode & 0o777,
        ).toBe(0o600);
        expect(
          fs.statSync(path.join(store.resolveTeamKnowledgeDir("core"), "guides", "api.md")).mode &
            0o777,
        ).toBe(0o600);
      }

      expect(store.deleteKnowledgeDoc("team", "guides/api.md", "core")).toBe(true);
      expect(store.deleteKnowledgeDoc("team", "guides/api.md", "core")).toBe(false);
      expect(store.listTeamKnowledge("core")).toEqual([]);
    });
  });

  describe("shared <-> host zero-migration compatibility", () => {
    it("merges host/ over legacy shared/, falls back on read, cleans regular file on write/delete, and ignores legacy symlink/dir on write", () => {
      const legacyDir = path.join(tmpDir, "knowledge", "shared");
      fs.mkdirSync(path.join(legacyDir, "nested"), { recursive: true });
      const legacyOnlyFile = path.join(legacyDir, "legacy.md");
      const collisionFile = path.join(legacyDir, "shared-and-host.md");
      const outsideTarget = path.join(outsideDir, "untouched.md");
      fs.writeFileSync(outsideTarget, "OUTSIDE");
      fs.writeFileSync(legacyOnlyFile, "# Legacy Only\nFrom shared.");
      fs.writeFileSync(collisionFile, "# Old Shared Version");

      const store = new BotStore({ dataDir: tmpDir });
      // No startup mv
      expect(fs.existsSync(legacyOnlyFile)).toBe(true);
      expect(fs.existsSync(path.join(store.hostKnowledgeDir, "legacy.md"))).toBe(false);

      store.writeKnowledgeDoc("host", "knowledge/shared-and-host.md", "# New Host Version");
      // Legacy collision file removed after host write
      expect(fs.existsSync(collisionFile)).toBe(false);

      // Re-seed collision file directly in shared/ to test list/read precedence
      fs.writeFileSync(collisionFile, "# Stale Shared Version");
      const listed = store.listHostKnowledge();
      expect(store.listSharedKnowledge()).toEqual(listed);
      expect(listed.map((d) => d.relPath)).toEqual([
        "knowledge/legacy.md",
        "knowledge/shared-and-host.md",
      ]);
      for (const item of listed) {
        expect(item.scope).toBe("host");
        expect("scopeId" in item).toBe(false);
      }
      expect(listed.find((d) => d.relPath === "knowledge/shared-and-host.md")?.title).toBe(
        "New Host Version",
      );

      expect(store.readKnowledgeDoc("host", "knowledge/legacy.md")).toMatchObject({
        scope: "host",
        scopeId: null,
        content: "# Legacy Only\nFrom shared.",
      });
      expect(store.readKnowledgeDoc("shared", "knowledge/legacy.md")).toMatchObject({
        scope: "host",
        scopeId: null,
        content: "# Legacy Only\nFrom shared.",
      });
      expect(store.readKnowledgeDoc("host", "knowledge/shared-and-host.md")?.content).toBe(
        "# New Host Version",
      );

      // Write promotes to host/ and removes legacy regular file
      store.writeKnowledgeDoc("shared", "knowledge/legacy.md", "# Updated Host Copy");
      expect(fs.existsSync(legacyOnlyFile)).toBe(false);
      expect(fs.readFileSync(path.join(store.hostKnowledgeDir, "legacy.md"), "utf8")).toBe(
        "# Updated Host Copy",
      );

      // Write ignores legacy symlink and legacy directory in shared/
      const legacySymlink = path.join(legacyDir, "link-doc.md");
      fs.symlinkSync(outsideTarget, legacySymlink);
      const legacySubDirAsFile = path.join(legacyDir, "dir-doc.md");
      fs.mkdirSync(legacySubDirAsFile, { recursive: true });

      store.writeKnowledgeDoc("host", "knowledge/link-doc.md", "# Safe Host Doc");
      store.writeKnowledgeDoc("host", "knowledge/dir-doc.md", "# Safe Host Dir Doc");
      expect(fs.lstatSync(legacySymlink).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(outsideTarget, "utf8")).toBe("OUTSIDE");
      expect(fs.lstatSync(legacySubDirAsFile).isDirectory()).toBe(true);

      // Delete cleans both sides and returns true for shared-only file
      const sharedOnlyDeletePath = path.join(legacyDir, "only-in-shared.md");
      fs.writeFileSync(sharedOnlyDeletePath, "# Remove Me");
      expect(store.deleteKnowledgeDoc("host", "knowledge/only-in-shared.md")).toBe(true);
      expect(fs.existsSync(sharedOnlyDeletePath)).toBe(false);

      fs.writeFileSync(collisionFile, "# Both Sides");
      expect(store.deleteKnowledgeDoc("shared", "knowledge/shared-and-host.md")).toBe(true);
      expect(fs.existsSync(collisionFile)).toBe(false);
      expect(fs.existsSync(path.join(store.hostKnowledgeDir, "shared-and-host.md"))).toBe(false);
    });
  });

  describe("security hardening", () => {
    it("rejects traversal and malformed relative paths and invalid scopeIds", () => {
      const badPaths = [
        "",
        "   ",
        "../secret.md",
        ".",
        "./a.md",
        "knowledge/./a.md",
        "knowledge//a.md",
        "a\0b.md",
        "/etc/passwd",
        "knowledge/",
        "knowledge",
        ".md",
        "knowledge/.md",
        "sub/.md",
        "a\\..\\b.md",
        "sub/doc/",
        123 as unknown as string,
      ];
      for (const bad of badPaths) {
        expect(
          () => normalizeKnowledgeRelPath(bad),
          `Expected rejection for ${String(bad)}`,
        ).toThrow();
      }
      expect(normalizeKnowledgeRelPath("ops\\deploy")).toBe("knowledge/ops/deploy.md");

      const store = new BotStore({ dataDir: tmpDir });
      expect(() => store.readKnowledgeDoc("host", "a.md", "unexpected")).toThrow(/scopeId/);
      expect(() => store.writeKnowledgeDoc("shared", "a.md", "# x", "unexpected")).toThrow(
        /scopeId/,
      );
      expect(() => store.deleteKnowledgeDoc("host", "a.md", "unexpected")).toThrow(/scopeId/);
      expect(() => store.readKnowledgeDoc("team", "a.md")).toThrow(/scopeId/);
      expect(() => store.readKnowledgeDoc("team", "a.md", "BAD TEAM")).toThrow();
      expect(() => store.readKnowledgeDoc("member", "a.md")).toThrow(/scopeId/);
      expect(() => store.readKnowledgeDoc("member", "a.md", "../alice")).toThrow();
      expect(() => store.readKnowledgeDoc("bot", "a.md")).toThrow(/scopeId/);
      expect(() => store.readKnowledgeDoc("bot", "a.md", "BAD_BOT")).toThrow();
    });

    it("blocks symlink escapes across assertRealpathInside and BotStore CRUD/list operations", () => {
      const secretFile = path.join(outsideDir, "secret.md");
      fs.writeFileSync(secretFile, "TOP SECRET");

      // Non-existent root under tmpDir resolves safely (macOS /var -> /private/var compatible)
      const nonexistentRoot = path.join(tmpDir, "missing-root", "nested");
      expect(() =>
        assertRealpathInside(nonexistentRoot, path.join(nonexistentRoot, "a.md")),
      ).not.toThrow();
      expect(() => assertRealpathInside(nonexistentRoot, path.join(outsideDir, "a.md"))).toThrow();

      const store = new BotStore({ dataDir: tmpDir });

      // 1. Symlinked file inside valid scope dir
      const linkedFile = path.join(store.hostKnowledgeDir, "evil.md");
      fs.symlinkSync(secretFile, linkedFile);
      expect(() => store.readKnowledgeDoc("host", "evil.md")).toThrow(/symlink/i);
      expect(() => store.writeKnowledgeDoc("host", "evil.md", "# overwrite")).toThrow(/symlink/i);
      expect(() => store.deleteKnowledgeDoc("host", "evil.md")).toThrow(/symlink/i);
      // List skips symlink entries inside a valid directory
      store.writeKnowledgeDoc("host", "good.md", "# Good");
      expect(store.listHostKnowledge().map((d) => d.relPath)).toEqual(["knowledge/good.md"]);
      fs.unlinkSync(linkedFile);

      // 2. Symlinked intermediate subdirectory
      const linkedSubdir = path.join(store.hostKnowledgeDir, "linked-sub");
      fs.symlinkSync(outsideDir, linkedSubdir);
      expect(() => store.readKnowledgeDoc("host", "linked-sub/secret.md")).toThrow(/symlink/i);
      expect(() => store.writeKnowledgeDoc("host", "linked-sub/new.md", "# x")).toThrow(/symlink/i);
      expect(() => store.deleteKnowledgeDoc("host", "linked-sub/secret.md")).toThrow(/symlink/i);
      expect(store.listHostKnowledge().map((d) => d.relPath)).toEqual(["knowledge/good.md"]);
      fs.unlinkSync(linkedSubdir);

      // 3. Existing directory at target rejected on write
      const dirTarget = path.join(store.hostKnowledgeDir, "already-dir.md");
      fs.mkdirSync(dirTarget);
      expect(() => store.writeKnowledgeDoc("host", "already-dir.md", "# x")).toThrow(
        /non-regular/i,
      );
      fs.rmdirSync(dirTarget);

      // 4. Symlinked scope roots (team, member, dangling shared)
      const teamLink = path.join(store.teamKnowledgeRootDir, "linked-team");
      fs.symlinkSync(outsideDir, teamLink);
      expect(() => store.listTeamKnowledge("linked-team")).toThrow(/symlink/i);
      expect(() => store.readKnowledgeDoc("team", "secret.md", "linked-team")).toThrow(/symlink/i);
      expect(() => store.writeKnowledgeDoc("team", "new.md", "# x", "linked-team")).toThrow(
        /symlink/i,
      );
      expect(() => store.deleteKnowledgeDoc("team", "secret.md", "linked-team")).toThrow(
        /symlink/i,
      );
      fs.unlinkSync(teamLink);

      const memberLink = path.join(store.memberKnowledgeRootDir, "linked-mem");
      fs.symlinkSync(outsideDir, memberLink);
      expect(() => store.listMemberKnowledge("linked-mem")).toThrow(/symlink/i);
      fs.unlinkSync(memberLink);

      // Dangling symlink at knowledge/shared
      fs.symlinkSync(path.join(outsideDir, "does-not-exist"), store.sharedKnowledgeDir);
      expect(() => store.listHostKnowledge()).toThrow(/symlink/i);
      expect(() => store.readKnowledgeDoc("host", "missing.md")).toThrow(/symlink/i);
      expect(() => store.deleteKnowledgeDoc("host", "missing.md")).toThrow(/symlink/i);
      fs.unlinkSync(store.sharedKnowledgeDir);

      // Verify outside secret remained untouched
      expect(fs.readFileSync(secretFile, "utf8")).toBe("TOP SECRET");
    });

    it("blocks scoped knowledge directories from Hub promotion and keeps payload .strict()-clean", async () => {
      const botStore = new BotStore({ dataDir: tmpDir });
      const memoryStore = new BotMemoryStore(botStore);
      const bot = botStore.upsertBot(
        makeBotDefinition({ id: "promo-bot", ownerMemberId: "alice" }),
      );
      const fetchMock = vi.fn<typeof fetch>();

      const forbiddenPaths = [
        "knowledge/members/alice/note.md",
        "knowledge/teams/core/guide.md",
        "knowledge/host/sop.md",
        "knowledge/shared/legacy.md",
        "members/alice/note.md",
        "teams/core/guide.md",
        "host/sop.md",
        "shared/legacy.md",
      ];
      for (let i = 0; i < forbiddenPaths.length; i += 1) {
        const created = memoryStore.createEvolutionProposal(
          makeEvolutionProposal({
            proposalId: `evo-block-${i}`,
            botId: bot.id,
            target: "knowledge",
            skillId: null,
            targetPath: forbiddenPaths[i]!,
          }),
        );
        const proposal = memoryStore.resolveEvolutionProposal({
          proposalId: created.proposalId,
          status: "accepted",
          decidedByMemberId: "alice",
        })!;
        const res = await promoteSkillForBot({
          botId: bot.id,
          botStore,
          memoryStore,
          proposalId: proposal.proposalId,
          loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
          fetchImpl: fetchMock,
        });
        expect(res).toMatchObject({ status: "blocked_local", code: "FORBIDDEN_TARGET" });
      }
      expect(fetchMock).not.toHaveBeenCalled();

      // Valid bot-scoped knowledge document still promotes cleanly with no scope/scopeId or knowledge/*.md
      botStore.writeKnowledgeDoc(
        "bot",
        "knowledge/deploy-guide.md",
        "# Deploy Guide\nRun checks.",
        bot.id,
      );
      const createdValid = memoryStore.createEvolutionProposal(
        makeEvolutionProposal({
          proposalId: "evo-bot-ok",
          botId: bot.id,
          target: "knowledge",
          skillId: null,
          targetPath: "knowledge/deploy-guide.md",
        }),
      );
      const validProposal = memoryStore.resolveEvolutionProposal({
        proposalId: createdValid.proposalId,
        status: "accepted",
        decidedByMemberId: "alice",
      })!;

      // Non-bot scope on proposal object is blocked locally before reading or calling fetch
      const origGetProposal = memoryStore.getEvolutionProposal.bind(memoryStore);
      const scopedSpy = vi.spyOn(memoryStore, "getEvolutionProposal").mockImplementation((id) => {
        const found = origGetProposal(id);
        if (found && id === validProposal.proposalId) {
          return Object.assign({}, found, { scope: "member" });
        }
        return found;
      });
      const nonBotRes = await promoteSkillForBot({
        botId: bot.id,
        botStore,
        memoryStore,
        proposalId: validProposal.proposalId,
        loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
        fetchImpl: fetchMock,
      });
      scopedSpy.mockRestore();
      expect(nonBotRes).toMatchObject({ status: "blocked_local", code: "FORBIDDEN_TARGET" });
      expect(fetchMock).not.toHaveBeenCalled();
      fetchMock.mockResolvedValueOnce(
        makeJsonResponse({
          ok: true,
          status: "staged_hub_local",
          deduplicated: false,
          candidate_id: "msc_1",
          staged_skill_id: "sk_1",
          skill_slug: "deploy-guide",
          content_hash: "sha_1",
          source_id: null,
          branch: null,
          commit_sha: null,
          pr_url: null,
          pr_number: null,
          manual_hint: null,
          warnings: [],
        }),
      );
      const okRes = await promoteSkillForBot({
        botId: bot.id,
        botStore,
        memoryStore,
        proposalId: validProposal.proposalId,
        loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
        fetchImpl: fetchMock,
      });
      expect(okRes).toMatchObject({ status: "ok" });
      const sentBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
        scope?: unknown;
        scopeId?: unknown;
        files: Array<{ path: string; content: string }>;
      };
      expect("scope" in sentBody).toBe(false);
      expect("scopeId" in sentBody).toBe(false);
      expect(sentBody.files.map((f) => f.path)).toEqual(["SKILL.md", "references/deploy-guide.md"]);

      memoryStore.close();
    });

    it("enables 4-layer BotRuntime CRUD while normalizing shared->host in runtime and bot_knowledge_read", async () => {
      const botStore = new BotStore({ dataDir: tmpDir });
      const memoryStore = new BotMemoryStore(botStore);
      const secretStore = new SecretStore({ dataDir: tmpDir });
      const runtime = new BotRuntime({
        botStore,
        memoryStore,
        secretStore,
        getHostId: () => "test-host",
        getRosterMembers: () => [
          {
            id: "alice",
            name: "Alice",
            email: "alice@acme.example",
            teams: ["core"],
            enabled: true,
          },
        ],
      });

      const bot = botStore.upsertBot(
        makeBotDefinition({
          id: "rt-bot",
          ownerMemberId: "alice",
          primaryAgentId: "ag_rt_1",
          knowledgePolicy: {
            ...DEFAULT_BOT_KNOWLEDGE_POLICY,
            includeHostShared: true,
            teamSlugs: ["core"],
          },
        }),
      );

      const savedTeam = runtime.saveKnowledge({
        scope: "team",
        scopeId: "core",
        relPath: "a.md",
        content: "# Team Core",
        actorMemberId: "alice",
      });
      expect(savedTeam.doc).toMatchObject({ scope: "team", scopeId: "core", canEdit: true });
      expect(
        runtime.readKnowledge({
          scope: "team",
          scopeId: "core",
          relPath: "a.md",
          actorMemberId: "alice",
        }),
      ).toMatchObject({ found: true, scope: "team", scopeId: "core", content: "# Team Core" });

      const savedMember = runtime.saveKnowledge({
        scope: "member",
        scopeId: "alice",
        relPath: "a.md",
        content: "# Member Alice",
        actorMemberId: "alice",
      });
      expect(savedMember.doc).toMatchObject({ scope: "member", scopeId: "alice", canEdit: true });
      expect(
        runtime.deleteKnowledge({
          scope: "team",
          scopeId: "core",
          relPath: "a.md",
          actorMemberId: "alice",
        }).deleted,
      ).toBe(true);

      const savedHost = runtime.saveKnowledge({
        scope: "shared",
        relPath: "knowledge/host-doc.md",
        content: "# Host Doc\nShared guide.",
        actorMemberId: "alice",
      });
      expect(savedHost.doc.scope).toBe("host");
      expect(
        runtime.readKnowledge({
          scope: "shared",
          relPath: "knowledge/host-doc.md",
          actorMemberId: "alice",
        }),
      ).toMatchObject({ found: true, scope: "host", scopeId: null });

      const savedBot = runtime.saveKnowledge({
        scope: "bot",
        botId: bot.id,
        relPath: "knowledge/bot-doc.md",
        content: "# Bot Doc\nPrivate.",
        actorMemberId: "alice",
      });
      expect(savedBot.doc.scope).toBe("bot");
      expect(
        runtime.readKnowledge({
          scope: "bot",
          botId: bot.id,
          relPath: "knowledge/bot-doc.md",
          actorMemberId: "alice",
        }),
      ).toMatchObject({ found: true, scope: "bot", scopeId: bot.id });

      const openRes = await runtime.handleAgentOpenBefore(
        {
          request: {
            agentId: bot.primaryAgentId!,
            workspaceId: null,
            provider: "antigravity/gemini-4-hydrogen",
            cwd: tmpDir,
            reason: "resume",
            purpose: "interactive",
            title: bot.name,
            background: false,
            labels: {},
            metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: bot.id },
            tools: [],
            env: {},
            mcpServers: {},
          },
        },
        { paseo: null, signal: new AbortController().signal } as unknown as PluginHookContext,
      );
      const readTool = openRes!.tools.find((t) => t.name === "bot_knowledge_read")!;
      const toolCtx = {
        agentId: bot.primaryAgentId!,
        signal: new AbortController().signal,
      } as unknown as Parameters<typeof readTool.execute>[1];
      const readLegacy = await readTool.execute(
        { scope: "shared", relPath: "knowledge/host-doc.md" },
        toolCtx,
      );
      expect(readLegacy.isError).toBeUndefined();
      expect(readLegacy.structuredContent).toMatchObject({ scope: "host", scopeId: null });

      botStore.patchBot(bot.id, (cur) => ({
        ...cur,
        knowledgePolicy: {
          ...cloneDefaultBotKnowledgePolicy(),
          includeHostShared: false,
        },
      }));
      const blockedHost = await readTool.execute(
        { scope: "shared", relPath: "knowledge/host-doc.md" },
        toolCtx,
      );
      expect(blockedHost.isError).toBe(true);

      runtime.deleteKnowledge({
        scope: "shared",
        relPath: "knowledge/host-doc.md",
        actorMemberId: "alice",
      });
      memoryStore.close();
    });
  });
});

describe("knowledge four-layer scopes (PR-2)", () => {
  let tmpDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-k4-pr2-"));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-k4-pr2-out-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it("normalizes an existing symlinked dataDir while still rejecting internal symlinks, dangling symlinks, and files", () => {
    const targetDataDir = path.join(outsideDir, "mounted-data");
    fs.mkdirSync(targetDataDir, { recursive: true, mode: 0o700 });
    const symlinkDataDir = path.join(tmpDir, "team-collab-link");
    fs.symlinkSync(targetDataDir, symlinkDataDir);

    const store = new BotStore({ dataDir: symlinkDataDir });
    expect(store.dataDir).toBe(fs.realpathSync(targetDataDir));

    const saved = store.writeKnowledgeDoc("host", "knowledge/ok.md", "# Real");
    expect(saved.scope).toBe("host");
    expect(store.readKnowledgeDoc("host", "knowledge/ok.md")?.content).toBe("# Real");

    // Internal symlinks inside the realpath-normalized dataDir must still be blocked
    const evilTarget = path.join(outsideDir, "secret.md");
    fs.writeFileSync(evilTarget, "SECRET");
    fs.symlinkSync(evilTarget, path.join(store.hostKnowledgeDir, "evil.md"));
    expect(() => store.readKnowledgeDoc("host", "knowledge/evil.md")).toThrow(/symlink/i);

    // Dangling symlink dataDir and regular file dataDir are rejected
    const danglingLink = path.join(tmpDir, "dangling-link");
    fs.symlinkSync(path.join(outsideDir, "does-not-exist"), danglingLink);
    expect(() => new BotStore({ dataDir: danglingLink })).toThrow(/dangling symlink/i);

    const regularFile = path.join(tmpDir, "not-a-dir");
    fs.writeFileSync(regularFile, "file");
    expect(() => new BotStore({ dataDir: regularFile })).toThrow(/non-directory/i);
  });

  it("enforces all 5 hard-isolation checkpoints across roster, teamSlugs, member, team-bot, and readBrain", async () => {
    let roster: TeamMemberProfile[] = [
      {
        id: "alice",
        name: "Alice",
        email: "alice@acme.example",
        teams: ["core", "ops"],
        enabled: true,
      },
      {
        id: "bob",
        name: "Bob",
        email: "bob@acme.example",
        teams: ["core"],
        enabled: true,
      },
      {
        id: "carol",
        name: "Carol",
        email: "carol@acme.example",
        teams: ["ops"],
        enabled: true,
      },
      {
        id: "disabled-admin",
        name: "Disabled",
        email: "disabled@acme.example",
        teams: ["core", "ops"],
        enabled: false,
      },
    ];
    let hostAdminMemberIds: string[] = ["bob"];

    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "test-host",
      getRosterMembers: () => roster,
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        hostAdminMemberIds,
      }),
    });

    // Seed 4-layer docs
    botStore.writeKnowledgeDoc("host", "knowledge/shared-guide.md", "# Host Guide\nHost body");
    botStore.writeKnowledgeDoc("team", "knowledge/playbook.md", "# Core Playbook", "core");
    botStore.writeKnowledgeDoc("team", "knowledge/playbook.md", "# Ops Playbook", "ops");
    botStore.writeKnowledgeDoc("member", "knowledge/personal.md", "# Alice Note", "alice");
    botStore.writeKnowledgeDoc("member", "knowledge/personal.md", "# Bob Note", "bob");

    const personalAlice = botStore.upsertBot(
      makeBotDefinition({
        id: "alice-bot",
        scope: "personal",
        ownerMemberId: "alice",
        primaryAgentId: "ag_alice",
        knowledgePolicy: {
          ...cloneDefaultBotKnowledgePolicy(),
          teamSlugs: ["core", "ops"],
        },
      }),
    );
    const coreTeamBot = botStore.upsertBot(
      makeBotDefinition({
        id: "core-team-bot",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
        maintainerMemberIds: [],
        primaryAgentId: "ag_core_team",
        knowledgePolicy: {
          ...cloneDefaultBotKnowledgePolicy(),
          teamSlugs: ["core"],
        },
      }),
    );
    const globalTeamBot = botStore.upsertBot(
      makeBotDefinition({
        id: "global-team-bot",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: null,
        primaryAgentId: "ag_global_team",
        knowledgePolicy: cloneDefaultBotKnowledgePolicy(),
      }),
    );

    // Checkpoint 1: roster > 0 requires enabled actorMemberId even for host/shared without botId
    expect(() => runtime.listKnowledge({ scope: "host", actorMemberId: null })).toThrow(
      /actorMemberId/i,
    );
    expect(() =>
      runtime.readKnowledge({
        scope: "shared",
        relPath: "knowledge/shared-guide.md",
        actorMemberId: "stranger",
      }),
    ).toThrow(/Permission denied/i);
    expect(() =>
      runtime.readKnowledge({
        scope: "host",
        relPath: "knowledge/shared-guide.md",
        actorMemberId: "disabled-admin",
      }),
    ).toThrow(/Permission denied/i);
    expect(() => runtime.readBrain({ botId: globalTeamBot.id, actorMemberId: "stranger" })).toThrow(
      /Permission denied/i,
    );
    expect(() => runtime.readBrain({ botId: globalTeamBot.id, actorMemberId: null })).toThrow(
      /actorMemberId/i,
    );

    // hostAdminMemberIds non-empty restricts host save/delete even if caller is role="admin"
    expect(() =>
      runtime.saveKnowledge({
        scope: "host",
        relPath: "knowledge/new.md",
        content: "# No",
        actorMemberId: "alice",
      }),
    ).toThrow(/not authorized to modify host knowledge/i);
    expect(() =>
      runtime.deleteKnowledge({
        scope: "shared",
        relPath: "knowledge/shared-guide.md",
        actorMemberId: "alice",
      }),
    ).toThrow(/not authorized to modify host knowledge/i);
    expect(
      runtime.saveKnowledge({
        scope: "host",
        relPath: "knowledge/bob-host.md",
        content: "# By Bob",
        actorMemberId: "bob",
      }).doc.canEdit,
    ).toBe(true);
    expect(
      runtime.deleteKnowledge({
        scope: "host",
        relPath: "knowledge/bob-host.md",
        actorMemberId: "bob",
      }).deleted,
    ).toBe(true);

    // Disabled member in hostAdminMemberIds is still blocked
    hostAdminMemberIds = ["disabled-admin"];
    expect(() =>
      runtime.saveKnowledge({
        scope: "host",
        relPath: "knowledge/x.md",
        content: "# No",
        actorMemberId: "disabled-admin",
      }),
    ).toThrow(/Permission denied/i);

    // Empty hostAdminMemberIds restores write access for all enabled members
    hostAdminMemberIds = [];
    expect(
      runtime.saveKnowledge({
        scope: "host",
        relPath: "knowledge/alice-host.md",
        content: "# By Alice",
        actorMemberId: "alice",
      }).ok,
    ).toBe(true);
    runtime.deleteKnowledge({
      scope: "host",
      relPath: "knowledge/alice-host.md",
      actorMemberId: "alice",
    });

    // Checkpoint 3: member scope hard isolation (admin & hostAdminMemberIds cannot cross-access)
    hostAdminMemberIds = ["alice"];
    for (const op of [
      () => runtime.listKnowledge({ scope: "member", scopeId: "bob", actorMemberId: "alice" }),
      () =>
        runtime.readKnowledge({
          scope: "member",
          scopeId: "bob",
          relPath: "knowledge/personal.md",
          actorMemberId: "alice",
        }),
      () =>
        runtime.saveKnowledge({
          scope: "member",
          scopeId: "bob",
          relPath: "knowledge/hack.md",
          content: "# Nope",
          actorMemberId: "alice",
        }),
      () =>
        runtime.deleteKnowledge({
          scope: "member",
          scopeId: "bob",
          relPath: "knowledge/personal.md",
          actorMemberId: "alice",
        }),
    ]) {
      expect(op).toThrow(/Permission denied/i);
    }
    expect(
      runtime.readKnowledge({
        scope: "member",
        scopeId: "alice",
        relPath: "knowledge/personal.md",
        actorMemberId: "alice",
      }).found,
    ).toBe(true);

    // Team scope ACL: cross-team read/write blocked even for admin
    expect(() =>
      runtime.readKnowledge({
        scope: "team",
        scopeId: "ops",
        relPath: "knowledge/playbook.md",
        actorMemberId: "bob",
      }),
    ).toThrow(/not a member of team/i);

    // Checkpoint 2: createBot / updateBot / saveBrain validate teamSlugs <= owner.teams & team-bot rules
    await expect(
      runtime.createBot(
        {
          name: "Bad Personal",
          templateId: "conductor",
          scope: "personal",
          actorMemberId: "bob",
          knowledgePolicy: {
            ...cloneDefaultBotKnowledgePolicy(),
            teamSlugs: ["ops"],
          },
        },
        null,
      ),
    ).rejects.toThrow(/not in owner/i);
    expect(() =>
      runtime.saveBrain({
        botId: personalAlice.id,
        actorMemberId: "alice",
        knowledgePolicy: {
          ...cloneDefaultBotKnowledgePolicy(),
          teamSlugs: ["finance"],
        },
      }),
    ).toThrow(/not in owner/i);
    expect(() =>
      runtime.saveBrain({
        botId: globalTeamBot.id,
        actorMemberId: "alice",
        knowledgePolicy: {
          ...cloneDefaultBotKnowledgePolicy(),
          teamSlugs: ["core"],
        },
      }),
    ).toThrow(/host-wide team bot/i);
    expect(() =>
      runtime.saveBrain({
        botId: coreTeamBot.id,
        actorMemberId: "alice",
        knowledgePolicy: {
          ...cloneDefaultBotKnowledgePolicy(),
          teamSlugs: ["ops"],
        },
      }),
    ).toThrow(/outside 'core'/i);

    // Checkpoint 5: readBrain secondary check (actor in team) + per-doc canEdit + writableKnowledgeTargets
    hostAdminMemberIds = ["alice"];
    const bobCoreBrain = runtime.readBrain({ botId: coreTeamBot.id, actorMemberId: "bob" });
    expect(teamCollabBotsBrainReadRpc.output.safeParse(bobCoreBrain).success).toBe(true);
    expect(bobCoreBrain.canEdit).toBe(false);
    // Bob is in core (can edit team:core), not hostAdmin (cannot edit host), not bot maintainer (cannot edit bot), and team bot never exposes member
    expect(bobCoreBrain.writableKnowledgeTargets).toEqual([{ scope: "team", scopeId: "core" }]);
    expect(
      bobCoreBrain.knowledgeDocs?.find((d) => d.scope === "team" && d.scopeId === "core")?.canEdit,
    ).toBe(true);
    expect(bobCoreBrain.knowledgeDocs?.find((d) => d.scope === "host")?.canEdit).toBe(false);
    expect(bobCoreBrain.knowledgeDocs?.some((d) => d.scope === "member")).toBe(false);

    // Checkpoint 2 + 5 dynamic revocation: remove alice from "ops" AND "core" without touching bot configs
    roster = roster.map((m) => (m.id === "alice" ? { ...m, teams: ["core"] } : m));
    const alicePersonalAfterDropOps = runtime.readBrain({
      botId: personalAlice.id,
      actorMemberId: "alice",
    });
    expect(
      alicePersonalAfterDropOps.knowledgeDocs
        ?.filter((d) => d.scope === "team")
        .map((d) => d.scopeId),
    ).toEqual(["core"]);
    expect(alicePersonalAfterDropOps.writableKnowledgeTargets).toEqual([
      { scope: "host", scopeId: null },
      { scope: "team", scopeId: "core" },
      { scope: "member", scopeId: "alice" },
      { scope: "bot", scopeId: personalAlice.id },
    ]);

    // Remove alice from "core" too -> coreTeamBot still has alice as owner, but alice's readBrain hides core team docs!
    roster = roster.map((m) => (m.id === "alice" ? { ...m, teams: [] } : m));
    const aliceCoreBrainNoTeam = runtime.readBrain({
      botId: coreTeamBot.id,
      actorMemberId: "alice",
    });
    expect(aliceCoreBrainNoTeam.knowledgeDocs?.some((d) => d.scope === "team")).toBe(false);
    expect(aliceCoreBrainNoTeam.writableKnowledgeTargets).toEqual([
      { scope: "host", scopeId: null },
      { scope: "bot", scopeId: coreTeamBot.id },
    ]);

    // Checkpoint 4: Team bot hard-blocks member; global team bot (teamSlug=null) hard-blocks team & member
    const openCore = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: coreTeamBot.primaryAgentId!,
          workspaceId: null,
          provider: "antigravity/gemini-4-hydrogen",
          cwd: tmpDir,
          reason: "resume",
          purpose: "interactive",
          title: coreTeamBot.name,
          background: false,
          labels: {},
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: coreTeamBot.id },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: null, signal: new AbortController().signal } as unknown as PluginHookContext,
    );
    const coreTools = new Map(openCore!.tools.map((t) => [t.name, t]));
    const toolCtx = {
      agentId: coreTeamBot.primaryAgentId!,
      signal: new AbortController().signal,
    } as unknown as Parameters<NonNullable<ReturnType<typeof coreTools.get>>["execute"]>[1];

    // Tool JSON Schema checks (no memberId/botId exposed; z.toJSONSchema succeeds)
    for (const toolName of ["bot_knowledge_list", "bot_knowledge_read", "bot_propose_evolution"]) {
      const tool = coreTools.get(toolName)!;
      const jsonSchema = z.toJSONSchema(tool.input as z.ZodTypeAny) as {
        properties?: Record<string, unknown>;
      };
      expect(jsonSchema.properties).not.toHaveProperty("memberId");
      expect(jsonSchema.properties).not.toHaveProperty("botId");
    }

    const coreList = await coreTools.get("bot_knowledge_list")!.execute({}, toolCtx);
    expect(
      (coreList.structuredContent as { docs: Array<{ scope: string }> }).docs.some(
        (d) => d.scope === "member",
      ),
    ).toBe(false);
    const coreMemberRead = await coreTools
      .get("bot_knowledge_read")!
      .execute({ scope: "member", relPath: "knowledge/personal.md" }, toolCtx);
    expect(coreMemberRead.isError).toBe(true);

    const openGlobal = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: globalTeamBot.primaryAgentId!,
          workspaceId: null,
          provider: "antigravity/gemini-4-hydrogen",
          cwd: tmpDir,
          reason: "resume",
          purpose: "interactive",
          title: globalTeamBot.name,
          background: false,
          labels: {},
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: globalTeamBot.id },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: null, signal: new AbortController().signal } as unknown as PluginHookContext,
    );
    const globalTools = new Map(openGlobal!.tools.map((t) => [t.name, t]));
    const globalCtx = {
      agentId: globalTeamBot.primaryAgentId!,
      signal: new AbortController().signal,
    } as unknown as Parameters<NonNullable<ReturnType<typeof globalTools.get>>["execute"]>[1];
    const globalTeamRead = await globalTools
      .get("bot_knowledge_read")!
      .execute({ scope: "team", relPath: "knowledge/playbook.md" }, globalCtx);
    expect(globalTeamRead.isError).toBe(true);
    const globalList = await globalTools.get("bot_knowledge_list")!.execute({}, globalCtx);
    expect(
      (globalList.structuredContent as { docs: Array<{ scope: string }> }).docs.every(
        (d) => d.scope === "host" || d.scope === "bot",
      ),
    ).toBe(true);

    // Single-user unconfigured roster mode (roster.length === 0) matches repo conventions while member keeps scopeId === actorMemberId
    const singleRuntime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "single-host",
      getRosterMembers: () => [],
    });
    expect(
      singleRuntime.readKnowledge({
        scope: "team",
        scopeId: "core",
        relPath: "knowledge/playbook.md",
      }).found,
    ).toBe(true);
    expect(() =>
      singleRuntime.readKnowledge({
        scope: "member",
        scopeId: "bob",
        relPath: "knowledge/personal.md",
        actorMemberId: "alice",
      }),
    ).toThrow(/Permission denied/i);

    expect(
      teamCollabBotsKnowledgeListRpc.output.safeParse(
        runtime.listKnowledge({ botId: bobCoreBrain.bot.id, actorMemberId: "bob" }),
      ).success,
    ).toBe(true);

    memoryStore.close();
  });

  it("resolves bot_knowledge_read priority, multi-team ambiguity, shared alias, and BotTextOptimizer", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    let roster: TeamMemberProfile[] = [
      {
        id: "alice",
        name: "Alice",
        email: "alice@acme.example",
        teams: ["beta", "alpha"],
        enabled: true,
      },
    ];
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "test-host",
      getRosterMembers: () => roster,
    });

    const bot = botStore.upsertBot(
      makeBotDefinition({
        id: "priority-bot",
        scope: "personal",
        ownerMemberId: "alice",
        primaryAgentId: "ag_prio",
        knowledgePolicy: {
          ...cloneDefaultBotKnowledgePolicy(),
          teamSlugs: ["beta", "alpha"],
        },
      }),
    );

    // Multi-team collision on conflict.md (not in bot or member)
    botStore.writeKnowledgeDoc("host", "knowledge/conflict.md", "# Host Conflict");
    botStore.writeKnowledgeDoc("team", "knowledge/conflict.md", "# Alpha Conflict", "alpha");
    botStore.writeKnowledgeDoc("team", "knowledge/conflict.md", "# Beta Conflict", "beta");

    // Full 4-layer collision on layered.md: bot > member > team > host
    botStore.writeKnowledgeDoc("host", "knowledge/layered.md", "# Host Layered");
    botStore.writeKnowledgeDoc("team", "knowledge/layered.md", "# Alpha Layered", "alpha");
    botStore.writeKnowledgeDoc("member", "knowledge/layered.md", "# Member Layered", "alice");
    botStore.writeKnowledgeDoc("bot", "knowledge/layered.md", "# Bot Layered", bot.id);

    // Host-only doc
    botStore.writeKnowledgeDoc("host", "knowledge/host-only.md", "# Host Only");

    const openRes = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: bot.primaryAgentId!,
          workspaceId: null,
          provider: "antigravity/gemini-4-hydrogen",
          cwd: tmpDir,
          reason: "resume",
          purpose: "interactive",
          title: bot.name,
          background: false,
          labels: {},
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: bot.id },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: null, signal: new AbortController().signal } as unknown as PluginHookContext,
    );
    const tools = new Map(openRes!.tools.map((t) => [t.name, t]));
    const toolCtx = {
      agentId: bot.primaryAgentId!,
      signal: new AbortController().signal,
    } as unknown as Parameters<NonNullable<ReturnType<typeof tools.get>>["execute"]>[1];

    // 1. Omitted scope resolves bot > member > team > host
    const prioBot = await tools
      .get("bot_knowledge_read")!
      .execute({ relPath: "knowledge/layered.md" }, toolCtx);
    expect(prioBot.text).toBe("# Bot Layered");

    // Delete bot doc -> resolves member
    botStore.deleteKnowledgeDoc("bot", "knowledge/layered.md", bot.id);
    const prioMember = await tools
      .get("bot_knowledge_read")!
      .execute({ relPath: "knowledge/layered.md" }, toolCtx);
    expect(prioMember.text).toBe("# Member Layered");

    // Explicit scope='host' or 'shared' does NOT fall back; explicit 'bot' does NOT fall back to host-only
    const explicitHost = await tools
      .get("bot_knowledge_read")!
      .execute({ scope: "shared", relPath: "knowledge/layered.md" }, toolCtx);
    expect(explicitHost.text).toBe("# Host Layered");
    expect(explicitHost.structuredContent).toMatchObject({ scope: "host", scopeId: null });

    const noFallbackBot = await tools
      .get("bot_knowledge_read")!
      .execute({ scope: "bot", relPath: "knowledge/host-only.md" }, toolCtx);
    expect(noFallbackBot.isError).toBe(true);

    // 2. Multi-team collision returns structured candidates and does NOT fall back to host
    const ambiguousRes = await tools
      .get("bot_knowledge_read")!
      .execute({ relPath: "knowledge/conflict.md" }, toolCtx);
    expect(ambiguousRes.isError).toBe(true);
    expect(ambiguousRes.structuredContent).toMatchObject({
      ambiguous: true,
      scope: "team",
      relPath: "knowledge/conflict.md",
      candidates: [
        expect.objectContaining({ teamSlug: "alpha" }),
        expect.objectContaining({ teamSlug: "beta" }),
      ],
    });

    const disambiguated = await tools
      .get("bot_knowledge_read")!
      .execute({ scope: "team", teamSlug: "beta", relPath: "knowledge/conflict.md" }, toolCtx);
    expect(disambiguated.text).toBe("# Beta Conflict");

    // 3. bot_knowledge_list teamSlug filter & shared alias
    const listedAlpha = await tools
      .get("bot_knowledge_list")!
      .execute({ scope: "team", teamSlug: "alpha" }, toolCtx);
    expect(
      (listedAlpha.structuredContent as { docs: Array<{ scopeId?: string }> }).docs.every(
        (d) => d.scopeId === "alpha",
      ),
    ).toBe(true);

    // 4. BotTextOptimizer sees 4-layer scoped tags and reflects dynamic roster removal
    const optimizer = new BotTextOptimizer({
      botStore,
      getRosterMembers: () => roster,
    });
    let capturedPrompt = "";
    await optimizer.optimize(
      {
        botId: bot.id,
        actorMemberId: "alice",
        fieldKind: "bot_knowledge",
        currentText: "# Draft",
      },
      {
        agents: {
          create: async (req: { prompt?: string }) => {
            capturedPrompt = req.prompt ?? "";
            return {
              id: "opt_ag",
              waitForFinish: async () => ({ status: "completed", lastMessage: "# Draft" }),
            };
          },
          delete: async () => {},
        },
      } as unknown as PluginHookContext["paseo"],
    );
    expect(capturedPrompt).toContain("[team:alpha]");
    expect(capturedPrompt).toContain("[member:@alice]");

    // Dynamically remove alpha from alice -> BotTextOptimizer immediately drops [team:alpha]
    roster = [
      { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["beta"], enabled: true },
    ];
    await optimizer.optimize(
      {
        botId: bot.id,
        actorMemberId: "alice",
        fieldKind: "bot_knowledge",
        currentText: "# Draft",
      },
      {
        agents: {
          create: async (req: { prompt?: string }) => {
            capturedPrompt = req.prompt ?? "";
            return {
              id: "opt_ag_2",
              waitForFinish: async () => ({ status: "completed", lastMessage: "# Draft" }),
            };
          },
          delete: async () => {},
        },
      } as unknown as PluginHookContext["paseo"],
    );
    expect(capturedPrompt).not.toContain("[team:alpha]");
    expect(capturedPrompt).toContain("[team:beta]");

    memoryStore.close();
  });

  it("formats [Knowledge Index] in 4 ordered groups with 6144B bottom-up floors, round-robin teams, and rollover", () => {
    const bot = makeBotDefinition({
      id: "index-bot",
      scope: "personal",
      ownerMemberId: "alice",
      knowledgePolicy: {
        ...cloneDefaultBotKnowledgePolicy(),
        teamSlugs: ["alpha", "beta"],
      },
    });

    // 1. Display order host -> team (teamSlug asc) -> member -> bot, preserving same relPath
    const docs = [
      {
        scope: "bot" as const,
        scopeId: bot.id,
        relPath: "knowledge/same.md",
        title: "Bot Copy",
        whenToUse: "bot override",
        bytes: 10,
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
      {
        scope: "member" as const,
        scopeId: "alice",
        relPath: "knowledge/same.md",
        title: "Member Copy",
        whenToUse: "member note",
        bytes: 10,
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
      {
        scope: "team" as const,
        scopeId: "zeta",
        relPath: "knowledge/same.md",
        title: "Zeta Copy",
        whenToUse: "zeta team",
        bytes: 10,
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
      {
        scope: "team" as const,
        scopeId: "alpha",
        relPath: "knowledge/same.md",
        title: "Alpha Copy",
        whenToUse: "alpha team",
        bytes: 10,
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
      {
        scope: "host" as const,
        relPath: "knowledge/same.md",
        title: "Host Copy",
        whenToUse: "host default",
        bytes: 10,
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
    ];

    const prompt = buildBotPromptInstructions({
      bot,
      soulMarkdown: "# Soul",
      coreMemoryMarkdown: "",
      externalMemoryMcpNames: [],
      knowledgeDocs: docs,
    });
    expect(prompt).toContain("bot > member > team > host");
    const hostPos = prompt.indexOf("- [host] knowledge/same.md");
    const alphaPos = prompt.indexOf("- [team:alpha] knowledge/same.md");
    const zetaPos = prompt.indexOf("- [team:zeta] knowledge/same.md");
    const memberPos = prompt.indexOf("- [member:@alice] knowledge/same.md");
    const botPos = prompt.indexOf("- [bot] knowledge/same.md");
    expect(hostPos).toBeGreaterThan(-1);
    expect(alphaPos).toBeGreaterThan(hostPos);
    expect(zetaPos).toBeGreaterThan(alphaPos);
    expect(memberPos).toBeGreaterThan(zetaPos);
    expect(botPos).toBeGreaterThan(memberPos);

    // 2. 6144B cap + guaranteed floor per layer + round-robin fair team split
    const makePadDocs = (
      scope: "host" | "team" | "member" | "bot",
      count: number,
      scopeId?: string,
    ) =>
      Array.from({ length: count }, (_, i) => ({
        scope,
        ...(scopeId ? { scopeId } : {}),
        relPath: `knowledge/doc-${String(i).padStart(2, "0")}.md`,
        title: `Title ${i}`,
        whenToUse: `Use case ${"x".repeat(80)} #${i}`,
        bytes: 200,
        updatedAt: "2026-12-20T00:00:00.000Z",
      }));

    const heavyDocs = [
      ...makePadDocs("host", 25),
      ...makePadDocs("team", 15, "alpha"),
      ...makePadDocs("team", 15, "beta"),
      ...makePadDocs("member", 25, "alice"),
      ...makePadDocs("bot", 25, bot.id),
    ];

    const heavyBlock = formatKnowledgeIndexBlock({
      bot,
      knowledgeDocs: heavyDocs,
    })!;
    expect(Buffer.byteLength(heavyBlock, "utf8")).toBeLessThanOrEqual(KNOWLEDGE_INDEX_MAX_BYTES);
    expect(Buffer.byteLength(heavyBlock, "utf8")).toBeGreaterThan(4096);
    expect(heavyBlock).toContain("[host]");
    expect(heavyBlock).toContain("[team:alpha]");
    expect(heavyBlock).toContain("[team:beta]");
    expect(heavyBlock).toContain("[member:@alice]");
    expect(heavyBlock).toContain("[bot]");

    const alphaCount = (heavyBlock.match(/\[team:alpha\]/g) ?? []).length;
    const betaCount = (heavyBlock.match(/\[team:beta\]/g) ?? []).length;
    expect(Math.abs(alphaCount - betaCount)).toBeLessThanOrEqual(1);

    // 3. Rollover: when member and host are empty, unused floor rolls to bot first (> 1536B)
    const botHeavyBlock = formatKnowledgeIndexBlock({
      bot,
      knowledgeDocs: makePadDocs("bot", 40, bot.id),
    })!;
    expect(Buffer.byteLength(botHeavyBlock, "utf8")).toBeLessThanOrEqual(KNOWLEDGE_INDEX_MAX_BYTES);
    expect(Buffer.byteLength(botHeavyBlock, "utf8")).toBeGreaterThan(4500);
  });

  it("supports personal bot scope='member' evolution proposals with owner approval while rejecting host/team/team-bot-member", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "test-host",
      getRosterMembers: () => [
        { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
        { id: "bob", name: "Bob", email: "bob@acme.example", teams: ["core"], enabled: true },
      ],
    });

    const personalBot = botStore.upsertBot(
      makeBotDefinition({
        id: "alice-evo-bot",
        scope: "personal",
        ownerMemberId: "alice",
        primaryAgentId: "ag_evo_alice",
      }),
    );
    const teamBot = botStore.upsertBot(
      makeBotDefinition({
        id: "core-evo-bot",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
        primaryAgentId: "ag_evo_team",
      }),
    );

    const openPersonal = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: personalBot.primaryAgentId!,
          workspaceId: null,
          provider: "antigravity/gemini-4-hydrogen",
          cwd: tmpDir,
          reason: "resume",
          purpose: "interactive",
          title: personalBot.name,
          background: false,
          labels: {},
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: personalBot.id },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: null, signal: new AbortController().signal } as unknown as PluginHookContext,
    );
    const proposePersonal = openPersonal!.tools.find((t) => t.name === "bot_propose_evolution")!;
    const personalCtx = {
      agentId: personalBot.primaryAgentId!,
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof proposePersonal.execute>[1];

    // Forbidden scopes & path smuggling
    for (const badInput of [
      { scope: "host", targetPath: "knowledge/a.md" },
      { scope: "shared", targetPath: "knowledge/a.md" },
      { scope: "team", targetPath: "knowledge/a.md" },
      { scope: "bot", targetPath: "knowledge/members/bob/secret.md" },
    ]) {
      const res = await proposePersonal.execute(
        {
          target: "knowledge",
          title: "Forbidden",
          rationale: "test",
          proposedMarkdown: "# Content",
          ...badInput,
        },
        personalCtx,
      );
      expect(res.isError).toBe(true);
    }

    const forgedHost = await proposePersonal.execute(
      {
        target: "knowledge",
        scope: "bot",
        targetPath: "knowledge/host/secret.md",
        title: "Forged Host",
        rationale: "test",
        proposedMarkdown: "# Content",
      },
      personalCtx,
    );
    expect(forgedHost.isError).toBe(true);

    // Team bot cannot propose member knowledge
    const openTeam = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: teamBot.primaryAgentId!,
          workspaceId: null,
          provider: "antigravity/gemini-4-hydrogen",
          cwd: tmpDir,
          reason: "resume",
          purpose: "interactive",
          title: teamBot.name,
          background: false,
          labels: {},
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: teamBot.id },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: null, signal: new AbortController().signal } as unknown as PluginHookContext,
    );
    const proposeTeam = openTeam!.tools.find((t) => t.name === "bot_propose_evolution")!;
    const teamCtx = {
      agentId: teamBot.primaryAgentId!,
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof proposeTeam.execute>[1];
    const teamMemberProposal = await proposeTeam.execute(
      {
        target: "knowledge",
        scope: "member",
        targetPath: "knowledge/prefs.md",
        title: "Team member attempt",
        rationale: "test",
        proposedMarkdown: "# Content",
      },
      teamCtx,
    );
    expect(teamMemberProposal.isError).toBe(true);

    // Personal bot proposes scope='member' -> queued, NOT written to disk yet
    const queued = await proposePersonal.execute(
      {
        target: "knowledge",
        scope: "member",
        targetPath: "knowledge/workflow.md",
        title: "Alice Workflow",
        rationale: "Capture personal workflow",
        proposedMarkdown: "# Alice Workflow\nStep 1",
      },
      personalCtx,
    );
    expect(queued.isError).toBeUndefined();
    const proposalId = (
      queued.structuredContent as { proposal: { proposalId: string; targetPath: string } }
    ).proposal.proposalId;
    expect(
      (queued.structuredContent as { proposal: { targetPath: string } }).proposal.targetPath,
    ).toBe("knowledge/members/alice/workflow.md");
    expect(botStore.readKnowledgeDoc("member", "knowledge/workflow.md", "alice")).toBeNull();

    // Non-owner Bob cannot approve
    expect(() =>
      runtime.resolveEvolutionProposal({
        botId: personalBot.id,
        proposalId,
        decision: "accept",
        actorMemberId: "bob",
      }),
    ).toThrow(/Permission denied/i);

    // Owner Alice approves -> written to knowledge/members/alice/workflow.md
    const accepted = runtime.resolveEvolutionProposal({
      botId: personalBot.id,
      proposalId,
      decision: "accept",
      actorMemberId: "alice",
    });
    expect(accepted.proposal.status).toBe("accepted");
    expect(botStore.readKnowledgeDoc("member", "knowledge/workflow.md", "alice")?.content).toBe(
      "# Alice Workflow\nStep 1",
    );

    // Accepted member knowledge proposal remains blocked from Hub promotion
    const fetchSpy = vi.fn(async () => makeJsonResponse({ ok: true }));
    const promoteRes = await promoteSkillForBot({
      botId: personalBot.id,
      botStore,
      memoryStore,
      memberId: "alice",
      proposalId,
      loadCredentials: () => ({ ok: true, hub: TEST_HUB }),
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(promoteRes).toMatchObject({ status: "blocked_local", code: "FORBIDDEN_TARGET" });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Batch accept also works for member knowledge proposals
    const queued2 = await proposePersonal.execute(
      {
        target: "knowledge",
        scope: "member",
        targetPath: "knowledge/batch-note.md",
        title: "Batch Note",
        rationale: "Capture batch note",
        proposedMarkdown: "# Batch Note",
      },
      personalCtx,
    );
    const proposal2Id = (queued2.structuredContent as { proposal: { proposalId: string } }).proposal
      .proposalId;
    const batchRes = runtime.batchAcceptEvolutionProposals({
      botId: personalBot.id,
      proposalIds: [proposal2Id],
      actorMemberId: "alice",
    });
    expect(batchRes.accepted).toHaveLength(1);
    expect(botStore.readKnowledgeDoc("member", "knowledge/batch-note.md", "alice")?.content).toBe(
      "# Batch Note",
    );

    memoryStore.close();
  });

  it("closes review findings: scopeId-only bot visibility, conflicting botId/scopeId, listPending member guard, atomic batchAccept, case/round-trip paths, UTF-8 boundary, and list RPC JSON Schema", () => {
    let roster: TeamMemberProfile[] = [
      { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
      { id: "bob", name: "Bob", email: "bob@acme.example", teams: ["core"], enabled: true },
      { id: "carol", name: "Carol", email: "carol@acme.example", teams: ["ops"], enabled: true },
    ];
    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "test-host",
      getRosterMembers: () => roster,
    });

    const alicePrivateBot = botStore.upsertBot(
      makeBotDefinition({
        id: "alice-priv",
        scope: "personal",
        ownerMemberId: "alice",
      }),
    );
    const coreTeamBot = botStore.upsertBot(
      makeBotDefinition({
        id: "core-only-bot",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "core",
        maintainerMemberIds: [],
      }),
    );
    botStore.writeKnowledgeDoc("bot", "knowledge/secret.md", "# Alice Private", alicePrivateBot.id);
    botStore.writeKnowledgeDoc("bot", "knowledge/core-doc.md", "# Core Bot", coreTeamBot.id);
    botStore.writeKnowledgeDoc("member", "knowledge/bob-secret.md", "# Bob Member Secret", "bob");

    // HIGH #1: scope="bot" + scopeId without botId enforces canMemberViewBot / canMemberEditBot
    expect(() =>
      runtime.listKnowledge({ scope: "bot", scopeId: alicePrivateBot.id, actorMemberId: "bob" }),
    ).toThrow(/Permission denied/i);
    expect(() =>
      runtime.listKnowledge({ scope: "bot", scopeId: coreTeamBot.id, actorMemberId: "carol" }),
    ).toThrow(/Permission denied/i);
    expect(() =>
      runtime.readKnowledge({
        scope: "bot",
        scopeId: alicePrivateBot.id,
        relPath: "knowledge/secret.md",
        actorMemberId: "bob",
      }),
    ).toThrow(/Permission denied/i);
    expect(() =>
      runtime.saveKnowledge({
        scope: "bot",
        scopeId: coreTeamBot.id,
        relPath: "knowledge/hijack.md",
        content: "# No",
        actorMemberId: "bob",
      }),
    ).toThrow(/Permission denied/i);
    expect(() =>
      runtime.deleteKnowledge({
        scope: "bot",
        scopeId: coreTeamBot.id,
        relPath: "knowledge/core-doc.md",
        actorMemberId: "bob",
      }),
    ).toThrow(/Permission denied/i);

    // Owner/viewer succeeds via scopeId without botId
    expect(
      runtime.listKnowledge({ scope: "bot", scopeId: alicePrivateBot.id, actorMemberId: "alice" })
        .knowledgeDocs,
    ).toHaveLength(1);
    expect(
      runtime.listKnowledge({ scope: "bot", scopeId: coreTeamBot.id, actorMemberId: "bob" })
        .knowledgeDocs[0]?.canEdit,
    ).toBe(false);

    // LOW #5.2: conflicting botId and scopeId rejected
    expect(() =>
      runtime.listKnowledge({
        scope: "bot",
        botId: alicePrivateBot.id,
        scopeId: coreTeamBot.id,
        actorMemberId: "alice",
      }),
    ).toThrow(/Conflicting botId/i);
    expect(() =>
      runtime.readKnowledge({
        scope: "bot",
        botId: alicePrivateBot.id,
        scopeId: coreTeamBot.id,
        relPath: "knowledge/secret.md",
        actorMemberId: "alice",
      }),
    ).toThrow(/Conflicting botId/i);

    // MEDIUM #2: forged member proposal on team bot does not leak member markdown and forces canEdit=false
    const forgedOnTeam = memoryStore.createEvolutionProposal({
      proposalId: "evo_forged_team_member",
      botId: coreTeamBot.id,
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/members/bob/bob-secret.md",
      title: "Forged Member Read",
      rationale: "test",
      proposedMarkdown: "# Overwrite",
      createdAt: "2026-12-23T00:00:00.000Z",
    });
    const pendingList = runtime.listPendingEvolutionProposals({ actorMemberId: "alice" });
    const forgedItem = pendingList.items.find((i) => i.proposalId === forgedOnTeam.proposalId);
    expect(forgedItem).toBeDefined();
    expect(forgedItem?.currentMarkdown).toBe("");
    expect(forgedItem?.canEdit).toBe(false);

    // MEDIUM #3: batchAcceptEvolutionProposals pre-validates disabled roster actor atomically before writing any item
    const botProp = memoryStore.createEvolutionProposal({
      proposalId: "evo_batch_bot_1",
      botId: alicePrivateBot.id,
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/atomic-bot.md",
      title: "Atomic Bot",
      rationale: "test",
      proposedMarkdown: "# Should Not Write",
      createdAt: "2026-12-23T00:00:01.000Z",
    });
    const memberProp = memoryStore.createEvolutionProposal({
      proposalId: "evo_batch_mem_1",
      botId: alicePrivateBot.id,
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/members/alice/atomic-mem.md",
      title: "Atomic Member",
      rationale: "test",
      proposedMarkdown: "# Should Not Write Either",
      createdAt: "2026-12-23T00:00:02.000Z",
    });
    roster = roster.map((m) => (m.id === "alice" ? { ...m, enabled: false } : m));
    expect(() =>
      runtime.batchAcceptEvolutionProposals({
        botId: alicePrivateBot.id,
        proposalIds: [botProp.proposalId, memberProp.proposalId],
        actorMemberId: "alice",
      }),
    ).toThrow(/disabled roster member/i);
    expect(
      botStore.readKnowledgeDoc("bot", "knowledge/atomic-bot.md", alicePrivateBot.id),
    ).toBeNull();
    expect(botStore.readKnowledgeDoc("member", "knowledge/atomic-mem.md", "alice")).toBeNull();
    expect(memoryStore.getEvolutionProposal(botProp.proposalId)?.status).toBe("pending");
    expect(memoryStore.getEvolutionProposal(memberProp.proposalId)?.status).toBe("pending");

    // MEDIUM #4: uppercase & bare forbidden targetPath rejection + knowledge/knowledge round-trip
    for (const badPath of [
      "knowledge/HOST/a.md",
      "knowledge/SHARED/a.md",
      "knowledge/TEAMS/core/a.md",
      "HOST/a.md",
      "shared/a.md",
      "teams/core/a.md",
      "members/alice/a.md",
    ]) {
      expect(() => parseKnowledgeEvolutionTargetPath(badPath)).toThrow(/Forbidden/i);
    }
    const builtNested = buildMemberKnowledgeEvolutionTargetPath(
      "alice",
      "knowledge/knowledge/note.md",
    );
    expect(builtNested).toBe("knowledge/members/alice/knowledge/note.md");
    expect(parseKnowledgeEvolutionTargetPath(builtNested)).toEqual({
      scope: "member",
      memberId: "alice",
      relPath: "knowledge/knowledge/note.md",
    });

    // LOW #5.1: CJK/emoji UTF-8 code-point truncation produces zero U+FFFD and respects maxBytes
    const cjkHeaderBlock = formatKnowledgeIndexBlock({
      bot: alicePrivateBot,
      externalKnowledgeMcpNames: ["中文知识库索引测试文档".repeat(6)],
      knowledgeDocs: [],
      maxBytes: 60,
    })!;
    expect(Buffer.byteLength(cjkHeaderBlock, "utf8")).toBeLessThanOrEqual(60);
    expect(cjkHeaderBlock).not.toContain("\uFFFD");

    const cjkTightBlock = formatKnowledgeIndexBlock({
      bot: alicePrivateBot,
      externalKnowledgeMcpNames: ["中文外部知识库名称🔥".repeat(8)],
      knowledgeDocs: [],
      maxBytes: 25,
    })!;
    expect(Buffer.byteLength(cjkTightBlock, "utf8")).toBeLessThanOrEqual(25);
    expect(cjkTightBlock).not.toContain("\uFFFD");

    // LOW #5.3: teamCollabBotsKnowledgeListRpc z.toJSONSchema() compatibility
    expect(() => z.toJSONSchema(teamCollabBotsKnowledgeListRpc.input)).not.toThrow();
    expect(() => z.toJSONSchema(teamCollabBotsKnowledgeListRpc.output)).not.toThrow();

    memoryStore.close();
  });

  it("supports atomic cross-layer knowledge moves with dual ACLs, shared/host compatibility, overwrite guard, and safety checks", () => {
    const roster: TeamMemberProfile[] = [
      { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
      { id: "bob", name: "Bob", email: "bob@acme.example", teams: ["core"], enabled: true },
      { id: "carol", name: "Carol", email: "carol@acme.example", teams: ["ops"], enabled: true },
    ];
    let hostAdmins = ["alice"];
    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "test-host",
      getRosterMembers: () => roster,
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        hostAdminMemberIds: hostAdmins,
      }),
    });

    const aliceBot = botStore.upsertBot(
      makeBotDefinition({
        id: "alice-move-bot",
        scope: "personal",
        ownerMemberId: "alice",
        knowledgePolicy: { ...DEFAULT_BOT_KNOWLEDGE_POLICY, teamSlugs: ["core"] },
      }),
    );
    const aliceBot2 = botStore.upsertBot(
      makeBotDefinition({
        id: "alice-move-bot-2",
        scope: "personal",
        ownerMemberId: "alice",
      }),
    );
    const bobBot = botStore.upsertBot(
      makeBotDefinition({
        id: "bob-move-bot",
        scope: "personal",
        ownerMemberId: "bob",
      }),
    );

    // 1. Cross-4-layer happy paths: bot -> host (0o600), bot -> member, bot-1 -> bot-2
    botStore.writeKnowledgeDoc("bot", "knowledge/runbook.md", "# Runbook\nHost ready", aliceBot.id);
    const toHost = runtime.moveKnowledge({
      botId: aliceBot.id,
      fromScope: "bot",
      fromScopeId: aliceBot.id,
      fromRelPath: "knowledge/runbook.md",
      toScope: "host",
      actorMemberId: "alice",
    });
    expect(toHost.ok).toBe(true);
    expect(toHost.overwritten).toBe(false);
    expect(toHost.doc).toMatchObject({
      scope: "host",
      relPath: "knowledge/runbook.md",
      canEdit: true,
    });
    expect(botStore.readKnowledgeDoc("bot", "knowledge/runbook.md", aliceBot.id)).toBeNull();
    expect(botStore.readKnowledgeDoc("host", "knowledge/runbook.md")?.content).toBe(
      "# Runbook\nHost ready",
    );
    const hostTargetPath = path.join(botStore.hostKnowledgeDir, "runbook.md");
    expect(fs.statSync(hostTargetPath).mode & 0o777).toBe(0o600);

    botStore.writeKnowledgeDoc("bot", "knowledge/pref.md", "# Pref\nUse rg", aliceBot.id);
    const toMember = runtime.moveKnowledge({
      botId: aliceBot.id,
      fromScope: "bot",
      fromRelPath: "pref.md",
      toScope: "member",
      toScopeId: "alice",
      toRelPath: "knowledge/prefs/rg.md",
      actorMemberId: "alice",
    });
    expect(toMember.doc).toMatchObject({
      scope: "member",
      scopeId: "alice",
      relPath: "knowledge/prefs/rg.md",
    });
    expect(botStore.readKnowledgeDoc("bot", "knowledge/pref.md", aliceBot.id)).toBeNull();
    expect(botStore.readKnowledgeDoc("member", "knowledge/prefs/rg.md", "alice")?.content).toBe(
      "# Pref\nUse rg",
    );

    botStore.writeKnowledgeDoc("bot", "knowledge/bot2bot.md", "# Bot2Bot", aliceBot.id);
    const toBot2 = runtime.moveKnowledge({
      botId: aliceBot.id,
      fromScope: "bot",
      fromScopeId: aliceBot.id,
      fromRelPath: "knowledge/bot2bot.md",
      toScope: "bot",
      toScopeId: aliceBot2.id,
      actorMemberId: "alice",
    });
    expect(toBot2.doc).toMatchObject({ scope: "bot", scopeId: aliceBot2.id });
    expect(botStore.readKnowledgeDoc("bot", "knowledge/bot2bot.md", aliceBot.id)).toBeNull();
    expect(botStore.readKnowledgeDoc("bot", "knowledge/bot2bot.md", aliceBot2.id)?.content).toBe(
      "# Bot2Bot",
    );

    // 2. Legacy shared/ compatibility:
    // 2a. shared -> team moves legacy shared/ file to team/ and removes shared/ copy
    fs.mkdirSync(botStore.sharedKnowledgeDir, { recursive: true, mode: 0o700 });
    const legacyTeamSrc = path.join(botStore.sharedKnowledgeDir, "legacy-team.md");
    fs.writeFileSync(legacyTeamSrc, "# Legacy Shared", { mode: 0o600 });
    const sharedToTeam = runtime.moveKnowledge({
      fromScope: "shared",
      fromRelPath: "knowledge/legacy-team.md",
      toScope: "team",
      toScopeId: "core",
      actorMemberId: "alice",
    });
    expect(sharedToTeam.doc).toMatchObject({
      scope: "team",
      scopeId: "core",
      relPath: "knowledge/legacy-team.md",
    });
    expect(fs.existsSync(legacyTeamSrc)).toBe(false);
    expect(botStore.readKnowledgeDoc("team", "knowledge/legacy-team.md", "core")?.content).toBe(
      "# Legacy Shared",
    );

    // 2b. shared -> host rename (different relPath) moves to host/ and deletes shared/ copy
    const legacyRenameSrc = path.join(botStore.sharedKnowledgeDir, "legacy-old.md");
    fs.writeFileSync(legacyRenameSrc, "# Legacy Rename", { mode: 0o600 });
    const sharedRename = runtime.moveKnowledge({
      fromScope: "shared",
      fromRelPath: "knowledge/legacy-old.md",
      toScope: "host",
      toRelPath: "knowledge/new-host-name.md",
      actorMemberId: "alice",
    });
    expect(sharedRename.doc).toMatchObject({
      scope: "host",
      relPath: "knowledge/new-host-name.md",
    });
    expect(fs.existsSync(legacyRenameSrc)).toBe(false);
    expect(botStore.readKnowledgeDoc("host", "knowledge/new-host-name.md")?.content).toBe(
      "# Legacy Rename",
    );

    // 2c. Moving into host when legacy shared/ already has same relPath detects conflict, and overwrite cleans shared/
    const legacyHostConflict = path.join(botStore.sharedKnowledgeDir, "collide-host.md");
    fs.writeFileSync(legacyHostConflict, "# Old Legacy Host", { mode: 0o600 });
    botStore.writeKnowledgeDoc("bot", "knowledge/collide-host.md", "# New From Bot", aliceBot.id);
    expect(() =>
      runtime.moveKnowledge({
        botId: aliceBot.id,
        fromScope: "bot",
        fromRelPath: "knowledge/collide-host.md",
        toScope: "host",
        actorMemberId: "alice",
      }),
    ).toThrow(/409|already exists/i);
    expect(fs.existsSync(legacyHostConflict)).toBe(true);
    expect(
      botStore.readKnowledgeDoc("bot", "knowledge/collide-host.md", aliceBot.id),
    ).not.toBeNull();

    const overwrittenHost = runtime.moveKnowledge({
      botId: aliceBot.id,
      fromScope: "bot",
      fromRelPath: "knowledge/collide-host.md",
      toScope: "host",
      overwrite: true,
      actorMemberId: "alice",
    });
    expect(overwrittenHost.overwritten).toBe(true);
    expect(fs.existsSync(legacyHostConflict)).toBe(false);
    expect(botStore.readKnowledgeDoc("host", "knowledge/collide-host.md")?.content).toBe(
      "# New From Bot",
    );
    expect(botStore.readKnowledgeDoc("bot", "knowledge/collide-host.md", aliceBot.id)).toBeNull();

    // 3. Same source & destination (after normalizing shared->host & relPath) throws 400 without touching disk
    expect(() =>
      runtime.moveKnowledge({
        fromScope: "shared",
        fromRelPath: "runbook.md",
        toScope: "host",
        toRelPath: "knowledge/runbook.md",
        actorMemberId: "alice",
      }),
    ).toThrow(/400|identical/i);
    expect(botStore.readKnowledgeDoc("host", "knowledge/runbook.md")?.content).toBe(
      "# Runbook\nHost ready",
    );
    expect(() =>
      runtime.moveKnowledge({
        fromScope: "host",
        fromRelPath: "knowledge/does-not-exist.md",
        toScope: "shared",
        toRelPath: "does-not-exist.md",
        actorMemberId: "alice",
      }),
    ).toThrow(/400|identical/i);

    // 4. Missing source throws 404
    expect(() =>
      runtime.moveKnowledge({
        fromScope: "host",
        fromRelPath: "knowledge/missing-source.md",
        toScope: "team",
        toScopeId: "core",
        actorMemberId: "alice",
      }),
    ).toThrow(/404|not found/i);

    // 5. Dual-sided hard ACLs
    // 5a. Non-host-admin (bob) cannot move out of host or into host
    botStore.writeKnowledgeDoc("member", "knowledge/bob-note.md", "# Bob Note", "bob");
    expect(() =>
      runtime.moveKnowledge({
        fromScope: "host",
        fromRelPath: "knowledge/runbook.md",
        toScope: "member",
        toScopeId: "bob",
        actorMemberId: "bob",
      }),
    ).toThrow(/Permission denied/i);
    expect(() =>
      runtime.moveKnowledge({
        fromScope: "member",
        fromScopeId: "bob",
        fromRelPath: "knowledge/bob-note.md",
        toScope: "host",
        actorMemberId: "bob",
      }),
    ).toThrow(/Permission denied/i);

    // 5b. Host admin (alice) CANNOT move into or out of another member's member scope (bob)
    expect(() =>
      runtime.moveKnowledge({
        fromScope: "member",
        fromScopeId: "bob",
        fromRelPath: "knowledge/bob-note.md",
        toScope: "host",
        actorMemberId: "alice",
      }),
    ).toThrow(/Permission denied/i);
    expect(() =>
      runtime.moveKnowledge({
        fromScope: "host",
        fromRelPath: "knowledge/runbook.md",
        toScope: "member",
        toScopeId: "bob",
        actorMemberId: "alice",
      }),
    ).toThrow(/Permission denied/i);
    expect(botStore.readKnowledgeDoc("member", "knowledge/bob-note.md", "bob")?.content).toBe(
      "# Bob Note",
    );

    // 5c. Non-team member (carol in ops, not core) cannot move into or out of team:core
    botStore.writeKnowledgeDoc("member", "knowledge/carol-note.md", "# Carol", "carol");
    expect(() =>
      runtime.moveKnowledge({
        fromScope: "member",
        fromScopeId: "carol",
        fromRelPath: "knowledge/carol-note.md",
        toScope: "team",
        toScopeId: "core",
        actorMemberId: "carol",
      }),
    ).toThrow(/Permission denied/i);
    expect(() =>
      runtime.moveKnowledge({
        fromScope: "team",
        fromScopeId: "core",
        fromRelPath: "knowledge/legacy-team.md",
        toScope: "member",
        toScopeId: "carol",
        actorMemberId: "carol",
      }),
    ).toThrow(/Permission denied/i);

    // 5d. Non-maintainer (alice) cannot move out of bob's personal bot
    botStore.writeKnowledgeDoc("bot", "knowledge/bob-bot.md", "# Bob Bot", bobBot.id);
    expect(() =>
      runtime.moveKnowledge({
        fromScope: "bot",
        fromScopeId: bobBot.id,
        fromRelPath: "knowledge/bob-bot.md",
        toScope: "host",
        actorMemberId: "alice",
      }),
    ).toThrow(/Permission denied/i);

    // 6. Conflict check & overwrite on team/bot target
    botStore.writeKnowledgeDoc("team", "knowledge/existing.md", "# Old Team", "core");
    botStore.writeKnowledgeDoc("member", "knowledge/existing.md", "# New Member", "alice");
    expect(() =>
      runtime.moveKnowledge({
        fromScope: "member",
        fromScopeId: "alice",
        fromRelPath: "knowledge/existing.md",
        toScope: "team",
        toScopeId: "core",
        actorMemberId: "alice",
      }),
    ).toThrow(/409|already exists/i);
    expect(botStore.readKnowledgeDoc("team", "knowledge/existing.md", "core")?.content).toBe(
      "# Old Team",
    );
    expect(botStore.readKnowledgeDoc("member", "knowledge/existing.md", "alice")?.content).toBe(
      "# New Member",
    );

    const overwriteRes = runtime.moveKnowledge({
      fromScope: "member",
      fromScopeId: "alice",
      fromRelPath: "knowledge/existing.md",
      toScope: "team",
      toScopeId: "core",
      overwrite: true,
      actorMemberId: "alice",
    });
    expect(overwriteRes.overwritten).toBe(true);
    expect(botStore.readKnowledgeDoc("team", "knowledge/existing.md", "core")?.content).toBe(
      "# New Member",
    );
    expect(botStore.readKnowledgeDoc("member", "knowledge/existing.md", "alice")).toBeNull();

    // 7. Path traversal & symlink escape blocked
    expect(() =>
      runtime.moveKnowledge({
        fromScope: "member",
        fromScopeId: "alice",
        fromRelPath: "../bob/secret.md",
        toScope: "host",
        actorMemberId: "alice",
      }),
    ).toThrow(/Invalid knowledge path/i);
    expect(() =>
      runtime.moveKnowledge({
        fromScope: "host",
        fromRelPath: "knowledge/runbook.md",
        toScope: "team",
        toScopeId: "core",
        toRelPath: "../escape.md",
        actorMemberId: "alice",
      }),
    ).toThrow(/Invalid knowledge path/i);

    const outsideFile = path.join(tmpDir, "outside-secret.md");
    fs.writeFileSync(outsideFile, "# Outside Secret");
    const teamCoreDir = botStore.resolveTeamKnowledgeDir("core");
    fs.mkdirSync(teamCoreDir, { recursive: true, mode: 0o700 });
    fs.symlinkSync(outsideFile, path.join(teamCoreDir, "sym-escape.md"));
    expect(() =>
      runtime.moveKnowledge({
        fromScope: "host",
        fromRelPath: "knowledge/runbook.md",
        toScope: "team",
        toScopeId: "core",
        toRelPath: "knowledge/sym-escape.md",
        actorMemberId: "alice",
      }),
    ).toThrow(/symlink/i);
    expect(botStore.readKnowledgeDoc("host", "knowledge/runbook.md")?.content).toBe(
      "# Runbook\nHost ready",
    );

    // 8. Target write failure preserves source document intact
    const writeSpy = vi.spyOn(botStore, "writeKnowledgeDoc").mockImplementationOnce(() => {
      throw new Error("Simulated ENOSPC target write failure");
    });
    expect(() =>
      runtime.moveKnowledge({
        fromScope: "host",
        fromRelPath: "knowledge/runbook.md",
        toScope: "team",
        toScopeId: "core",
        toRelPath: "knowledge/write-fail.md",
        actorMemberId: "alice",
      }),
    ).toThrow(/Simulated ENOSPC/);
    writeSpy.mockRestore();
    expect(botStore.readKnowledgeDoc("host", "knowledge/runbook.md")?.content).toBe(
      "# Runbook\nHost ready",
    );
    expect(botStore.readKnowledgeDoc("team", "knowledge/write-fail.md", "core")).toBeNull();

    memoryStore.close();
  });
});
