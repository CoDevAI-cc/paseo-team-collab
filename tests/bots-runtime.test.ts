// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import { BotTextOptimizer } from "../server/bot-text-optimizer.js";
import { SecretStore } from "../server/secret-store.js";
import {
  canMemberEditBot,
  canMemberViewBot,
  detectBotThreadModeDrift,
  isInternalBotAgentRecord,
  isInternalBotWorkspaceRecord,
  isInternalOptimizerAgentRecord,
  isManagedBotDirectory,
  isValidSimpleCronExpr,
  pickUrgentBotThreadId,
  resolveBotAgentModeCandidates,
  resolveMcpSecretHeader,
  sanitizeMcpEndpointHint,
  sortBotsForDock,
  splitBotProviderSpec,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_BOT_SCOPE_META_KEY,
  TEAM_COLLAB_INTERNAL_META_KEY,
  TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE,
} from "../shared/contracts.js";

describe("BotRuntime visibility, threads, secrets, and agent.open.before injection", () => {
  let tmpDir: string;
  let secretStore: SecretStore;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let runtime: BotRuntime;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-bot-runtime-"));
    secretStore = new SecretStore({ dataDir: tmpDir });
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
        { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
        { id: "bob", name: "Bob", email: "bob@acme.example", teams: ["mobile"], enabled: true },
      ],
    });
  });

  afterEach(() => {
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("enforces personal vs team visibility, edit permissions, and dynamic dock sorting", () => {
    const personal = {
      scope: "personal" as const,
      ownerMemberId: "jerry",
      teamSlug: null,
      maintainerMemberIds: [],
    };
    expect(canMemberViewBot(personal, "jerry", ["core"])).toBe(true);
    expect(canMemberViewBot(personal, "alice", ["core"])).toBe(false);
    expect(canMemberEditBot(personal, "alice")).toBe(false);

    const scopedTeam = {
      scope: "team" as const,
      ownerMemberId: "jerry",
      teamSlug: "core",
      maintainerMemberIds: ["alice"],
    };
    expect(canMemberViewBot(scopedTeam, "alice", ["core"])).toBe(true);
    expect(canMemberViewBot(scopedTeam, "bob", ["mobile"])).toBe(false);
    expect(canMemberEditBot(scopedTeam, "alice")).toBe(true);
    expect(canMemberEditBot(scopedTeam, "bob")).toBe(false);

    const sorted = sortBotsForDock(
      [
        { hostId: "m4", bot: { id: "a", name: "A", createdAt: "2026-12-15T01:00:00.000Z" } },
        { hostId: "m4", bot: { id: "b", name: "B", createdAt: "2026-12-15T02:00:00.000Z" } },
        { hostId: "m4", bot: { id: "c", name: "C", createdAt: "2026-12-15T03:00:00.000Z" } },
      ],
      ["m4:c"],
      ["m4:b", "m4:a"],
    );
    expect(sorted.map((s) => s.bot.id)).toEqual(["c", "b", "a"]);
  });

  it("creates team bots, routes [from @member] messages with queue fallback, and isolates MCP secrets", async () => {
    let seq = 0;
    const sentMessages: Array<{ text: string; options?: unknown }> = [];
    const createdCwds: string[] = [];

    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              status: "ready",
              models: [{ id: "gemini-4-hydrogen" }],
            },
          ],
        }),
      },
      agents: {
        create: async (opts: { cwd: string }) => {
          createdCwds.push(opts.cwd);
          seq += 1;
          return { id: `ag_bot_${seq}` };
        },
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag_bot_1",
                status: "idle",
                pendingPermissions: [{ id: "perm_1" }],
              },
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (_agentId: string) => ({
          send: async (text: string, options?: unknown) => {
            if (options && sentMessages.length === 0) {
              throw new Error("Unknown activeTurnBehavior");
            }
            sentMessages.push({ text, options });
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const mcpRes = runtime.upsertMcpTemplate({
      template: {
        id: "mem0",
        name: "Mem0 Cloud",
        transport: "http",
        url: "https://mcp.mem0.example/sse",
        args: [],
        env: {},
        headers: {},
        secretRefs: { Authorization: "mcp:mem0:Authorization" },
        role: "memory",
        enabled: true,
      },
      secretValues: { "mcp:mem0:Authorization": "Bearer super-secret-token" },
    });
    expect(mcpRes.configuredSecretKeys).toEqual(["mcp:mem0:Authorization"]);
    expect(JSON.stringify(mcpRes.templates)).not.toContain("super-secret-token");

    const created = await runtime.createBot(
      {
        id: "release-conductor",
        name: "Release Conductor",
        templateId: "conductor",
        scope: "team",
        actorMemberId: "jerry",
        teamSlug: "core",
        memoryPolicy: {
          mode: "hybrid",
          externalMcpIds: ["mem0"],
          autoExtractMemory: false,
          coreMemoryMaxBytes: 8192,
        },
        mcpBindings: [{ templateId: "mem0", enabled: true }],
      },
      mockPaseo,
    );
    expect(created.summary.bot.primaryAgentId).toBe("ag_bot_1");
    expect(created.summary.threads).toHaveLength(1);
    expect(created.summary.status).toBe("waiting_permission");
    expect(created.summary.unreadCount).toBe(1);

    const listed = await runtime.listBots("alice", mockPaseo);
    const listedSummary = listed.bots.find((b) => b.bot.id === "release-conductor");
    expect(listedSummary?.status).toBe("waiting_permission");
    expect(listedSummary?.unreadCount).toBe(1);

    const thread2 = await runtime.createThread(
      { botId: "release-conductor", actorMemberId: "alice", title: "v0.6.4 Hotfix" },
      mockPaseo,
    );
    expect(thread2.thread.agentId).toBe("ag_bot_2");
    expect(createdCwds[0]).toBe(createdCwds[1]);

    // First send exercises fallback when older host rejects activeTurnBehavior
    await runtime.sendMessage(
      {
        botId: "release-conductor",
        actorMemberId: "alice",
        text: "Check pending PRs",
      },
      mockPaseo,
    );
    expect(sentMessages[0]?.text).toBe("[from @alice] Check pending PRs");

    // Second send uses activeTurnBehavior: "queue"
    await runtime.sendMessage(
      {
        botId: "release-conductor",
        threadId: thread2.thread.threadId,
        actorMemberId: "jerry",
        text: "Prep changelog",
      },
      mockPaseo,
    );
    expect(sentMessages[1]?.text).toBe("[from @jerry] Prep changelog");
    expect(sentMessages[1]?.options).toEqual({ activeTurnBehavior: "queue" });

    // Non-bot agents are untouched in agent.open.before
    const regularHookRes = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_regular",
          workspaceId: "ws_1",
          provider: "claude",
          cwd: "/tmp/repo",
          reason: "create",
          purpose: "interactive",
          title: null,
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: mockPaseo, signal: new AbortController().signal },
    );
    expect(regularHookRes).toBeUndefined();

    // Managed Bot agent receives Soul, hybrid Memory prompt/tools, and resolved secret MCP headers
    const botHookRes = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_bot_1",
          workspaceId: null,
          provider: "antigravity/gemini-4-hydrogen",
          cwd: createdCwds[0]!,
          reason: "resume",
          purpose: "interactive",
          title: "Release Conductor",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "release-conductor",
            [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "team",
          },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: mockPaseo, signal: new AbortController().signal },
    );
    expect(botHookRes).toBeDefined();
    expect(botHookRes?.env.TEAM_COLLAB_BOT_ID).toBe("release-conductor");
    expect(botHookRes?.appendSystemPrompt?.[0]).toContain("[Bot Soul]");
    expect(botHookRes?.appendSystemPrompt?.[0]).toContain("Hybrid");
    expect(botHookRes?.appendSystemPrompt?.[0]).toContain("Mem0 Cloud");
    expect(botHookRes?.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "bot_memory_read",
        "bot_memory_write",
        "bot_memory_search",
        "bot_list_workspaces",
        "bot_notify_teammates",
      ]),
    );
    expect(botHookRes?.mcpServers.mem0).toEqual({
      type: "http",
      url: "https://mcp.mem0.example/sse",
      headers: { Authorization: "Bearer super-secret-token" },
    });

    // External-only MCP mode omits local memory tools
    await runtime.updateBot(
      {
        botId: "release-conductor",
        actorMemberId: "jerry",
        memoryPolicy: {
          mode: "mcp",
          externalMcpIds: ["mem0"],
          autoExtractMemory: false,
          coreMemoryMaxBytes: 8192,
        },
      },
      mockPaseo,
    );
    const mcpOnlyHookRes = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_bot_1",
          workspaceId: null,
          provider: "antigravity/gemini-4-hydrogen",
          cwd: createdCwds[0]!,
          reason: "resume",
          purpose: "interactive",
          title: "Release Conductor",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: "release-conductor",
          },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: mockPaseo, signal: new AbortController().signal },
    );
    const mcpOnlyToolNames = mcpOnlyHookRes?.tools.map((t) => t.name) ?? [];
    expect(mcpOnlyToolNames).not.toContain("bot_memory_read");
    expect(mcpOnlyToolNames).not.toContain("bot_memory_write");
    expect(mcpOnlyToolNames).not.toContain("bot_memory_search");
    expect(mcpOnlyToolNames).toContain("bot_list_workspaces");
    expect(mcpOnlyHookRes?.appendSystemPrompt?.[0]).toContain("External MCP");

    // Secret key scoping guards
    await expect(
      runtime.createBot(
        {
          id: "scoped-bot",
          name: "Scoped Bot",
          templateId: "ops",
          scope: "personal",
          actorMemberId: "jerry",
          inlineSecretValues: { "mcp:other:TOKEN": "leak" },
        },
        mockPaseo,
      ),
    ).rejects.toThrow(/Invalid secret key scope/);

    expect(() =>
      runtime.upsertMcpTemplate({
        template: {
          id: "ops-mcp",
          name: "Ops MCP",
          transport: "stdio",
          command: "npx",
          args: [],
          env: {},
          headers: {},
          secretRefs: {},
          role: "general",
          enabled: true,
        },
        secretValues: { "mcp:other-tpl:API_KEY": "bad" },
      }),
    ).toThrow(/Invalid secret key scope/);

    expect(() =>
      runtime.removeMcpTemplate({
        templateId: "ops-mcp",
        deleteSecretKeys: ["mcp:mem0:Authorization"],
      }),
    ).toThrow(/Invalid secret key scope/);
    expect(secretStore.getBotSecret("mcp:mem0:Authorization")).toBe("Bearer super-secret-token");

    // Switching avatar from uploaded image back to emoji clears image without reverting to preset
    const validPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52,
    ]);
    const validPngUri = `data:image/png;base64,${validPng.toString("base64")}`;
    await runtime.updateBot(
      {
        botId: "release-conductor",
        actorMemberId: "jerry",
        inlineSecretValues: { "bot:release-conductor:WEBHOOK": "https://hooks.example/1" },
      },
      mockPaseo,
    );
    const uploaded = await runtime.uploadAvatar(
      { botId: "release-conductor", actorMemberId: "jerry", dataUri: validPngUri },
      mockPaseo,
    );
    expect(uploaded.summary.avatarDataUri).toBe(validPngUri);

    const switchedToEmoji = await runtime.updateBot(
      {
        botId: "release-conductor",
        actorMemberId: "jerry",
        avatar: { kind: "emoji", emoji: "🚀", color: "teal" },
      },
      mockPaseo,
    );
    expect(switchedToEmoji.summary.bot.avatar).toEqual({
      kind: "emoji",
      emoji: "🚀",
      color: "teal",
    });
    expect(switchedToEmoji.summary.avatarDataUri).toBeNull();

    // Deleting a bot cleans up its bot-scoped secrets while leaving host MCP template secrets intact
    expect(secretStore.getBotSecret("bot:release-conductor:WEBHOOK")).toBe(
      "https://hooks.example/1",
    );
    await runtime.deleteBot({ botId: "release-conductor", actorMemberId: "jerry" }, mockPaseo);
    expect(secretStore.getBotSecret("bot:release-conductor:WEBHOOK")).toBeNull();
    expect(secretStore.getBotSecret("mcp:mem0:Authorization")).toBe("Bearer super-secret-token");
  });

  it("hides bot workspaces via background/metadata/directory guards, syncs writePolicy modeId, and uses template prefix for Chinese names", async () => {
    expect(
      isManagedBotDirectory("/Users/jerry/.paseo/plugin-data/team-collab/bots/bot-1d4ae3"),
    ).toBe(true);
    expect(
      isManagedBotDirectory("C:\\Users\\jerry\\.paseo\\plugin-data\\team-collab\\bots\\ops-abc"),
    ).toBe(true);
    expect(isManagedBotDirectory("/Users/jerry/projects/ai/paseo-team-collab")).toBe(false);
    expect(isManagedBotDirectory("/tmp/bots")).toBe(false);

    expect(
      isInternalBotWorkspaceRecord({
        directory: "",
        workspaceDirectory: "/Users/jerry/.paseo/plugin-data/team-collab/bots/bot-1",
      }),
    ).toBe(true);
    expect(
      isInternalBotAgentRecord({
        cwd: "/Users/jerry/.paseo/plugin-data/team-collab/bots/bot-1",
      }),
    ).toBe(true);
    expect(isValidSimpleCronExpr("0 9 * * 1-5")).toBe(true);
    expect(isValidSimpleCronExpr("0 9 * * 7")).toBe(true);
    expect(isValidSimpleCronExpr("not a cron")).toBe(false);
    expect(isValidSimpleCronExpr("99 9 * * *")).toBe(false);
    expect(isValidSimpleCronExpr("0 9 * * 5-7")).toBe(false);

    const createCalls: Array<{
      background?: boolean;
      config: { provider: string; modeId?: string };
    }> = [];
    const listCalls: Array<unknown> = [];
    const workspacePatches = new Map<string, Record<string, unknown>>();
    const modeChanges: Array<{ agentId: string; modeId: string }> = [];
    let rejectModeOnce = false;
    let seq = 0;

    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              status: "ready",
              models: [{ id: "gemini-4-hydrogen" }],
            },
          ],
        }),
      },
      workspaces: {
        ref: (wsId: string) => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            workspacePatches.set(wsId, patch);
          },
        }),
      },
      agents: {
        create: async (opts: {
          background?: boolean;
          config: { provider: string; modeId?: string };
        }) => {
          createCalls.push(opts);
          if (rejectModeOnce && opts.config.modeId) {
            throw new Error("Unsupported modeId option");
          }
          seq += 1;
          return { id: `ag_${seq}`, workspaceId: `wks_${seq}` };
        },
        list: async (opts?: unknown) => {
          listCalls.push(opts);
          return { entries: [], pageInfo: { hasNextPage: false, endCursor: null } };
        },
        ref: (agentId: string) => ({
          setMode: async (modeId: string) => {
            modeChanges.push({ agentId, modeId });
            return null;
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const opsCreated = await runtime.createBot(
      {
        name: "运维官",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
      },
      mockPaseo,
    );
    expect(opsCreated.summary.bot.id).toMatch(/^ops-[a-f0-9]{6}$/);
    expect(createCalls[0]?.background).toBe(true);
    expect(createCalls[0]?.config.modeId).toBe("auto");
    expect(workspacePatches.get("wks_1")).toEqual({
      [TEAM_COLLAB_BOT_ID_META_KEY]: opsCreated.summary.bot.id,
      [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "personal",
    });

    await runtime.updateBot(
      {
        botId: opsCreated.summary.bot.id,
        actorMemberId: "jerry",
        guardrails: {
          ...opsCreated.summary.bot.guardrails,
          writePolicy: "auto",
        },
      },
      mockPaseo,
    );
    expect(modeChanges).toEqual([{ agentId: "ag_1", modeId: "full-access" }]);

    await runtime.listBots("jerry", mockPaseo);
    expect(listCalls[0]).toEqual(expect.objectContaining({ includeBackground: true }));

    // Fallback when host rejects modeId still preserves background: true
    rejectModeOnce = true;
    const conductorCreated = await runtime.createBot(
      {
        name: "编排官",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
      },
      mockPaseo,
    );
    expect(conductorCreated.summary.bot.id).toMatch(/^conductor-[a-f0-9]{6}$/);
    expect(createCalls[1]?.background).toBe(true);
    expect(createCalls[1]?.config.modeId).toBe("auto");
    expect(createCalls[2]?.background).toBe(true);
    expect(createCalls[2]?.config.modeId).toBe("default");
    expect(createCalls[3]?.background).toBe(true);
    expect(createCalls[3]?.config.modeId).toBeUndefined();

    // Changing or clearing provider removes stale split model from BotDefinition
    rejectModeOnce = false;
    botStore.upsertBot({
      ...botStore.getBot(opsCreated.summary.bot.id)!,
      provider: "antigravity",
      model: "gemini-4-hydrogen",
    });
    const switchedProvider = await runtime.updateBot(
      {
        botId: opsCreated.summary.bot.id,
        actorMemberId: "jerry",
        provider: "codex",
      },
      mockPaseo,
    );
    expect(switchedProvider.summary.bot.provider).toBe("codex");
    expect(switchedProvider.summary.bot.model).toBeUndefined();

    botStore.upsertBot({
      ...botStore.getBot(opsCreated.summary.bot.id)!,
      provider: "antigravity",
      model: "gemini-4-hydrogen",
    });
    const clearedProvider = await runtime.updateBot(
      {
        botId: opsCreated.summary.bot.id,
        actorMemberId: "jerry",
        provider: null,
      },
      mockPaseo,
    );
    expect(clearedProvider.summary.bot.provider).toBeUndefined();
    expect(clearedProvider.summary.bot.model).toBeUndefined();
    expect(clearedProvider.summary.bot.thinkingOptionId).toBeUndefined();

    // Auto-clearing stale thinkingOptionId on model/provider changes and preserving slash-containing model.id
    botStore.upsertBot({
      ...botStore.getBot(opsCreated.summary.bot.id)!,
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      thinkingOptionId: "xhigh",
    });

    const renameOnly = await runtime.updateBot(
      {
        botId: opsCreated.summary.bot.id,
        actorMemberId: "jerry",
        name: "运维官-v2",
      },
      mockPaseo,
    );
    expect(renameOnly.summary.bot.thinkingOptionId).toBe("xhigh");

    const modelChangedImplicit = await runtime.updateBot(
      {
        botId: opsCreated.summary.bot.id,
        actorMemberId: "jerry",
        provider: "antigravity",
        model: "gemini-4-carbon",
      },
      mockPaseo,
    );
    expect(modelChangedImplicit.summary.bot.model).toBe("gemini-4-carbon");
    expect(modelChangedImplicit.summary.bot.thinkingOptionId).toBeUndefined();

    const explicitSlashAndThinking = await runtime.updateBot(
      {
        botId: opsCreated.summary.bot.id,
        actorMemberId: "jerry",
        provider: "opencode",
        model: "custom/gemini-pro",
        thinkingOptionId: "high",
      },
      mockPaseo,
    );
    expect(explicitSlashAndThinking.summary.bot.provider).toBe("opencode");
    expect(explicitSlashAndThinking.summary.bot.model).toBe("custom/gemini-pro");
    expect(explicitSlashAndThinking.summary.bot.thinkingOptionId).toBe("high");

    const switchedProviderClearsThinking = await runtime.updateBot(
      {
        botId: opsCreated.summary.bot.id,
        actorMemberId: "jerry",
        provider: "glm-acp-agent",
      },
      mockPaseo,
    );
    expect(switchedProviderClearsThinking.summary.bot.provider).toBe("glm-acp-agent");
    expect(switchedProviderClearsThinking.summary.bot.model).toBeUndefined();
    expect(switchedProviderClearsThinking.summary.bot.thinkingOptionId).toBeUndefined();

    const orphanCreate = await runtime.createBot(
      {
        name: "NoOrphanBot",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
        thinkingOptionId: "xhigh",
      },
      mockPaseo,
    );
    expect(orphanCreate.summary.bot.provider).toBeUndefined();
    expect(orphanCreate.summary.bot.thinkingOptionId).toBeUndefined();
  });

  it("supports thread rename, soft-archive/restore without deleting Paseo agent, external archive reconciliation, evolution resolution, and ephemeral BotTextOptimizer", async () => {
    let seq = 0;
    const refArchiveCalls: string[] = [];
    const setTitleCalls: Array<{ agentId: string; title: string }> = [];
    const refreshArchivedMap = new Map<string, string>();
    const optimizerCreateOpts: Array<Record<string, unknown>> = [];
    const optimizerMetadataPatches: Array<Record<string, unknown>> = [];

    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              status: "ready",
              models: [{ id: "gemini-4-hydrogen" }],
            },
          ],
        }),
      },
      workspaces: {
        create: async () => ({ id: "wks_bot_1" }),
        ref: () => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            optimizerMetadataPatches.push(patch);
          },
          setLabel: async () => ({ labels: [] }),
        }),
      },
      agents: {
        create: async (opts: Record<string, unknown>) => {
          optimizerCreateOpts.push(opts);
          seq += 1;
          const labels = (opts.labels ?? {}) as Record<string, unknown>;
          if (labels[TEAM_COLLAB_INTERNAL_META_KEY] === TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE) {
            return {
              id: `ag_opt_${seq}`,
              workspaceId: "wks_opt_1",
              waitForFinish: async () => ({
                status: "idle",
                lastMessage: JSON.stringify({
                  optimizedText: "# Polished Soul\n- Verify pack:check before tagging.",
                  summary: "Structured persona rules",
                }),
              }),
              archive: async () => {
                refArchiveCalls.push(`ag_opt_${seq}`);
                return {};
              },
            };
          }
          return {
            id: `ag_thr_${seq}`,
            workspaceId: "wks_bot_1",
          };
        },
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: (agentId: string) => ({
          setTitle: async (title: string) => {
            setTitleCalls.push({ agentId, title });
          },
          archive: async () => {
            refArchiveCalls.push(agentId);
            return { archivedAt: "2026-12-15T10:00:00.000Z" };
          },
          refresh: async () => {
            const archivedAt = refreshArchivedMap.get(agentId) ?? null;
            return { agent: { id: agentId, status: "idle", archivedAt } };
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const created = await runtime.createBot(
      {
        name: "Lifecycle Bot",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
      },
      mockPaseo,
    );
    const botId = created.summary.bot.id;
    const thr1 = created.summary.threads[0]!;
    const thr2Res = await runtime.createThread(
      { botId, title: "Incident 7", actorMemberId: "jerry" },
      mockPaseo,
    );
    const thr2 = thr2Res.thread;

    // 1. Rename persists locally & best-effort calls Paseo setTitle
    const renamed = await runtime.updateThread(
      { botId, threadId: thr2.threadId, title: "Release 0.6.4", actorMemberId: "jerry" },
      mockPaseo,
    );
    expect(renamed.thread.title).toBe("Release 0.6.4");
    expect(setTitleCalls).toEqual([{ agentId: thr2.agentId, title: "Release 0.6.4" }]);

    // 2. Soft-archive promotes next active thread and NEVER calls Paseo agent archive()
    const softArchived = await runtime.updateThread(
      { botId, threadId: thr1.threadId, archived: true, actorMemberId: "jerry" },
      mockPaseo,
    );
    expect(refArchiveCalls).toEqual([]);
    expect(softArchived.activeThreads.map((t) => t.threadId)).toEqual([thr2.threadId]);
    expect(softArchived.archivedThreads.map((t) => t.threadId)).toEqual([thr1.threadId]);
    expect(softArchived.archivedThreads[0]?.archivedReason).toBe("user");
    expect(botStore.getBot(botId)?.primaryAgentId).toBe(thr2.agentId);

    // 3. Restoring user-archived thread returns it to activeThreads
    const restored = await runtime.updateThread(
      { botId, threadId: thr1.threadId, archived: false, actorMemberId: "jerry" },
      mockPaseo,
    );
    expect(restored.activeThreads.map((t) => t.threadId)).toContain(thr1.threadId);
    expect(restored.archivedThreads).toEqual([]);

    // 4. External Paseo agent archive reconciles as paseo_archived & refuses restore
    refreshArchivedMap.set(thr2.agentId, "2026-12-15T11:00:00.000Z");
    await runtime.reconcileArchivedThreads(botId, mockPaseo);
    const brainAfterReconcile = runtime.readBrain({ botId, actorMemberId: "jerry" });
    expect(brainAfterReconcile.threads.map((t) => t.threadId)).toEqual([thr1.threadId]);
    expect(brainAfterReconcile.archivedThreads[0]?.archivedReason).toBe("paseo_archived");
    await expect(
      runtime.updateThread(
        { botId, threadId: thr2.threadId, archived: false, actorMemberId: "jerry" },
        mockPaseo,
      ),
    ).rejects.toThrow(/archived/i);

    // 5. Evolution proposals: accept writes SOUL.md / private skill, reject logs anti-preferences.md
    const soulProposal = memoryStore.createEvolutionProposal({
      proposalId: "evo_soul_1",
      botId,
      target: "soul",
      skillId: null,
      title: "Enforce pack:check",
      rationale: "Avoid broken tarballs",
      proposedMarkdown: "# Evolved Soul\n- Always run npm run pack:check",
      createdAt: "2026-12-15T12:00:00.000Z",
    });
    expect(() =>
      runtime.resolveEvolutionProposal({
        botId,
        proposalId: soulProposal.proposalId,
        decision: "accept",
        actorMemberId: "alice",
      }),
    ).toThrow(/permission/i);
    const accepted = runtime.resolveEvolutionProposal({
      botId,
      proposalId: soulProposal.proposalId,
      decision: "accept",
      editedMarkdown: "# Custom Evolved Soul\n- Always verify pack:check",
      actorMemberId: "jerry",
    });
    expect(accepted.proposal.status).toBe("accepted");
    expect(botStore.readSoul(botId)).toContain("# Custom Evolved Soul");

    const skillProposal = memoryStore.createEvolutionProposal({
      proposalId: "evo_skill_1",
      botId,
      target: "private_skill",
      skillId: "release-check",
      title: "Add release check skill",
      rationale: "Standardize tag checks",
      proposedMarkdown: "---\nname: Release Check\n---\nRun typecheck and pack:check.",
      createdAt: "2026-12-15T12:05:00.000Z",
    });
    runtime.resolveEvolutionProposal({
      botId,
      proposalId: skillProposal.proposalId,
      decision: "accept",
      actorMemberId: "jerry",
    });
    expect(botStore.readPrivateSkill(botId, "release-check")).toContain("Release Check");

    const rejectedProposal = memoryStore.createEvolutionProposal({
      proposalId: "evo_reject_1",
      botId,
      target: "soul",
      skillId: null,
      title: "Auto push without confirm",
      rationale: "Save time",
      proposedMarkdown: "# Unsafe Soul",
      createdAt: "2026-12-15T12:10:00.000Z",
    });
    const rejected = runtime.resolveEvolutionProposal({
      botId,
      proposalId: rejectedProposal.proposalId,
      decision: "reject",
      decisionNote: "Keep manual gate",
      actorMemberId: "jerry",
    });
    expect(rejected.proposal.status).toBe("rejected");
    expect(botStore.readArchiveMemory(botId, "memory/anti-preferences.md")?.content).toContain(
      "Auto push without confirm",
    );

    // 6. Ephemeral BotTextOptimizer enforces bot ACL, parses output, cleans up metadata, and is flagged internal
    const optimizer = new BotTextOptimizer({
      botStore,
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
        { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
      ],
    });
    await expect(
      optimizer.optimize(
        { fieldKind: "bot_soul", currentText: "draft", botId, actorMemberId: "alice" },
        mockPaseo,
      ),
    ).rejects.toThrow(/permission/i);

    const optRes = await optimizer.optimize(
      {
        fieldKind: "bot_soul",
        currentText: "help check release",
        instruction: "Tighten bullets",
        botId,
        actorMemberId: "jerry",
      },
      mockPaseo,
    );
    expect(optRes.ok).toBe(true);
    expect(optRes.optimizedText).toContain("Verify pack:check before tagging");
    expect(optRes.summary).toBe("Structured persona rules");

    const optCreate = optimizerCreateOpts[optimizerCreateOpts.length - 1]!;
    expect(optCreate.background).toBe(true);
    expect(optCreate.autoArchive).toBe(true);
    expect(
      isInternalOptimizerAgentRecord({
        labels: optCreate.labels,
        metadata: optCreate.metadata,
      }),
    ).toBe(true);
    expect(refArchiveCalls.some((id) => id.startsWith("ag_opt_"))).toBe(true);
    expect(
      optimizerMetadataPatches.some(
        (p) => p[TEAM_COLLAB_INTERNAL_META_KEY] === TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE,
      ),
    ).toBe(true);

    // 7. Regression checks:
    // (a) Non-idle failure with error message text returns ok: false and archives temp workspace
    const archivedWsIds: string[] = [];
    const refreshedAgentIds: string[] = [];
    const strictMockPaseo = {
      ...mockPaseo,
      workspaces: {
        ...mockPaseo.workspaces,
        archive: async (wsId: string) => {
          archivedWsIds.push(wsId);
          return {};
        },
      },
      agents: {
        ...mockPaseo.agents,
        create: async () => ({
          id: "ag_opt_fail",
          workspaceId: "wks_opt_temp",
          waitForFinish: async () => ({
            status: "failed",
            lastMessage: "Provider rate limit reached",
            error: "Rate limit",
          }),
          archive: async () => {
            refArchiveCalls.push("ag_opt_fail");
            return {};
          },
        }),
        list: async () => ({
          entries: [{ id: thr1.agentId, status: "idle", archivedAt: null }],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (agentId: string) => ({
          refresh: async () => {
            refreshedAgentIds.push(agentId);
            return { agent: { id: agentId, status: "idle", archivedAt: null } };
          },
          archive: async () => {
            refArchiveCalls.push(agentId);
            return { archivedAt: "2026-12-15T13:00:00.000Z" };
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const failedOpt = await optimizer.optimize(
      {
        fieldKind: "bot_soul",
        currentText: "Original text",
        botId,
        actorMemberId: "JERRY",
      },
      strictMockPaseo,
    );
    expect(failedOpt.ok).toBe(false);
    expect(failedOpt.optimizedText).toBe("Original text");
    expect(archivedWsIds).toEqual(["wks_opt_temp"]);

    // (b) reconcileArchivedThreads skips ref.refresh() when agents.list() already confirmed active
    await runtime.reconcileArchivedThreads(botId, strictMockPaseo);
    expect(refreshedAgentIds).not.toContain(thr1.agentId);

    // (c) deleteBot archives ALL threads including soft-archived ones
    await runtime.updateThread(
      { botId, threadId: thr1.threadId, archived: true, actorMemberId: "jerry" },
      mockPaseo,
    );
    await runtime.deleteBot({ botId, actorMemberId: "jerry" }, strictMockPaseo);
    expect(refArchiveCalls).toContain(thr1.agentId);
    expect(refArchiveCalls).toContain(thr2.agentId);
  });

  it("defaults new ops bots to safe-auto + orchestration, disambiguates duplicate thread titles, rolls over threads, and manages dedicated schedule threads", async () => {
    let seq = 0;
    const createdAgents: Array<{ title?: string; modeId?: string }> = [];
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              status: "ready",
              models: [{ id: "gemini-4-hydrogen" }],
            },
          ],
        }),
      },
      workspaces: {
        create: async () => ({ id: "wks_default" }),
        ref: () => ({
          setMetadata: async () => {},
          setLabel: async () => ({ labels: [] }),
        }),
      },
      agents: {
        create: async (opts: { title?: string; config?: { modeId?: string } }) => {
          seq += 1;
          createdAgents.push({ title: opts.title, modeId: opts.config?.modeId });
          return { id: `ag_pm_${seq}`, workspaceId: "wks_default" };
        },
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: () => ({
          archive: async () => ({ archivedAt: new Date().toISOString() }),
          refresh: async () => ({ agent: { status: "idle", archivedAt: null } }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    // 1. Default new ops bot uses safe-auto (host modeId="auto") and differentiated role tool groups
    const created = await runtime.createBot(
      {
        name: "运维官",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
      },
      mockPaseo,
    );
    const bot = created.summary.bot;
    expect(bot.guardrails.writePolicy).toBe("safe-auto");
    expect(bot.enabledBuiltinToolGroups).toEqual(["ops", "notify"]);
    expect(bot.eventSubscriptions).toEqual([]);
    expect(bot.planGateEnabled).toBe(true);
    expect(createdAgents[0]?.modeId).toBe("auto");

    const conductorBot = await runtime.createBot(
      { name: "编排官", templateId: "conductor", scope: "team", actorMemberId: "jerry" },
      mockPaseo,
    );
    expect(conductorBot.summary.bot.enabledBuiltinToolGroups).toEqual(["orchestration", "notify"]);
    expect(conductorBot.summary.bot.eventSubscriptions).toEqual([]);

    const messengerBot = await runtime.createBot(
      { name: "联络官", templateId: "messenger", scope: "team", actorMemberId: "jerry" },
      mockPaseo,
    );
    expect(messengerBot.summary.bot.enabledBuiltinToolGroups).toEqual(["notify"]);
    expect(messengerBot.summary.bot.eventSubscriptions).toEqual([]);

    // 2. Duplicate active thread titles are automatically disambiguated
    const git1 = await runtime.createThread(
      { botId: bot.id, title: "git", actorMemberId: "jerry" },
      mockPaseo,
    );
    const git2 = await runtime.createThread(
      { botId: bot.id, title: "git", actorMemberId: "jerry" },
      mockPaseo,
    );
    const git3 = await runtime.createThread(
      { botId: bot.id, title: "git", actorMemberId: "jerry" },
      mockPaseo,
    );
    expect(git1.thread.title).toBe("git");
    expect(git2.thread.title).toBe("git #2");
    expect(git3.thread.title).toBe("git #3");

    const maxLenTitle = "x".repeat(120);
    const max1 = await runtime.createThread(
      { botId: bot.id, title: maxLenTitle, actorMemberId: "jerry" },
      mockPaseo,
    );
    const max2 = await runtime.createThread(
      { botId: bot.id, title: maxLenTitle, actorMemberId: "jerry" },
      mockPaseo,
    );
    expect(max1.thread.title).toBe(maxLenTitle);
    expect(max2.thread.title).toHaveLength(120);
    expect(max2.thread.title).toBe(`${"x".repeat(117)} #2`);

    // 3. rolloverFromThreadId soft-archives primary thread and promotes the fresh thread
    const oldPrimary = created.summary.threads[0]!;
    const rolled = await runtime.createThread(
      {
        botId: bot.id,
        title: "Fresh Context",
        rolloverFromThreadId: oldPrimary.threadId,
        actorMemberId: "jerry",
      },
      mockPaseo,
    );
    expect(rolled.thread.isPrimary).toBe(true);
    expect(botStore.getBot(bot.id)?.primaryAgentId).toBe(rolled.thread.agentId);
    const brainAfterRoll = runtime.readBrain({ botId: bot.id, actorMemberId: "jerry" });
    expect(brainAfterRoll.archivedThreads.map((t) => t.threadId)).toContain(oldPrimary.threadId);
    expect(brainAfterRoll.threads.some((t) => t.threadId === oldPrimary.threadId)).toBe(false);

    // 4. ensureDedicatedScheduleThread reuses active Auto thread and respawns when archived
    const schedule = {
      id: "daily-patrol",
      name: "Daily Patrol",
      kind: "cron" as const,
      intervalMinutes: 1440,
      cronExpr: "0 9 * * *",
      prompt: "Check host",
      threadMode: "dedicated" as const,
      enabled: true,
    };
    const schedThr1 = await runtime.ensureDedicatedScheduleThread(
      botStore.getBot(bot.id)!,
      schedule,
      mockPaseo,
    );
    expect(schedThr1.title).toBe("Auto · Daily Patrol");
    expect(schedThr1.isPrimary).toBe(false);

    const schedThrAgain = await runtime.ensureDedicatedScheduleThread(
      botStore.getBot(bot.id)!,
      schedule,
      mockPaseo,
    );
    expect(schedThrAgain.threadId).toBe(schedThr1.threadId);

    await runtime.updateThread(
      { botId: bot.id, threadId: schedThr1.threadId, archived: true, actorMemberId: "jerry" },
      mockPaseo,
    );
    const schedThrRespawned = await runtime.ensureDedicatedScheduleThread(
      botStore.getBot(bot.id)!,
      schedule,
      mockPaseo,
    );
    expect(schedThrRespawned.threadId).not.toBe(schedThr1.threadId);
    expect(schedThrRespawned.agentId).not.toBe(schedThr1.agentId);
  });

  it("splits composite provider/model specs, normalizes Bearer MCP headers, and injects [Attached MCP Servers] safely", async () => {
    expect(splitBotProviderSpec("antigravity/gemini-4-hydrogen")).toEqual({
      provider: "antigravity",
      model: "gemini-4-hydrogen",
    });
    expect(splitBotProviderSpec("openrouter/anthropic/claude-sonnet-4")).toEqual({
      provider: "openrouter",
      model: "anthropic/claude-sonnet-4",
    });
    expect(resolveMcpSecretHeader("Bearer", "raw-tok-56")).toEqual({
      headerName: "Authorization",
      headerValue: "Bearer raw-tok-56",
    });
    expect(resolveMcpSecretHeader("bearer", "Bearer already-prefixed")).toEqual({
      headerName: "Authorization",
      headerValue: "Bearer already-prefixed",
    });
    expect(resolveMcpSecretHeader("X-API-Key", "secret-val")).toEqual({
      headerName: "X-API-Key",
      headerValue: "secret-val",
    });
    expect(
      sanitizeMcpEndpointHint({
        transport: "http",
        url: "https://user:pass@m26-ts.example/api/mcp?token=abc#frag",
      }),
    ).toBe("https://m26-ts.example/api/mcp");
    expect(
      sanitizeMcpEndpointHint({
        transport: "stdio",
        command: "/opt/bin/mcp-server --secret=/tmp/tok",
      }),
    ).toBe("mcp-server");
    expect(
      sanitizeMcpEndpointHint({
        transport: "http",
        url: "custom://internal-bus/path",
      }),
    ).toBeUndefined();

    const mockPaseo = {
      providers: {
        snapshot: async () => ({ entries: [] }),
      },
      workspaces: {
        create: async () => ({ id: "wks_mcp" }),
        ref: () => ({
          setMetadata: async () => {},
          setLabel: async () => ({ labels: [] }),
        }),
      },
      agents: {
        create: async () => ({ id: "ag_mcp_1", workspaceId: "wks_mcp" }),
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: () => ({
          archive: async () => ({ archivedAt: new Date().toISOString() }),
          refresh: async () => ({ agent: { status: "idle", archivedAt: null } }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    // Legacy Bearer secretRef + URL with query string
    runtime.upsertMcpTemplate({
      template: {
        id: "m26-ts",
        name: "m26-ts Ops MCP",
        transport: "http",
        url: "https://user:secret@m26-ts.example/api/mcp?env=prod#v1",
        args: [],
        env: {},
        headers: {},
        secretRefs: { Bearer: "mcp:m26-ts:Bearer" },
        role: "general",
        enabled: true,
      },
      secretValues: { "mcp:m26-ts:Bearer": "raw-token-56-chars" },
    });

    const created = await runtime.createBot(
      {
        name: "Liaison",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
        provider: "antigravity/gemini-4-hydrogen",
        mcpBindings: [{ templateId: "m26-ts", enabled: true }],
      },
      mockPaseo,
    );
    expect(created.summary.bot.provider).toBe("antigravity");
    expect(created.summary.bot.model).toBe("gemini-4-hydrogen");

    const updated = await runtime.updateBot(
      {
        botId: created.summary.bot.id,
        actorMemberId: "jerry",
        provider: "openrouter/anthropic/claude-sonnet-4",
      },
      mockPaseo,
    );
    expect(updated.summary.bot.provider).toBe("openrouter");
    expect(updated.summary.bot.model).toBe("anthropic/claude-sonnet-4");

    const hookReq = {
      agentId: "ag_mcp_1",
      workspaceId: null,
      provider: "antigravity",
      cwd: botStore.ensureBotDir(created.summary.bot.id),
      reason: "resume" as const,
      purpose: "interactive" as const,
      title: "Liaison",
      background: false,
      labels: {},
      metadata: {
        [TEAM_COLLAB_BOT_ID_META_KEY]: created.summary.bot.id,
        [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "personal",
      },
      tools: [],
      env: {},
      mcpServers: {},
    };

    const hookRes = await runtime.handleAgentOpenBefore(
      { request: hookReq },
      { paseo: mockPaseo, signal: new AbortController().signal },
    );
    expect(hookRes?.mcpServers?.["m26-ts"]).toEqual({
      type: "http",
      url: "https://user:secret@m26-ts.example/api/mcp?env=prod#v1",
      headers: { Authorization: "Bearer raw-token-56-chars" },
    });
    const promptBlock = hookRes?.appendSystemPrompt?.[0] ?? "";
    expect(promptBlock).toContain("[Attached MCP Servers]");
    expect(promptBlock).toContain(
      "m26-ts (name: m26-ts Ops MCP, role: general, http: https://m26-ts.example/api/mcp)",
    );
    expect(promptBlock).not.toContain("raw-token-56-chars");
    expect(promptBlock).not.toContain("user:secret");
    expect(promptBlock).not.toContain("?env=prod");

    const disabledMcpHookRes = await runtime.handleAgentOpenBefore(
      {
        request: {
          ...hookReq,
          capabilities: { mcpServers: false },
        } as unknown as Parameters<typeof runtime.handleAgentOpenBefore>[0]["request"],
      },
      { paseo: mockPaseo, signal: new AbortController().signal },
    );
    const noMcpPrompt = disabledMcpHookRes?.appendSystemPrompt?.[0] ?? "";
    expect(noMcpPrompt).not.toContain("[Attached MCP Servers]");
  });

  it("computes live status priority, delegated running, per-member unread tracking, and evolution proposals", async () => {
    let seq = 0;
    const liveEntries: Array<Record<string, unknown>> = [];
    const sentPayloads: string[] = [];

    const mockPaseo = {
      agents: {
        create: async () => {
          seq += 1;
          return { id: `ag_live_${seq}` };
        },
        list: async () => ({
          entries: liveEntries,
        }),
        ref: () => ({
          send: async (msg: string) => {
            sentPayloads.push(msg);
          },
          refresh: async () => ({ agent: { archivedAt: null } }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const created = await runtime.createBot(
      {
        name: "Ops Team Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        teamSlug: "core",
      },
      mockPaseo,
    );
    const botId = created.summary.bot.id;
    const thrMain = created.summary.threads[0]!;
    expect(created.summary.status).toBe("idle");
    expect(created.summary.unreadCount).toBe(0);
    expect(thrMain.unread).toBe(false);
    expect(thrMain.liveStatus).toBe("idle");

    const thrSub = (
      await runtime.createThread(
        { botId, actorMemberId: "jerry", title: "Incident #42" },
        mockPaseo,
      )
    ).thread;

    // 1. Delegated subagent running (parent agent idle, waitingOn: 1)
    liveEntries.push({
      id: thrSub.agentId,
      status: "idle",
      waitingOn: 1,
      localWaitingOn: 1,
      backgroundWork: { count: 1 },
      pendingPermissions: [],
    });
    const delegatedRes = await runtime.getBot(botId, "jerry", mockPaseo);
    expect(delegatedRes.summary?.status).toBe("running");
    expect(delegatedRes.summary?.delegatedRunningCount).toBe(1);
    expect(
      delegatedRes.summary?.threads.find((t) => t.threadId === thrSub.threadId)?.liveStatus,
    ).toBe("running");

    // 2. Delegated work completes with asks_user -> needs_input + urgent thread selection
    liveEntries.length = 0;
    memoryStore.recordThreadTurnCompletion(thrSub.threadId, {
      stopKind: "asks_user",
      asksUser: true,
      completedAt: "2026-12-15T12:00:00.000Z",
    });
    const asksRes = await runtime.getBot(botId, "jerry", mockPaseo);
    expect(asksRes.summary?.status).toBe("needs_input");
    expect(asksRes.summary?.needsInputCount).toBe(1);
    expect(asksRes.summary?.unreadCount).toBe(1);
    expect(pickUrgentBotThreadId(asksRes.summary?.threads ?? [])).toBe(thrSub.threadId);

    // 3. Per-member markRead clears unread/needs_input for jerry while keeping alice unread
    const markedJerry = await runtime.markRead(
      { botId, threadId: thrSub.threadId, actorMemberId: "jerry" },
      mockPaseo,
    );
    expect(markedJerry.ok).toBe(true);
    expect(markedJerry.summary?.status).toBe("idle");
    expect(markedJerry.summary?.unreadCount).toBe(0);
    expect(markedJerry.summary?.needsInputCount).toBe(0);

    const aliceView = await runtime.getBot(botId, "alice", mockPaseo);
    expect(aliceView.summary?.status).toBe("needs_input");
    expect(aliceView.summary?.unreadCount).toBe(1);

    // 4. Priority arbitration + pending evolution proposals
    memoryStore.recordThreadTurnCompletion(thrMain.threadId, {
      stopKind: "completed",
      asksUser: false,
      completedAt: "2026-12-15T12:05:00.000Z",
    });
    const unreadRes = await runtime.getBot(botId, "jerry", mockPaseo);
    expect(unreadRes.summary?.status).toBe("unread");
    expect(unreadRes.summary?.unreadThreadCount).toBe(1);

    await runtime.markRead(
      { botId, threadId: thrMain.threadId, actorMemberId: "jerry" },
      mockPaseo,
    );
    memoryStore.createEvolutionProposal({
      proposalId: "evo_unread_1",
      botId,
      target: "soul",
      skillId: null,
      title: "Add rollback check",
      rationale: "Repeated deploy issue",
      proposedMarkdown: "# Soul\n- Check rollback first",
      createdAt: "2026-12-15T12:06:00.000Z",
    });
    const evoRes = await runtime.getBot(botId, "jerry", mockPaseo);
    expect(evoRes.summary?.status).toBe("unread");
    expect(evoRes.summary?.pendingEvolutionCount).toBe(1);
    expect(evoRes.summary?.unreadCount).toBe(1);

    // waiting_permission outranks needs_input, error, running, and unread
    liveEntries.push({
      id: thrMain.agentId,
      status: "idle",
      pendingPermissions: [{ id: "perm_1" }],
    });
    const permRes = await runtime.getBot(botId, "alice", mockPaseo);
    expect(permRes.summary?.status).toBe("waiting_permission");
    expect(pickUrgentBotThreadId(permRes.summary?.threads ?? [])).toBe(thrMain.threadId);

    // 5. sendAutomatedMessage marks automated send once for agent.turn.before detection
    await runtime.sendAutomatedMessage(botId, "Run periodic check", mockPaseo);
    expect(sentPayloads.at(-1)).toBe("Run periodic check");
    expect(runtime.consumeRecentAutomatedSend(thrMain.agentId)).toBe(true);
    expect(runtime.consumeRecentAutomatedSend(thrMain.agentId)).toBe(false);
  });

  it("exposes liveProvider, liveModel, and liveThinkingOptionId on thread summaries", async () => {
    let seq = 0;
    const liveEntries: Array<Record<string, unknown>> = [];
    const mockPaseo = {
      agents: {
        create: async () => {
          seq += 1;
          return { id: `ag_model_${seq}` };
        },
        list: async () => ({
          entries: liveEntries,
        }),
        ref: () => ({
          send: async () => {},
          refresh: async () => ({ agent: { archivedAt: null } }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const created = await runtime.createBot(
      {
        name: "产品CTO",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
        provider: "antigravity",
        model: "gemini-4-neon",
        thinkingOptionId: "xhigh",
      },
      mockPaseo,
    );
    const botId = created.summary.bot.id;
    const thrMain = created.summary.threads[0]!;
    const thrSecondary = (
      await runtime.createThread(
        { botId, actorMemberId: "jerry", title: "Delegate · Audit" },
        mockPaseo,
      )
    ).thread;
    const thrBare = (
      await runtime.createThread(
        { botId, actorMemberId: "jerry", title: "Offline Thread" },
        mockPaseo,
      )
    ).thread;

    liveEntries.push(
      {
        id: thrMain.agentId,
        status: "idle",
        provider: "opencode",
        model: "opencode/subq-savant-1.4-free",
        thinkingOptionId: null,
        pendingPermissions: [],
      },
      {
        id: thrSecondary.agentId,
        status: "running",
        runtimeInfo: {
          provider: "antigravity",
          model: "gemini-4-neon",
          effectiveThinkingOptionId: "xhigh",
        },
        pendingPermissions: [],
      },
    );

    const fetched = await runtime.getBot(botId, "jerry", mockPaseo);
    const byId = new Map(fetched.summary?.threads.map((t) => [t.threadId, t]));

    expect(byId.get(thrMain.threadId)?.liveProvider).toBe("opencode");
    expect(byId.get(thrMain.threadId)?.liveModel).toBe("opencode/subq-savant-1.4-free");
    expect(byId.get(thrMain.threadId)?.liveThinkingOptionId).toBeUndefined();

    expect(byId.get(thrSecondary.threadId)?.liveProvider).toBe("antigravity");
    expect(byId.get(thrSecondary.threadId)?.liveModel).toBe("gemini-4-neon");
    expect(byId.get(thrSecondary.threadId)?.liveThinkingOptionId).toBe("xhigh");

    expect(byId.get(thrBare.threadId)?.liveProvider).toBeUndefined();
    expect(byId.get(thrBare.threadId)?.liveModel).toBeUndefined();
    expect(byId.get(thrBare.threadId)?.liveThinkingOptionId).toBeUndefined();
  });

  it("resolves provider-aware writePolicy mode chains, preserves manual full-access/plan threads on updateBot, exposes liveModeId, and syncs via updateThread", async () => {
    const antigravityModes = ["default", "accept-edits", "auto", "plan", "full-access"];
    expect(resolveBotAgentModeCandidates("confirm", antigravityModes)).toEqual(["default"]);
    expect(resolveBotAgentModeCandidates("safe-auto", antigravityModes)).toEqual([
      "auto",
      "accept-edits",
      "default",
    ]);
    expect(resolveBotAgentModeCandidates("auto", antigravityModes)).toEqual([
      "full-access",
      "auto",
      "default",
    ]);

    const glmModes = ["default", "accept_edits", "bypass_permissions"];
    expect(resolveBotAgentModeCandidates("safe-auto", glmModes)).toEqual([
      "accept_edits",
      "default",
    ]);
    expect(resolveBotAgentModeCandidates("auto", glmModes)).toEqual([
      "bypass_permissions",
      "default",
    ]);

    expect(resolveBotAgentModeCandidates("safe-auto", ["build", "plan"])).toEqual(["build"]);
    expect(resolveBotAgentModeCandidates("auto", ["build", "plan"])).toEqual(["build"]);
    expect(resolveBotAgentModeCandidates("confirm", ["build", "plan"])).toEqual([]);
    expect(resolveBotAgentModeCandidates("safe-auto", [])).toEqual([]);
    expect(resolveBotAgentModeCandidates("auto", null)).toEqual(["full-access", "auto"]);

    expect(detectBotThreadModeDrift({ writePolicy: "safe-auto", liveModeId: "default" })).toEqual({
      drifted: true,
      direction: "stricter",
      liveModeId: "default",
    });
    expect(
      detectBotThreadModeDrift({ writePolicy: "safe-auto", liveModeId: "full-access" }),
    ).toEqual({
      drifted: true,
      direction: "more_permissive",
      liveModeId: "full-access",
    });
    expect(detectBotThreadModeDrift({ writePolicy: "safe-auto", liveModeId: "auto" }).drifted).toBe(
      false,
    );
    expect(detectBotThreadModeDrift({ writePolicy: "safe-auto", liveModeId: "plan" }).drifted).toBe(
      false,
    );
    expect(detectBotThreadModeDrift({ writePolicy: "auto", liveModeId: "auto" })).toEqual({
      drifted: true,
      direction: "stricter",
      liveModeId: "auto",
    });
    expect(
      detectBotThreadModeDrift({ writePolicy: "auto", liveModeId: "bypass_permissions" }).drifted,
    ).toBe(false);
    expect(detectBotThreadModeDrift({ writePolicy: "confirm", liveModeId: "auto" })).toEqual({
      drifted: true,
      direction: "more_permissive",
      liveModeId: "auto",
    });
    expect(
      detectBotThreadModeDrift({
        writePolicy: "auto",
        liveModeId: "build",
        availableModeIds: ["build", "plan"],
      }).drifted,
    ).toBe(false);
    expect(
      detectBotThreadModeDrift({
        writePolicy: "safe-auto",
        liveModeId: "default",
        availableModeIds: ["default"],
      }).drifted,
    ).toBe(false);
    expect(
      detectBotThreadModeDrift({
        writePolicy: "auto",
        liveModeId: "auto",
        availableModeIds: antigravityModes,
      }),
    ).toEqual({
      drifted: true,
      direction: "stricter",
      liveModeId: "auto",
    });

    let seq = 0;
    const createConfigs: Array<Record<string, unknown>> = [];
    const setModeCalls: Array<{ agentId: string; modeId: string }> = [];
    const liveEntries: Array<Record<string, unknown>> = [];

    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              status: "available",
              models: [{ id: "gemini-4-hydrogen" }],
              modes: antigravityModes.map((id) => ({ id, label: id })),
            },
            {
              provider: "glm-acp-agent",
              enabled: true,
              status: "available",
              models: [{ id: "glm-5.4" }],
              modes: glmModes.map((id) => ({ id, label: id })),
            },
            {
              provider: "pi",
              enabled: true,
              status: "available",
              models: [{ id: "pi-default" }],
              modes: [],
            },
          ],
        }),
      },
      agents: {
        create: async (opts: { config: Record<string, unknown> }) => {
          createConfigs.push(opts.config);
          seq += 1;
          return { id: `ag_mode_${seq}` };
        },
        list: async () => ({
          entries: liveEntries,
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (agentId: string) => ({
          current: () => liveEntries.find((entry) => entry.id === agentId) ?? null,
          setMode: async (modeId: string) => {
            setModeCalls.push({ agentId, modeId });
            const existing = liveEntries.find((entry) => entry.id === agentId);
            if (existing) {
              existing.currentModeId = modeId;
            }
            return null;
          },
          refresh: async () => ({ agent: { archivedAt: null } }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    // 1. GLM safe-auto uses "accept_edits", Pi (modes: []) omits modeId cleanly
    await runtime.createBot(
      {
        name: "GLM Bot",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
        provider: "glm-acp-agent",
        model: "glm-5.4",
      },
      mockPaseo,
    );
    expect(createConfigs[0]?.modeId).toBe("accept_edits");

    await runtime.createBot(
      {
        name: "Pi Bot",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
        provider: "pi",
        model: "pi-default",
      },
      mockPaseo,
    );
    expect("modeId" in (createConfigs[1] ?? {})).toBe(false);

    // 2. Antigravity bot preserves manual full-access and plan sessions on non-confirm policy changes
    const agBotRes = await runtime.createBot(
      {
        name: "运维官",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
        provider: "antigravity",
        model: "gemini-4-hydrogen",
      },
      mockPaseo,
    );
    expect(createConfigs[2]?.modeId).toBe("auto");

    const botId = agBotRes.summary.bot.id;
    const thrFull = agBotRes.summary.threads[0]!;
    const thrPlan = (
      await runtime.createThread({ botId, title: "Plan", actorMemberId: "jerry" }, mockPaseo)
    ).thread;
    const thrDefault = (
      await runtime.createThread({ botId, title: "Default", actorMemberId: "jerry" }, mockPaseo)
    ).thread;

    liveEntries.push(
      {
        id: thrFull.agentId,
        status: "idle",
        currentModeId: "full-access",
        availableModes: antigravityModes.map((id) => ({ id })),
      },
      {
        id: thrPlan.agentId,
        status: "idle",
        runtimeInfo: { modeId: "plan" },
      },
      {
        id: thrDefault.agentId,
        status: "idle",
        currentModeId: "default",
      },
    );

    const fetched = await runtime.getBot(botId, "jerry", mockPaseo);
    const byId = new Map(fetched.summary?.threads.map((t) => [t.threadId, t]));
    expect(byId.get(thrFull.threadId)?.liveModeId).toBe("full-access");
    expect(byId.get(thrFull.threadId)?.liveAvailableModeIds).toEqual(antigravityModes);
    expect(byId.get(thrPlan.threadId)?.liveModeId).toBe("plan");
    expect(byId.get(thrDefault.threadId)?.liveModeId).toBe("default");

    // Relax safe-auto -> auto: awaits sync before building summary, upgrading default -> full-access while protecting full-access & plan
    setModeCalls.length = 0;
    const upgradedRes = await runtime.updateBot(
      {
        botId,
        actorMemberId: "jerry",
        guardrails: { ...agBotRes.summary.bot.guardrails, writePolicy: "auto" },
      },
      mockPaseo,
    );
    expect(setModeCalls).toEqual([{ agentId: thrDefault.agentId, modeId: "full-access" }]);
    expect(
      upgradedRes.summary.threads.find((t) => t.threadId === thrDefault.threadId)?.liveModeId,
    ).toBe("full-access");

    // Tighten auto -> safe-auto: manually raised full-access & plan remain protected
    setModeCalls.length = 0;
    await runtime.updateBot(
      {
        botId,
        actorMemberId: "jerry",
        guardrails: { ...agBotRes.summary.bot.guardrails, writePolicy: "safe-auto" },
      },
      mockPaseo,
    );
    expect(setModeCalls).toEqual([]);

    // Explicit confirm lockdown: applies default to full-access, while still respecting plan
    setModeCalls.length = 0;
    await runtime.updateBot(
      {
        botId,
        actorMemberId: "jerry",
        guardrails: { ...agBotRes.summary.bot.guardrails, writePolicy: "confirm" },
      },
      mockPaseo,
    );
    expect(setModeCalls).toEqual([
      { agentId: thrFull.agentId, modeId: "default" },
      { agentId: thrDefault.agentId, modeId: "default" },
    ]);

    // 3. updateThread({ syncWritePolicyMode: true }) enforces assertCanEdit and syncs target thread
    await runtime.updateBot(
      {
        botId,
        actorMemberId: "jerry",
        guardrails: { ...agBotRes.summary.bot.guardrails, writePolicy: "safe-auto" },
      },
      mockPaseo,
    );
    await expect(
      runtime.updateThread(
        {
          botId,
          threadId: thrFull.threadId,
          actorMemberId: "alice",
          title: "Unauthorized Rename",
          syncWritePolicyMode: true,
        },
        mockPaseo,
      ),
    ).rejects.toThrow();
    expect(memoryStore.getThread(thrFull.threadId)?.title).toBe(thrFull.title);

    liveEntries.find((e) => e.id === thrFull.agentId)!.currentModeId = "default";
    setModeCalls.length = 0;
    const synced = await runtime.updateThread(
      {
        botId,
        threadId: thrFull.threadId,
        actorMemberId: "jerry",
        syncWritePolicyMode: true,
      },
      mockPaseo,
    );
    expect(setModeCalls).toEqual([{ agentId: thrFull.agentId, modeId: "auto" }]);
    expect(synced.thread.liveModeId).toBe("auto");

    // Host/handle missing setMode or rejecting all modes must fail loudly rather than faking success
    const noSetModePaseo = {
      ...mockPaseo,
      agents: {
        ...mockPaseo.agents,
        ref: (agentId: string) => ({
          current: () => liveEntries.find((entry) => entry.id === agentId) ?? null,
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    await expect(
      runtime.updateThread(
        {
          botId,
          threadId: thrFull.threadId,
          actorMemberId: "jerry",
          syncWritePolicyMode: true,
        },
        noSetModePaseo,
      ),
    ).rejects.toThrow(/Live permission mode switching is unavailable/i);

    const rejectAllModesPaseo = {
      ...mockPaseo,
      agents: {
        ...mockPaseo.agents,
        ref: (agentId: string) => ({
          current: () => liveEntries.find((entry) => entry.id === agentId) ?? null,
          setMode: async (modeId: string) => {
            throw new Error(`Unsupported modeId '${modeId}'`);
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    await expect(
      runtime.updateThread(
        {
          botId,
          threadId: thrFull.threadId,
          actorMemberId: "jerry",
          syncWritePolicyMode: true,
        },
        rejectAllModesPaseo,
      ),
    ).rejects.toThrow(/rejected all compatible permission modes/i);

    // Non-mode errors (e.g. "Unknown model") must NOT be swallowed as unsupported mode errors
    let badModelCreateCalls = 0;
    const badModelPaseo = {
      providers: mockPaseo.providers,
      agents: {
        create: async () => {
          badModelCreateCalls += 1;
          throw new Error("Unknown model 'ghost-1'");
        },
      },
    } as unknown as PluginHookContext["paseo"];
    await expect(
      runtime.createThread(
        {
          botId,
          title: "Bad Model Thread",
          actorMemberId: "jerry",
        },
        badModelPaseo,
      ),
    ).rejects.toThrow(/Unknown model 'ghost-1'/);
    expect(badModelCreateCalls).toBe(1);
  });
});
