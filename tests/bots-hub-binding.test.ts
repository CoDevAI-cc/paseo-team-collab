// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import { createBotBuiltinTools } from "../server/bot-tools.js";
import { SecretStore } from "../server/secret-store.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  BotDefinitionSchema,
  BotHubBindingSchema,
  teamCollabBotsHubBlueprintApplyRpc,
  teamCollabBotsHubDetachRpc,
  teamCollabBotsHubPromoteSkillRpc,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const FAKE_CRED = "cdah_env_integration_secret_abc123";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Bot Hub binding tools and state machine", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let usageLedger: UsageLedger;
  let origCredEnv: string | undefined;
  let origHubUrlEnv: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-hub-tools-"));
    botStore = new BotStore({ dataDir: tmpDir });
    usageLedger = new UsageLedger({ dataDir: tmpDir });
    origCredEnv = process.env.CDAH_ENV_CREDENTIAL;
    origHubUrlEnv = process.env.CDAH_HUB_URL;
    process.env.CDAH_ENV_CREDENTIAL = path.join(tmpDir, "missing-env-credential.json");
    delete process.env.CDAH_HUB_URL;
  });

  afterEach(() => {
    usageLedger.close();
    if (origCredEnv === undefined) {
      delete process.env.CDAH_ENV_CREDENTIAL;
    } else {
      process.env.CDAH_ENV_CREDENTIAL = origCredEnv;
    }
    if (origHubUrlEnv === undefined) {
      delete process.env.CDAH_HUB_URL;
    } else {
      process.env.CDAH_HUB_URL = origHubUrlEnv;
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeCredFile(overrides?: {
    hubUrl?: string;
    envCredential?: string;
    envId?: number | string;
    envSlug?: string;
  }) {
    const filePath = path.join(tmpDir, "env-credential.json");
    const payload = {
      hubUrl: overrides?.hubUrl ?? "https://hub.example.test",
      envCredential: overrides?.envCredential ?? FAKE_CRED,
      envId: overrides?.envId ?? 9,
      envSlug: overrides?.envSlug ?? "mac-m4",
      envName: "Mac M4",
      channelMode: "cdah",
      joinedAt: "2026-12-20T00:00:00.000Z",
    };
    fs.writeFileSync(filePath, JSON.stringify(payload), "utf8");
    process.env.CDAH_ENV_CREDENTIAL = filePath;
    return payload;
  }

  function makeToolCtx(signal?: AbortSignal) {
    return {
      agent: { id: "ag_bot" },
      paseo: {} as PluginHookContext["paseo"],
      signal: signal ?? new AbortController().signal,
    } as unknown as Parameters<ReturnType<typeof createBotBuiltinTools>[number]["execute"]>[1];
  }

  function getHubTools(botId: string) {
    const bot = botStore.getBot(botId)!;
    const tools = createBotBuiltinTools({
      bot,
      hostId: "test-host",
      botStore,
      usageLedger,
    });
    return new Map(tools.map((t) => [t.name, t]));
  }

  it("parses legacy Bot definitions without hubBinding unchanged and round-trips through BotStore", () => {
    const legacy = makeBotDefinition({ id: "legacy-bot" });
    delete (legacy as { hubBinding?: unknown }).hubBinding;

    const parsed = BotDefinitionSchema.parse(legacy);
    expect("hubBinding" in parsed).toBe(false);

    botStore.upsertBot(parsed);
    const loaded = botStore.getBot("legacy-bot");
    expect(loaded).not.toBeNull();
    expect("hubBinding" in loaded!).toBe(false);
  });

  it("loads bot with corrupted hubBinding as unbound instead of dropping it from registry", async () => {
    const rawBot = {
      ...makeBotDefinition({
        id: "corrupt-binding-bot",
        name: "Keep Me",
        ownerMemberId: "jerry",
      }),
      hubBinding: {
        hubUrl: "not-a-url",
        envId: "abc",
        envSlug: "dev-mac",
        blueprintId: "42",
        state: "attached",
      },
    };
    fs.writeFileSync(
      botStore.registryPath,
      JSON.stringify({ version: 1, bots: [rawBot], mcpTemplates: [] }, null, 2),
      "utf8",
    );

    const freshStore = new BotStore({ dataDir: tmpDir });
    const loaded = freshStore.getBot("corrupt-binding-bot");
    expect(loaded).not.toBeNull();
    expect(loaded?.name).toBe("Keep Me");
    expect(loaded?.ownerMemberId).toBe("jerry");
    expect(loaded?.hubBinding).toBeUndefined();

    writeCredFile();
    const tools = createBotBuiltinTools({
      bot: loaded!,
      hostId: "test-host",
      botStore: freshStore,
      usageLedger,
    });
    const statusTool = tools.find((t) => t.name === "bot_hub_status")!;
    const statusRes = await statusTool.execute({}, makeToolCtx());
    expect(statusRes.structuredContent).toEqual({
      mode: "standalone",
      reason: "no_binding",
      hub: { hubUrl: "https://hub.example.test", envId: 9, envSlug: "mac-m4" },
      binding: null,
    });

    // Subsequent registry write must preserve the original bot on disk
    freshStore.upsertBot(makeBotDefinition({ id: "sibling-bot", name: "Sibling" }));
    const reloaded = new BotStore({ dataDir: tmpDir }).getBot("corrupt-binding-bot");
    expect(reloaded?.name).toBe("Keep Me");
    expect(reloaded?.hubBinding).toBeUndefined();
  });

  it("runs full attach -> sync(never_synced/in_sync/update_available/blueprint_missing) -> detach state machine without touching local files", async () => {
    const bot = botStore.upsertBot(
      makeBotDefinition({
        id: "hub-sm-bot",
        ownerMemberId: "jerry",
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 120,
          writePolicy: "safe-auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      }),
    );
    botStore.ensureBotDir(
      bot.id,
      "# Original Soul\n",
      "# Original Memory\n",
      "# Original Agents\n",
    );
    const botDir = botStore.resolveBotDir(bot.id);
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    const tools = getHubTools(bot.id);
    const ctx = makeToolCtx();

    // 1. No credentials -> standalone/no_credentials
    const statusNoCred = await tools.get("bot_hub_status")!.execute({}, ctx);
    expect(statusNoCred.structuredContent).toEqual({
      mode: "standalone",
      reason: "no_credentials",
      hub: null,
      binding: null,
    });
    const attachNoCred = await tools
      .get("bot_hub_attach")!
      .execute({ blueprintId: "42", confirmed: true }, ctx);
    expect(attachNoCred.isError).toBe(true);
    expect(attachNoCred.structuredContent).toEqual({ ok: false, reason: "no_credentials" });
    const syncNoCred = await tools.get("bot_sync_baseline")!.execute({}, ctx);
    expect(syncNoCred.structuredContent).toEqual({
      status: "standalone",
      reason: "no_credentials",
    });

    // 2. Detach with no binding is idempotent
    const detachNoBinding = await tools.get("bot_hub_detach")!.execute({ confirmed: true }, ctx);
    expect(detachNoBinding.structuredContent).toEqual({
      ok: true,
      detached: false,
      binding: null,
    });

    // 3. Valid credentials, no binding
    writeCredFile();
    const statusNoBinding = await tools.get("bot_hub_status")!.execute({}, ctx);
    expect(statusNoBinding.structuredContent).toEqual({
      mode: "standalone",
      reason: "no_binding",
      hub: { hubUrl: "https://hub.example.test", envId: 9, envSlug: "mac-m4" },
      binding: null,
    });
    const syncNoBinding = await tools.get("bot_sync_baseline")!.execute({}, ctx);
    expect(syncNoBinding.structuredContent).toEqual({
      status: "standalone",
      reason: "no_binding",
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // 4. Attach (pure local metadata write, zero network)
    const attachRes = await tools
      .get("bot_hub_attach")!
      .execute({ blueprintId: "42", confirmed: true }, ctx);
    expect(attachRes.isError).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect((attachRes.structuredContent as { binding: Record<string, unknown> }).binding).toEqual({
      hubUrl: "https://hub.example.test",
      envId: 9,
      envSlug: "mac-m4",
      blueprintId: "42",
      state: "attached",
      lastSyncedDigest: null,
      lastSyncedDetailDigest: null,
      lastSyncedAt: null,
      lastSeenDigest: null,
      lastSeenAt: null,
    });

    const statusAttached = await tools.get("bot_hub_status")!.execute({}, ctx);
    expect((statusAttached.structuredContent as { mode: string }).mode).toBe("attached");

    // 5. Sync -> never_synced (matches numeric id "42")
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        generated_at: "2026-12-21T01:00:00.000Z",
        styles: [],
        blueprints: [
          {
            id: 42,
            slug: "ops-bp",
            name: "Ops BP",
            role_description: "Ops role",
            style_id: 1,
            content_sha256: "sha_v1",
            updated_at: "2026-12-21T00:00:00.000Z",
            skill_names: ["diag"],
            knowledge_loadout: { code_graph_ids: [], wiki_ids: [] },
          },
        ],
      }),
    );
    const syncNever = await tools.get("bot_sync_baseline")!.execute({}, ctx);
    expect(syncNever.structuredContent).toMatchObject({
      status: "ok",
      syncState: "never_synced",
      blueprintId: "42",
      remoteDigest: "sha_v1",
      localDigest: null,
      blueprint: {
        id: 42,
        slug: "ops-bp",
        name: "Ops BP",
        contentSha256: "sha_v1",
        updatedAt: "2026-12-21T00:00:00.000Z",
      },
    });
    const bpSummary = (syncNever.structuredContent as { blueprint: Record<string, unknown> })
      .blueprint;
    expect(Object.keys(bpSummary).sort()).toEqual([
      "contentSha256",
      "id",
      "name",
      "slug",
      "updatedAt",
    ]);
    const afterNever = botStore.getBot(bot.id)!;
    expect(afterNever.hubBinding?.lastSyncedDigest).toBeNull();
    expect(afterNever.hubBinding?.lastSeenDigest).toBe("sha_v1");
    expect(afterNever.hubBinding?.lastSeenAt).toBeTruthy();

    // 6. Set lastSyncedDigest = sha_v1 -> in_sync
    botStore.patchBot(bot.id, (current) => ({
      ...current,
      hubBinding: {
        ...current.hubBinding!,
        lastSyncedDigest: "sha_v1",
      },
    }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        blueprints: [
          {
            id: 42,
            slug: "ops-bp",
            name: "Ops BP",
            content_sha256: "sha_v1",
          },
        ],
      }),
    );
    const syncInSync = await tools.get("bot_sync_baseline")!.execute({}, ctx);
    expect(syncInSync.structuredContent).toMatchObject({
      status: "ok",
      syncState: "in_sync",
      remoteDigest: "sha_v1",
      localDigest: "sha_v1",
    });

    // 7. Remote digest changes -> update_available (never overwrites lastSyncedDigest)
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        blueprints: [
          {
            id: 42,
            slug: "ops-bp",
            name: "Ops BP",
            content_sha256: "sha_v2",
          },
        ],
      }),
    );
    const syncUpdate = await tools.get("bot_sync_baseline")!.execute({}, ctx);
    expect(syncUpdate.structuredContent).toMatchObject({
      status: "ok",
      syncState: "update_available",
      remoteDigest: "sha_v2",
      localDigest: "sha_v1",
    });
    const afterUpdate = botStore.getBot(bot.id)!;
    expect(afterUpdate.hubBinding?.lastSyncedDigest).toBe("sha_v1");
    expect(afterUpdate.hubBinding?.lastSeenDigest).toBe("sha_v2");

    // 8. Slug matching works too
    await tools.get("bot_hub_attach")!.execute({ blueprintId: "ops-bp", confirmed: true }, ctx);
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        blueprints: [
          {
            id: 99,
            slug: "ops-bp",
            name: "Ops BP",
            content_sha256: "sha_slug",
          },
        ],
      }),
    );
    const syncSlug = await tools.get("bot_sync_baseline")!.execute({}, ctx);
    expect(syncSlug.structuredContent).toMatchObject({
      status: "ok",
      syncState: "never_synced",
      blueprintId: "ops-bp",
      remoteDigest: "sha_slug",
    });

    // 9. Missing blueprint -> blueprint_missing
    fetchMock.mockResolvedValueOnce(jsonResponse({ blueprints: [] }));
    const syncMissing = await tools.get("bot_sync_baseline")!.execute({}, ctx);
    expect(syncMissing.structuredContent).toMatchObject({
      status: "ok",
      syncState: "blueprint_missing",
      blueprintId: "ops-bp",
      remoteDigest: null,
      blueprint: null,
    });

    // 10. Detach -> status=detached, sync=standalone/detached without fetch, re-detach idempotent
    const callsBeforeDetach = fetchMock.mock.calls.length;
    const detachRes = await tools.get("bot_hub_detach")!.execute({ confirmed: true }, ctx);
    expect(detachRes.structuredContent).toMatchObject({
      ok: true,
      detached: true,
      alreadyDetached: false,
      binding: { state: "detached" },
    });
    const detachAgain = await tools.get("bot_hub_detach")!.execute({ confirmed: true }, ctx);
    expect(detachAgain.structuredContent).toMatchObject({
      ok: true,
      detached: true,
      alreadyDetached: true,
      binding: { state: "detached" },
    });
    const statusDetached = await tools.get("bot_hub_status")!.execute({}, ctx);
    expect((statusDetached.structuredContent as { mode: string }).mode).toBe("detached");
    const syncDetached = await tools.get("bot_sync_baseline")!.execute({}, ctx);
    expect(syncDetached.structuredContent).toEqual({
      status: "standalone",
      reason: "detached",
    });
    expect(fetchMock.mock.calls.length).toBe(callsBeforeDetach);

    // Local template files remain byte-identical
    expect(fs.readFileSync(path.join(botDir, "SOUL.md"), "utf8")).toBe("# Original Soul\n");
    expect(fs.readFileSync(path.join(botDir, "MEMORY.md"), "utf8")).toBe("# Original Memory\n");
    expect(fs.readFileSync(path.join(botDir, "AGENTS.md"), "utf8")).toBe("# Original Agents\n");
  });

  it("reports binding_mismatch without calling fetch or auto-rebinding", async () => {
    const bot = botStore.upsertBot(
      makeBotDefinition({
        id: "mismatch-bot",
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 120,
          writePolicy: "safe-auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      }),
    );
    writeCredFile({ envId: 9, envSlug: "mac-m4", hubUrl: "https://hub.example.test" });
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const tools = getHubTools(bot.id);
    const ctx = makeToolCtx();

    await tools.get("bot_hub_attach")!.execute({ blueprintId: "bp-1", confirmed: true }, ctx);

    // Change envSlug in credential file
    writeCredFile({ envId: 9, envSlug: "linux-box", hubUrl: "https://hub.example.test" });
    const statusRes = await tools.get("bot_hub_status")!.execute({}, ctx);
    expect(statusRes.structuredContent).toMatchObject({
      mode: "standalone",
      reason: "binding_mismatch",
      hub: { hubUrl: "https://hub.example.test", envId: 9, envSlug: "linux-box" },
      binding: { envSlug: "mac-m4", state: "attached" },
    });
    const syncRes = await tools.get("bot_sync_baseline")!.execute({}, ctx);
    expect(syncRes.structuredContent).toEqual({
      status: "standalone",
      reason: "binding_mismatch",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(botStore.getBot(bot.id)?.hubBinding?.envSlug).toBe("mac-m4");
  });

  it("enforces confirm gate for attach/detach while keeping status and sync_baseline ungated", async () => {
    const bot = botStore.upsertBot(
      makeBotDefinition({
        id: "confirm-bot",
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 120,
          writePolicy: "confirm",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      }),
    );
    writeCredFile();
    const tools = getHubTools(bot.id);
    const ctx = makeToolCtx();

    const attachBlocked = await tools
      .get("bot_hub_attach")!
      .execute({ blueprintId: "bp-1", confirmed: false }, ctx);
    expect(attachBlocked.structuredContent).toEqual({ confirmationRequired: true });

    const detachBlocked = await tools.get("bot_hub_detach")!.execute({ confirmed: false }, ctx);
    expect(detachBlocked.structuredContent).toEqual({ confirmationRequired: true });

    const statusAllowed = await tools.get("bot_hub_status")!.execute({}, ctx);
    expect(statusAllowed.isError).toBeUndefined();

    const syncAllowed = await tools.get("bot_sync_baseline")!.execute({}, ctx);
    expect(syncAllowed.isError).toBeUndefined();
    expect(syncAllowed.structuredContent).toEqual({
      status: "standalone",
      reason: "no_binding",
    });
  });

  it("preserves concurrent bot edits when bot_sync_baseline patches lastSeenDigest", async () => {
    const bot = botStore.upsertBot(
      makeBotDefinition({
        id: "race-bot",
        name: "Before Edit",
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 120,
          writePolicy: "safe-auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      }),
    );
    writeCredFile();
    const tools = getHubTools(bot.id);
    const ctx = makeToolCtx();
    await tools.get("bot_hub_attach")!.execute({ blueprintId: "bp-race", confirmed: true }, ctx);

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

    const pending = tools.get("bot_sync_baseline")!.execute({}, ctx);
    botStore.patchBot(bot.id, (current) => ({ ...current, name: "After Concurrent Edit" }));
    resolveFetch(
      jsonResponse({
        blueprints: [{ id: 1, slug: "bp-race", name: "Race BP", content_sha256: "sha_race" }],
      }),
    );

    await pending;
    const after = botStore.getBot(bot.id)!;
    expect(after.name).toBe("After Concurrent Edit");
    expect(after.hubBinding?.lastSeenDigest).toBe("sha_race");
  });

  it("never persists or logs envCredential across attach spread, status, sync, detach, or audit", async () => {
    const bot = botStore.upsertBot(
      makeBotDefinition({
        id: "secret-hygiene-bot",
        ownerMemberId: "owner-jerry",
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 120,
          writePolicy: "safe-auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      }),
    );
    const creds = writeCredFile();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        blueprints: [{ id: 7, slug: "bp-1", name: "BP 1", content_sha256: "sha_hygiene" }],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const tools = getHubTools(bot.id);
    const ctx = makeToolCtx();

    // Intentionally spread full credential object into attach input
    const attachInput = {
      ...creds,
      blueprintId: "bp-1",
      confirmed: true,
    };
    const attachRes = await tools.get("bot_hub_attach")!.execute(attachInput, ctx);
    const statusRes = await tools.get("bot_hub_status")!.execute({}, ctx);
    const syncDefaultMember = await tools.get("bot_sync_baseline")!.execute({}, ctx);
    const syncExplicitMember = await tools
      .get("bot_sync_baseline")!
      .execute({ memberId: "alice" }, ctx);
    const detachRes = await tools.get("bot_hub_detach")!.execute({ confirmed: true }, ctx);

    expect(fetchMock.mock.calls[0]?.[0]).toContain("?memberId=owner-jerry");
    expect(fetchMock.mock.calls[1]?.[0]).toContain("?memberId=alice");

    const registryRaw = fs.readFileSync(botStore.registryPath, "utf8");
    expect(registryRaw).not.toContain(FAKE_CRED);
    expect(registryRaw).not.toContain("envCredential");

    const persistedBinding = botStore.getBot(bot.id)?.hubBinding;
    expect(persistedBinding).toBeDefined();
    expect("envCredential" in persistedBinding!).toBe(false);

    for (const output of [attachRes, statusRes, syncDefaultMember, syncExplicitMember, detachRes]) {
      expect(JSON.stringify(output)).not.toContain(FAKE_CRED);
    }

    const audits = usageLedger.queryAuditEvents({ limit: 20, offset: 0 });
    expect(audits.events.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(audits)).not.toContain(FAKE_CRED);

    for (const spy of [logSpy, infoSpy, warnSpy, errorSpy]) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(FAKE_CRED);
    }
  });

  it("parses Phase 1 hubBinding without detail digest fields as null defaults", () => {
    const parsed = BotHubBindingSchema.parse({
      hubUrl: "https://hub.example.test/",
      envId: 9,
      envSlug: "mac-m4",
      blueprintId: "42",
      state: "attached",
      lastSyncedDigest: "sha_bp_legacy",
      lastSeenDigest: "sha_bp_legacy",
      lastSeenAt: "2026-12-20T00:00:00.000Z",
    });
    expect(parsed.lastSyncedDigest).toBe("sha_bp_legacy");
    expect(parsed.lastSyncedDetailDigest).toBeNull();
    expect(parsed.lastSyncedAt).toBeNull();
  });

  it("unconditionally gates bot_hub_apply_blueprint and bot_hub_promote_skill even under auto writePolicy", async () => {
    const bot = botStore.upsertBot(
      makeBotDefinition({
        id: "auto-policy-bot",
        scope: "team",
        ownerMemberId: "owner-jerry",
        teamSlug: "core",
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 120,
          writePolicy: "auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
        hubBinding: {
          hubUrl: "https://hub.example.test",
          envId: 9,
          envSlug: "mac-m4",
          blueprintId: "42",
          state: "attached",
          lastSyncedDigest: null,
          lastSyncedDetailDigest: null,
          lastSyncedAt: null,
          lastSeenDigest: null,
          lastSeenAt: null,
        },
      }),
    );
    botStore.ensureBotDir(bot.id, "", "# Mem\n");
    botStore.writePrivateSkill(bot.id, "safe-skill", "# Safe Skill\n");
    writeCredFile();

    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    const toolsList = createBotBuiltinTools({
      bot,
      hostId: "test-host",
      botStore,
      usageLedger,
      triggeredByMemberId: "alice",
    });
    const tools = new Map(toolsList.map((t) => [t.name, t]));
    const ctx = makeToolCtx();

    // Unconfirmed calls MUST return confirmationRequired even when writePolicy === "auto"
    const applyBlocked = await tools
      .get("bot_hub_apply_blueprint")!
      .execute({ expectedDetailDigest: "sha_d1", confirmed: false }, ctx);
    expect(applyBlocked.structuredContent).toEqual({ confirmationRequired: true });

    const promoteBlocked = await tools
      .get("bot_hub_promote_skill")!
      .execute({ skillId: "safe-skill", confirmed: false }, ctx);
    expect(promoteBlocked.structuredContent).toEqual({ confirmationRequired: true });
    expect(fetchMock).not.toHaveBeenCalled();

    // Diff tool is read-only and uses triggeredByMemberId ("alice")
    const detailBody = {
      id: 42,
      slug: "ops-bp",
      name: "Ops BP",
      role_description: null,
      updated_at: "2026-12-21T00:00:00.000Z",
      content_sha256: "sha_d1",
      blueprint_content_sha256: "sha_bp1",
      style_content_sha256: null,
      soul: "# Hub Soul",
      agents: "# Hub Agents",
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
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(detailBody));
    const diffRes = await tools.get("bot_hub_diff_blueprint")!.execute({}, ctx);
    expect(diffRes.structuredContent).toMatchObject({
      status: "ok",
      expectedDetailDigest: "sha_d1",
    });
    expect(fetchMock.mock.calls[0]?.[0]).toContain("?memberId=alice");

    // Confirmed apply succeeds
    fetchMock.mockResolvedValueOnce(jsonResponse(detailBody));
    const applyOk = await tools
      .get("bot_hub_apply_blueprint")!
      .execute({ expectedDetailDigest: "sha_d1", confirmed: true }, ctx);
    expect(applyOk.structuredContent).toMatchObject({ status: "ok", applied: true });
    expect(botStore.readSoul(bot.id)).toBe("# Hub Soul");

    // Confirmed promote sends memberId=alice and never leaks credential
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          ok: true,
          status: "staged_hub_local",
          deduplicated: false,
          candidate_id: "msc_1",
          staged_skill_id: "sk_1",
          skill_slug: "safe-skill",
          content_hash: "sha_s1",
          source_id: null,
          branch: null,
          commit_sha: null,
          pr_url: null,
          pr_number: null,
          manual_hint: null,
          warnings: [],
        },
        202,
      ),
    );
    const promoteOk = await tools
      .get("bot_hub_promote_skill")!
      .execute({ skillId: "safe-skill", confirmed: true }, ctx);
    expect(promoteOk.structuredContent).toMatchObject({
      status: "ok",
      promoteStatus: "staged_hub_local",
    });
    const reqBody = JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body)) as Record<
      string,
      unknown
    >;
    expect(reqBody.memberId).toBe("alice");
    expect("publish_mode" in reqBody).toBe(false);
    expect(JSON.stringify(promoteOk)).not.toContain(FAKE_CRED);
  });

  it("enforces BotRuntime authorization before network or disk access on Phase 1.5 RPCs", async () => {
    const memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "test-host",
      getRosterMembers: () => [
        {
          id: "owner-a",
          name: "Owner A",
          email: "owner@example.com",
          enabled: true,
          teams: ["alpha"],
        },
        {
          id: "viewer-a",
          name: "Viewer A",
          email: "viewer@example.com",
          enabled: true,
          teams: ["alpha"],
        },
        {
          id: "outsider",
          name: "Outsider",
          email: "out@example.com",
          enabled: true,
          teams: ["beta"],
        },
      ],
      usageLedger,
    });

    try {
      const bot = botStore.upsertBot(
        makeBotDefinition({
          id: "auth-team-bot",
          scope: "team",
          teamSlug: "alpha",
          ownerMemberId: "owner-a",
          maintainerMemberIds: [],
          hubBinding: {
            hubUrl: "https://hub.example.test",
            envId: 9,
            envSlug: "mac-m4",
            blueprintId: "42",
            state: "attached",
            lastSyncedDigest: null,
            lastSyncedDetailDigest: null,
            lastSyncedAt: null,
            lastSeenDigest: null,
            lastSeenAt: null,
          },
        }),
      );
      botStore.ensureBotDir(bot.id, "# Soul", "# Mem");
      botStore.writePrivateSkill(bot.id, "auth-skill", "# Skill\n");
      writeCredFile();

      const fetchMock = vi.fn<typeof fetch>(async () =>
        jsonResponse({
          id: 42,
          slug: "ops-bp",
          name: "Ops BP",
          role_description: null,
          updated_at: "2026-12-21T00:00:00.000Z",
          content_sha256: "sha_auth",
          blueprint_content_sha256: "sha_bp_auth",
          style_content_sha256: null,
          soul: "# Hub Soul",
          agents: "# Hub Agents",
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
      );
      vi.stubGlobal("fetch", fetchMock);

      // Outsider rejected on preview before any fetch
      await expect(
        runtime.previewHubBlueprint({ botId: bot.id, actorMemberId: "outsider" }),
      ).rejects.toThrow(/Permission denied/);
      expect(fetchMock).not.toHaveBeenCalled();

      // Viewer can preview (read-only)
      const viewerPreview = await runtime.previewHubBlueprint({
        botId: bot.id,
        actorMemberId: "viewer-a",
      });
      expect(viewerPreview.status).toBe("ok");
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Viewer (non-editor) rejected on apply and promote BEFORE any fetch or disk write
      fetchMock.mockClear();
      await expect(
        runtime.applyHubBlueprint({
          botId: bot.id,
          actorMemberId: "viewer-a",
          expectedDetailDigest: "sha_auth",
        }),
      ).rejects.toThrow(/Permission denied/);
      await expect(
        runtime.promoteHubSkill({
          botId: bot.id,
          actorMemberId: "viewer-a",
          skillId: "auth-skill",
        }),
      ).rejects.toThrow(/Permission denied/);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      memoryStore.close();
    }
  });

  it("enforces detachHubBinding authorization, idempotency, local file safety, and audit sanitization", () => {
    const memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "test-host",
      getRosterMembers: () => [
        {
          id: "owner-a",
          name: "Owner A",
          email: "owner@example.com",
          enabled: true,
          teams: ["alpha"],
        },
        {
          id: "viewer-a",
          name: "Viewer A",
          email: "viewer@example.com",
          enabled: true,
          teams: ["alpha"],
        },
        {
          id: "outsider",
          name: "Outsider",
          email: "out@example.com",
          enabled: true,
          teams: ["beta"],
        },
      ],
      usageLedger,
    });

    try {
      const unboundBot = botStore.upsertBot(
        makeBotDefinition({
          id: "unbound-detach-bot",
          scope: "team",
          teamSlug: "alpha",
          ownerMemberId: "owner-a",
        }),
      );
      expect(
        runtime.detachHubBinding({
          botId: unboundBot.id,
          actorMemberId: "owner-a",
          confirmed: true,
        }),
      ).toEqual({
        ok: true,
        detached: false,
        alreadyDetached: false,
        binding: null,
      });

      const bot = botStore.upsertBot(
        makeBotDefinition({
          id: "detach-team-bot",
          scope: "team",
          teamSlug: "alpha",
          ownerMemberId: "owner-a",
          maintainerMemberIds: [],
          hubBinding: {
            hubUrl: "https://hub.example.test",
            envId: 9,
            envSlug: "mac-m4",
            blueprintId: "42",
            state: "attached",
            lastSyncedDigest: "sha_bp_1",
            lastSyncedDetailDigest: "sha_dt_1",
            lastSyncedAt: "2026-12-20T00:00:00.000Z",
            lastSeenDigest: "sha_bp_2",
            lastSeenAt: "2026-12-21T00:00:00.000Z",
          },
        }),
      );
      botStore.ensureBotDir(bot.id, "# Local Soul", "# Local Memory");
      botStore.writeAgents(bot.id, "# Local Agents");
      botStore.writePrivateSkill(bot.id, "local-skill", "# Local Skill\n");
      botStore.writeKnowledgeDoc("bot", "knowledge/local-note.md", "# Local Knowledge\n", bot.id);
      writeCredFile();

      const patchSpy = vi.spyOn(botStore, "patchBot");
      // Viewer and outsider rejected BEFORE any patch
      expect(() =>
        runtime.detachHubBinding({
          botId: bot.id,
          actorMemberId: "viewer-a",
          confirmed: true,
        }),
      ).toThrow(/Permission denied/);
      expect(() =>
        runtime.detachHubBinding({
          botId: bot.id,
          actorMemberId: "outsider",
          confirmed: true,
        }),
      ).toThrow(/Permission denied/);
      expect(patchSpy).not.toHaveBeenCalled();
      expect(botStore.getBot(bot.id)?.hubBinding?.state).toBe("attached");
      expect(
        usageLedger
          .queryAuditEvents({ category: "policy_change", limit: 20, offset: 0 })
          .events.filter((e) => e.action === "bot.hub.detach").length,
      ).toBe(0);

      // Owner detaches cleanly; local files untouched; audit sanitized
      const detached = runtime.detachHubBinding({
        botId: bot.id,
        actorMemberId: "owner-a",
        confirmed: true,
      });
      expect(detached).toMatchObject({
        ok: true,
        detached: true,
        alreadyDetached: false,
        binding: {
          hubUrl: "https://hub.example.test",
          envId: 9,
          envSlug: "mac-m4",
          blueprintId: "42",
          state: "detached",
        },
      });
      expect(botStore.readSoul(bot.id)).toBe("# Local Soul");
      expect(botStore.readAgents(bot.id).content).toBe("# Local Agents");
      expect(botStore.readPrivateSkill(bot.id, "local-skill")).toBe("# Local Skill\n");
      expect(botStore.readKnowledgeDoc("bot", "knowledge/local-note.md", bot.id)?.content).toBe(
        "# Local Knowledge\n",
      );
      expect(botStore.readCoreMemory(bot.id).content).toBe("# Local Memory");

      const audits = usageLedger
        .queryAuditEvents({ category: "policy_change", limit: 20, offset: 0 })
        .events.filter((e) => e.action === "bot.hub.detach");
      expect(audits).toHaveLength(1);
      expect(JSON.stringify(audits[0])).toContain("https://hub.example.test");
      expect(JSON.stringify(audits[0])).toContain("mac-m4");
      expect(JSON.stringify(audits[0])).toContain("42");
      expect(JSON.stringify(audits[0])).not.toContain(FAKE_CRED);
      expect(JSON.stringify(detached)).not.toContain(FAKE_CRED);

      // Second call is idempotent and emits no duplicate audit event
      const second = runtime.detachHubBinding({
        botId: bot.id,
        actorMemberId: "owner-a",
        confirmed: true,
      });
      expect(second).toMatchObject({
        ok: true,
        detached: true,
        alreadyDetached: true,
        binding: { state: "detached" },
      });
      expect(
        usageLedger
          .queryAuditEvents({ category: "policy_change", limit: 20, offset: 0 })
          .events.filter((e) => e.action === "bot.hub.detach"),
      ).toHaveLength(1);
    } finally {
      memoryStore.close();
    }
  });

  it("rejects confirmed: false across detach, apply, and promote RPC input schemas", () => {
    expect(
      teamCollabBotsHubDetachRpc.input.safeParse({
        botId: "bot-1",
        actorMemberId: "owner-a",
        confirmed: false,
      }).success,
    ).toBe(false);
    expect(
      teamCollabBotsHubDetachRpc.input.safeParse({
        botId: "bot-1",
        actorMemberId: "owner-a",
      }).success,
    ).toBe(false);
    expect(
      teamCollabBotsHubDetachRpc.input.safeParse({
        botId: "bot-1",
        actorMemberId: "owner-a",
        confirmed: true,
      }).success,
    ).toBe(true);

    expect(
      teamCollabBotsHubBlueprintApplyRpc.input.safeParse({
        botId: "bot-1",
        actorMemberId: "owner-a",
        expectedDetailDigest: "sha_1",
        confirmed: false,
      }).success,
    ).toBe(false);
    expect(
      teamCollabBotsHubBlueprintApplyRpc.input.safeParse({
        botId: "bot-1",
        actorMemberId: "owner-a",
        expectedDetailDigest: "sha_1",
      }).success,
    ).toBe(true);
    expect(
      teamCollabBotsHubBlueprintApplyRpc.input.safeParse({
        botId: "bot-1",
        actorMemberId: "owner-a",
        expectedDetailDigest: "sha_1",
        confirmed: true,
      }).success,
    ).toBe(true);

    expect(
      teamCollabBotsHubPromoteSkillRpc.input.safeParse({
        botId: "bot-1",
        actorMemberId: "owner-a",
        skillId: "my-skill",
        confirmed: false,
      }).success,
    ).toBe(false);
    expect(
      teamCollabBotsHubPromoteSkillRpc.input.safeParse({
        botId: "bot-1",
        actorMemberId: "owner-a",
        skillId: "my-skill",
      }).success,
    ).toBe(true);
    expect(
      teamCollabBotsHubPromoteSkillRpc.input.safeParse({
        botId: "bot-1",
        actorMemberId: "owner-a",
        skillId: "my-skill",
        confirmed: true,
      }).success,
    ).toBe(true);
  });
});
