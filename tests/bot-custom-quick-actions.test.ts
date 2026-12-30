import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import { SecretStore } from "../server/secret-store.js";
import {
  BOT_QUICK_ACTION_ID_MAX_LEN,
  BOT_QUICK_ACTION_LABEL_MAX_LEN,
  BOT_QUICK_ACTION_PROMPT_MAX_LEN,
  BotDefinitionSchema,
  BotQuickActionSchema,
  BotQuickActionsInputSchema,
  MAX_BOT_QUICK_ACTIONS,
  TeamCollabBotsCreateInputSchema,
  teamCollabBotsUpdateRpc,
  type BotDefinition,
} from "../shared/contracts.js";

function makeBaseBot(overrides: Partial<BotDefinition> = {}): Record<string, unknown> {
  return {
    id: "qa-bot-1",
    name: "QA Bot",
    templateId: "custom",
    avatar: { kind: "preset", presetId: "conductor", color: "indigo" },
    scope: "team",
    ownerMemberId: "alice",
    teamSlug: "core",
    maintainerMemberIds: [],
    primaryAgentId: null,
    memoryPolicy: {
      mode: "local",
      externalMcpIds: [],
      autoExtractMemory: false,
      coreMemoryMaxBytes: 8192,
    },
    mcpBindings: [],
    enabledHostSkillIds: [],
    enabledBuiltinToolGroups: ["orchestration"],
    webhooks: [],
    schedules: [],
    eventSubscriptions: [],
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
    planGateEnabled: true,
    hidden: false,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

describe("Bot quickActions schema, store & runtime", () => {
  const tempDirs: string[] = [];
  const memoryStores: BotMemoryStore[] = [];

  afterEach(() => {
    while (memoryStores.length > 0) {
      memoryStores.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupRuntime() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-quick-actions-"));
    tempDirs.push(tmpDir);
    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    memoryStores.push(memoryStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "test-host",
      getRosterMembers: () => [
        { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
      ],
    });
    return { tmpDir, botStore, memoryStore, secretStore, runtime };
  }

  it("keeps legacy bots without quickActions and never drops a bot on corrupt items", () => {
    const legacy = makeBaseBot();
    delete legacy.quickActions;
    const legacyParsed = BotDefinitionSchema.safeParse(legacy);
    expect(legacyParsed.success).toBe(true);
    expect(legacyParsed.data?.quickActions).toEqual([]);

    const nonArray = BotDefinitionSchema.safeParse({
      ...makeBaseBot(),
      quickActions: "not-an-array",
    });
    expect(nonArray.success).toBe(true);
    expect(nonArray.data?.quickActions).toEqual([]);

    const mixed = BotDefinitionSchema.safeParse({
      ...makeBaseBot(),
      quickActions: [
        { id: "  check-1  ", label: "  Check  ", prompt: "  Run checks  ", kind: "prompt" },
        { id: "", label: "Bad empty id", prompt: "Skip me" },
        { id: "check-1", label: "Duplicate", prompt: "Skip duplicate" },
        { id: "bad-kind", label: "Bad kind", prompt: "Skip me", kind: "shell" },
        { id: "valid-2", label: "Notes", prompt: "Summarize changes" },
      ],
    });
    expect(mixed.success).toBe(true);
    expect(mixed.data?.quickActions).toEqual([
      { id: "check-1", label: "Check", prompt: "Run checks", kind: "prompt" },
      { id: "valid-2", label: "Notes", prompt: "Summarize changes" },
    ]);

    const overLimit = Array.from({ length: MAX_BOT_QUICK_ACTIONS + 5 }, (_, idx) => ({
      id: `item-${idx}`,
      label: `Item ${idx}`,
      prompt: `Prompt ${idx}`,
    }));
    const capped = BotDefinitionSchema.safeParse({
      ...makeBaseBot(),
      quickActions: overLimit,
    });
    expect(capped.success).toBe(true);
    expect(capped.data?.quickActions).toHaveLength(MAX_BOT_QUICK_ACTIONS);
    expect(capped.data?.quickActions?.[0]?.id).toBe("item-0");
    expect(capped.data?.quickActions?.[MAX_BOT_QUICK_ACTIONS - 1]?.id).toBe(
      `item-${MAX_BOT_QUICK_ACTIONS - 1}`,
    );
  });

  it("strictly validates BotQuickActionSchema and RPC create/update input schemas", () => {
    expect(BotQuickActionSchema.parse({ id: " a ", label: " b ", prompt: " c " })).toEqual({
      id: "a",
      label: "b",
      prompt: "c",
    });

    expect(
      BotQuickActionsInputSchema.safeParse([
        { id: "x".repeat(BOT_QUICK_ACTION_ID_MAX_LEN + 1), label: "Ok", prompt: "Ok" },
      ]).success,
    ).toBe(false);

    expect(
      BotQuickActionsInputSchema.safeParse([
        { id: "ok", label: "l".repeat(BOT_QUICK_ACTION_LABEL_MAX_LEN + 1), prompt: "Ok" },
      ]).success,
    ).toBe(false);

    expect(
      BotQuickActionsInputSchema.safeParse([
        { id: "ok", label: "Ok", prompt: "p".repeat(BOT_QUICK_ACTION_PROMPT_MAX_LEN + 1) },
      ]).success,
    ).toBe(false);

    expect(
      BotQuickActionsInputSchema.safeParse([{ id: "ok", label: "   ", prompt: "Ok" }]).success,
    ).toBe(false);

    expect(
      BotQuickActionsInputSchema.safeParse([
        { id: "dup", label: "First", prompt: "A" },
        { id: "dup", label: "Second", prompt: "B" },
      ]).success,
    ).toBe(false);

    expect(
      BotQuickActionsInputSchema.safeParse(
        Array.from({ length: MAX_BOT_QUICK_ACTIONS + 1 }, (_, i) => ({
          id: `qa-${i}`,
          label: `Label ${i}`,
          prompt: `Prompt ${i}`,
        })),
      ).success,
    ).toBe(false);

    expect(
      TeamCollabBotsCreateInputSchema.safeParse({
        name: "Release",
        actorMemberId: "alice",
        quickActions: [{ id: "rel", label: "Release", prompt: "Check release", kind: "prompt" }],
      }).success,
    ).toBe(true);

    expect(
      teamCollabBotsUpdateRpc.input.safeParse({
        botId: "qa-bot-1",
        actorMemberId: "alice",
        quickActions: null,
      }).success,
    ).toBe(true);

    expect(
      teamCollabBotsUpdateRpc.input.safeParse({
        botId: "qa-bot-1",
        actorMemberId: "alice",
        quickActions: [{ id: "bad", label: "", prompt: "oops" }],
      }).success,
    ).toBe(false);
  });

  it("persists quickActions on create/update, preserves on undefined, clears on null/[], rejects invalid", async () => {
    const { botStore, runtime } = setupRuntime();

    const created = await runtime.createBot(
      {
        name: "Release Helper",
        templateId: "custom",
        scope: "team",
        actorMemberId: "alice",
        teamSlug: "core",
        quickActions: [
          { id: "check-ci", label: "CI check", prompt: "Check failing CI jobs", kind: "prompt" },
          { id: "changelog", label: "Changelog", prompt: "Summarize commits", kind: "prompt" },
        ],
      },
      null,
    );

    const botId = created.summary.bot.id;
    expect(created.summary.bot.quickActions).toEqual([
      { id: "check-ci", label: "CI check", prompt: "Check failing CI jobs", kind: "prompt" },
      { id: "changelog", label: "Changelog", prompt: "Summarize commits", kind: "prompt" },
    ]);

    // Update omitting quickActions (undefined) must keep existing items.
    const unchanged = await runtime.updateBot(
      {
        botId,
        actorMemberId: "alice",
        name: "Release Helper v2",
      },
      null,
    );
    expect(unchanged.summary.bot.name).toBe("Release Helper v2");
    expect(unchanged.summary.bot.quickActions).toHaveLength(2);

    // Invalid direct update must throw and leave persisted state untouched.
    await expect(
      runtime.updateBot(
        {
          botId,
          actorMemberId: "alice",
          quickActions: [
            { id: "dup", label: "A", prompt: "A" },
            { id: "dup", label: "B", prompt: "B" },
          ],
        },
        null,
      ),
    ).rejects.toThrow();
    expect(botStore.getBot(botId)?.quickActions).toHaveLength(2);

    // Explicit null clears to [].
    const clearedByNull = await runtime.updateBot(
      {
        botId,
        actorMemberId: "alice",
        quickActions: null,
      },
      null,
    );
    expect(clearedByNull.summary.bot.quickActions).toEqual([]);
    expect(botStore.getBot(botId)?.quickActions).toEqual([]);

    // Re-add then clear explicitly with [].
    await runtime.updateBot(
      {
        botId,
        actorMemberId: "alice",
        quickActions: [{ id: "one", label: "One", prompt: "First prompt" }],
      },
      null,
    );
    expect(botStore.getBot(botId)?.quickActions).toHaveLength(1);

    const clearedByEmpty = await runtime.updateBot(
      {
        botId,
        actorMemberId: "alice",
        quickActions: [],
      },
      null,
    );
    expect(clearedByEmpty.summary.bot.quickActions).toEqual([]);
    expect(botStore.getBot(botId)?.quickActions).toEqual([]);

    // Direct store patchBot with null clears to [].
    await runtime.updateBot(
      {
        botId,
        actorMemberId: "alice",
        quickActions: [{ id: "two", label: "Two", prompt: "Second prompt" }],
      },
      null,
    );
    const patched = botStore.patchBot(botId, (current) => ({
      ...current,
      quickActions: null,
      updatedAt: new Date().toISOString(),
    }));
    expect(patched?.quickActions).toEqual([]);
  });

  it("rejects invalid quickActions before writing secrets or deleting an existing avatar", async () => {
    const { botStore, secretStore, runtime } = setupRuntime();

    // createBot: invalid quickActions + inlineSecretValues must not write secrets or bot.
    await expect(
      runtime.createBot(
        {
          name: "Bad Create",
          templateId: "custom",
          scope: "team",
          actorMemberId: "alice",
          teamSlug: "core",
          inlineSecretValues: { "bot:bad-create:API_TOKEN": "should-not-persist" },
          quickActions: [{ id: "bad", label: "", prompt: "oops" }],
        },
        null,
      ),
    ).rejects.toThrow();
    expect(botStore.listBots()).toHaveLength(0);
    expect(secretStore.listBotSecretKeys()).toEqual([]);

    // updateBot: invalid quickActions + inlineSecretValues + avatar change must keep secrets and image avatar.
    const created = await runtime.createBot(
      {
        name: "Avatar Bot",
        templateId: "custom",
        scope: "team",
        actorMemberId: "alice",
        teamSlug: "core",
        avatarDataUri:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        quickActions: [{ id: "valid-1", label: "Valid", prompt: "Valid prompt" }],
      },
      null,
    );
    const botId = created.summary.bot.id;
    const beforeAvatar = botStore.readAvatarDataUri(botId);
    expect(beforeAvatar).toBeTruthy();

    await expect(
      runtime.updateBot(
        {
          botId,
          actorMemberId: "alice",
          avatar: { kind: "preset", presetId: "conductor", color: "indigo" },
          inlineSecretValues: { [`bot:${botId}:NEW_SECRET`]: "must-not-write" },
          quickActions: [
            { id: "dup", label: "A", prompt: "A" },
            { id: "dup", label: "B", prompt: "B" },
          ],
        },
        null,
      ),
    ).rejects.toThrow();

    expect(secretStore.listBotSecretKeys()).toEqual([]);
    expect(botStore.readAvatarDataUri(botId)).toBe(beforeAvatar);
    expect(botStore.getBot(botId)?.avatar.kind).toBe("image");
    expect(botStore.getBot(botId)?.quickActions).toEqual([
      { id: "valid-1", label: "Valid", prompt: "Valid prompt" },
    ]);
  });
});
