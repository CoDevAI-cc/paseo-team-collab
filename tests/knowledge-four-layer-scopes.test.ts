// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { assertRealpathInside, BotStore, normalizeKnowledgeRelPath } from "../server/bot-store.js";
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
  teamCollabBotsKnowledgeDeleteRpc,
  teamCollabBotsKnowledgeReadRpc,
  teamCollabBotsKnowledgeSaveRpc,
  TeamCollabPoliciesSchema,
  teamCollabSettings,
  TeamCollabSettingsSchema,
  TeamMemberIdSchema,
  TeamMetadataEntrySchema,
  TeamSlugSchema,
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

    it("fail-closes BotRuntime on team/member while normalizing shared->host in runtime and bot_knowledge_read", async () => {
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
          },
        }),
      );

      expect(() =>
        runtime.readKnowledge({
          scope: "team",
          scopeId: "core",
          relPath: "a.md",
          actorMemberId: "alice",
        }),
      ).toThrow(/PR-2/);
      expect(() =>
        runtime.saveKnowledge({
          scope: "member",
          scopeId: "alice",
          relPath: "a.md",
          content: "# x",
          actorMemberId: "alice",
        }),
      ).toThrow(/PR-2/);
      expect(() =>
        runtime.deleteKnowledge({
          scope: "team",
          scopeId: "core",
          relPath: "a.md",
          actorMemberId: "alice",
        }),
      ).toThrow(/PR-2/);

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
