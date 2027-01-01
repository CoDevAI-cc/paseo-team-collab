// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotMemoryStore } from "../server/bot-memory.js";
import {
  BotRuntime,
  MAX_HOST_ARCHIVE_PER_TICK,
  computeDelegationThreadId,
  computeTaskDelegationThreadId,
} from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import { HostSnapshotService } from "../server/host-snapshot-service.js";
import { BotTaskService } from "../server/bot-task-service.js";
import { BotTextOptimizer } from "../server/bot-text-optimizer.js";
import { ModelRouter } from "../server/model-router.js";
import { RoutingFailoverManager } from "../server/routing-failover.js";
import { SecretStore } from "../server/secret-store.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  BOT_LEARNING_PROMPT_VERSION,
  BOT_PERIODIC_LEARNING_SCHEDULE_ID,
  BOT_THREAD_AUTO_TITLE_MAX_CHARS,
  buildDefaultLearningSchedule,
  canMemberEditBot,
  canMemberViewBot,
  cloneDefaultHostModelRoutingSettings,
  computeBotDockAlertSummary,
  computeBotDockDragDrop,
  computeBotDockReorder,
  computeBotDockTogglePin,
  DEFAULT_BOT_KNOWLEDGE_POLICY,
  deriveConciseDelegationTitle,
  isDelegationTitleStopword,
  detectBotThreadModeDrift,
  formatAutoThreadTitleFromMessage,
  formatDelegationThreadTitle,
  getDefaultAgentsMarkdown,
  groupAndSortBotThreads,
  isBotFrontstageVisible,
  isBotThreadEligibleForSettledArchive,
  isBotThreadPlaceholderTitle,
  isInternalBotAgentRecord,
  isInternalBotWorkspaceRecord,
  isInternalOptimizerAgentRecord,
  isLegacyDefaultLearningPrompt,
  isManagedBotDirectory,
  isValidSimpleCronExpr,
  makeBotDockKey,
  normalizeDelegationTitle,
  parseAgentRoutingMetadata,
  partitionBotsByVisibility,
  pickPrimaryBotThreadId,
  pickQuickJumpThreads,
  pickUrgentBotThreadId,
  refreshLegacyLearningSchedule,
  resolveBotAgentModeCandidates,
  resolveBotThreadKind,
  resolveDefaultBotThreadId,
  resolveEvolutionProposalRelPath,
  resolveEvolutionRiskTier,
  resolveMcpSecretHeader,
  sanitizeMcpEndpointHint,
  sortBotsByUrgency,
  sortBotsForDock,
  splitBotProviderSpec,
  TeamCollabBotsCreateInputSchema,
  teamCollabBotsUpdateRpc,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_BOT_SCOPE_META_KEY,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
  TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY,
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
      hostSnapshotService: new HostSnapshotService({ ttlMs: 0 }),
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

    // 2. Soft-archive clears primaryAgentId (no forced fallback) and NEVER calls Paseo agent archive()
    const softArchived = await runtime.updateThread(
      { botId, threadId: thr1.threadId, archived: true, actorMemberId: "jerry" },
      mockPaseo,
    );
    expect(refArchiveCalls).toEqual([]);
    expect(softArchived.activeThreads.map((t) => t.threadId)).toEqual([thr2.threadId]);
    expect(softArchived.archivedThreads.map((t) => t.threadId)).toEqual([thr1.threadId]);
    expect(softArchived.archivedThreads[0]?.archivedReason).toBe("user");
    expect(botStore.getBot(botId)?.primaryAgentId).toBeNull();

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

    // 5. threadRotation: "per_run" creates a fresh kind="schedule" thread on every call
    const perRunSchedule = {
      ...schedule,
      id: "per-run-patrol",
      name: "Per Run Patrol",
      threadRotation: "per_run" as const,
    };
    const pr1 = await runtime.ensureDedicatedScheduleThread(
      botStore.getBot(bot.id)!,
      perRunSchedule,
      mockPaseo,
      { nowMs: Date.parse("2026-12-23T08:00:00.000Z") },
    );
    const pr2 = await runtime.ensureDedicatedScheduleThread(
      botStore.getBot(bot.id)!,
      perRunSchedule,
      mockPaseo,
      { nowMs: Date.parse("2026-12-23T08:00:30.000Z") },
    );
    expect(pr1.threadId).not.toBe(pr2.threadId);
    expect(pr1.agentId).not.toBe(pr2.agentId);
    expect(pr1.kind).toBe("schedule");
    expect(pr2.kind).toBe("schedule");
    expect(pr1.isPrimary).toBe(false);
    expect(pr1.title).toContain("Auto · Per Run Patrol");

    // 6. threadRotation: "daily" reuses same-day thread in schedule.timezone and rolls over across midnight
    const dailySchedule = {
      ...schedule,
      id: "daily-shanghai-patrol",
      name: "Daily Shanghai",
      timezone: "Asia/Shanghai",
      threadRotation: "daily" as const,
    };
    // 2026-12-23T15:30:00Z = 2026-12-23 23:30 Asia/Shanghai
    const day1Run1 = await runtime.ensureDedicatedScheduleThread(
      botStore.getBot(bot.id)!,
      dailySchedule,
      mockPaseo,
      { nowMs: Date.parse("2026-12-23T15:30:00.000Z") },
    );
    const day1Run2 = await runtime.ensureDedicatedScheduleThread(
      botStore.getBot(bot.id)!,
      dailySchedule,
      mockPaseo,
      { nowMs: Date.parse("2026-12-23T15:55:00.000Z") },
    );
    expect(day1Run1.title).toBe("Auto · Daily Shanghai (2026-12-23)");
    expect(day1Run2.threadId).toBe(day1Run1.threadId);

    // 2026-12-23T16:05:00Z = 2026-12-24 00:05 Asia/Shanghai (cross-day rollover)
    const day2Run1 = await runtime.ensureDedicatedScheduleThread(
      botStore.getBot(bot.id)!,
      dailySchedule,
      mockPaseo,
      { nowMs: Date.parse("2026-12-23T16:05:00.000Z") },
    );
    expect(day2Run1.title).toBe("Auto · Daily Shanghai (2026-12-24)");
    expect(day2Run1.threadId).not.toBe(day1Run1.threadId);

    // Archiving today's thread still allows respawning a fresh replacement thread for today
    await runtime.updateThread(
      { botId: bot.id, threadId: day2Run1.threadId, archived: true, actorMemberId: "jerry" },
      mockPaseo,
    );
    const day2Respawn = await runtime.ensureDedicatedScheduleThread(
      botStore.getBot(bot.id)!,
      dailySchedule,
      mockPaseo,
      { nowMs: Date.parse("2026-12-23T17:00:00.000Z") },
    );
    expect(day2Respawn.threadId).not.toBe(day2Run1.threadId);
    expect(day2Respawn.title).toBe("Auto · Daily Shanghai (2026-12-24)");

    // 7. threadMode: "primary" ignores threadRotation
    const primaryTarget = await runtime.resolveScheduleTargetThread(
      botStore.getBot(bot.id)!,
      {
        ...dailySchedule,
        threadMode: "primary",
        threadRotation: "per_run",
      },
      mockPaseo,
    );
    expect(primaryTarget.delivery).toBe("primary");
    expect(primaryTarget.thread.isPrimary).toBe(true);
  });

  it("supports threadRotation (none/daily/per_run) for eventSubscriptions and archives stale schedule threads after 7 days", async () => {
    const ledgerDir = fs.mkdtempSync(path.join(tmpDir, "sched-archive-ledger-"));
    const ledger = new UsageLedger({ dataDir: ledgerDir });
    const rt = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      usageLedger: ledger,
      getHostId: () => "m4",
      getRosterMembers: () => [
        {
          id: "jerry",
          name: "Jerry",
          email: "jerry@acme.example",
          teams: ["core"],
          enabled: true,
        },
      ],
    });
    let agentSeq = 0;
    const liveAgents = new Map<
      string,
      {
        id: string;
        status: string;
        archivedAt: string | null;
        pendingPermissions: unknown[];
        waitingOn: number;
      }
    >();
    const archivedAgentIds: string[] = [];
    let listShouldThrow = false;
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          const id = `ag_sched_rot_${++agentSeq}`;
          liveAgents.set(id, {
            id,
            status: "idle",
            archivedAt: null,
            pendingPermissions: [],
            waitingOn: 0,
          });
          return { id };
        },
        list: async () => {
          if (listShouldThrow) {
            throw new Error("agents.list unavailable");
          }
          return {
            entries: Array.from(liveAgents.values()),
            pageInfo: { hasNextPage: false, endCursor: null },
          };
        },
        ref: (agentId: string) => ({
          send: async () => {},
          archive: async () => {
            archivedAgentIds.push(agentId);
            const existing = liveAgents.get(agentId);
            if (existing) existing.archivedAt = new Date().toISOString();
            return { archivedAt: new Date().toISOString() };
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const { summary } = await rt.createBot(
      {
        id: "ops-watch-test",
        name: "Ops Watch",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      mockPaseo,
    );
    const bot = summary.bot;

    // 1. eventSubscriptions default (none) reuses one kind='schedule' thread
    const noneSub = {
      id: "ops-watch-none",
      eventKind: "turn.pr_created" as const,
      promptTemplate: "Check {summary}",
      threadMode: "dedicated" as const,
      enabled: true,
    };
    const eNone1 = await rt.ensureDedicatedEventThread(bot, noneSub, mockPaseo, {
      nowMs: Date.parse("2026-12-20T08:00:00.000Z"),
    });
    const eNone2 = await rt.ensureDedicatedEventThread(bot, noneSub, mockPaseo, {
      nowMs: Date.parse("2026-12-21T08:00:00.000Z"),
    });
    expect(eNone1.kind).toBe("schedule");
    expect(eNone2.threadId).toBe(eNone1.threadId);

    // 2. eventSubscriptions threadRotation='daily' reuses same-day thread and rotates next day
    const dailySub = {
      ...noneSub,
      id: "ops-watch-daily",
      threadRotation: "daily" as const,
    };
    const eDay1a = await rt.resolveEventTargetThread(bot, dailySub, mockPaseo, {
      nowMs: Date.parse("2026-12-20T02:00:00.000Z"),
    });
    const eDay1b = await rt.resolveEventTargetThread(bot, dailySub, mockPaseo, {
      nowMs: Date.parse("2026-12-20T05:00:00.000Z"),
    });
    const eDay2 = await rt.resolveEventTargetThread(bot, dailySub, mockPaseo, {
      nowMs: Date.parse("2026-12-21T12:00:00.000Z"),
    });
    expect(eDay1a.thread.kind).toBe("schedule");
    expect(eDay1b.thread.threadId).toBe(eDay1a.thread.threadId);
    expect(eDay2.thread.threadId).not.toBe(eDay1a.thread.threadId);

    // 3. eventSubscriptions threadRotation='per_run' creates fresh thread per call
    const perRunSub = {
      ...noneSub,
      id: "ops-watch-per-run",
      threadRotation: "per_run" as const,
    };
    const ePr1 = await rt.resolveEventTargetThread(bot, perRunSub, mockPaseo, {
      nowMs: Date.parse("2026-12-20T08:00:00.000Z"),
    });
    const ePr2 = await rt.resolveEventTargetThread(bot, perRunSub, mockPaseo, {
      nowMs: Date.parse("2026-12-20T08:00:30.000Z"),
    });
    expect(ePr1.thread.kind).toBe("schedule");
    expect(ePr2.thread.threadId).not.toBe(ePr1.thread.threadId);

    // 4. Stale schedule thread sweep (7-day retention)
    const nowMs = Date.parse("2026-12-27T12:00:00.000Z");
    const msPerDay = 24 * 60 * 60 * 1000;
    const oldIso = new Date(nowMs - 8 * msPerDay).toISOString();
    const boundaryIso = new Date(nowMs - 7 * msPerDay).toISOString();
    const freshIso = new Date(nowMs - 2 * msPerDay).toISOString();

    const makeSchedThread = (
      threadId: string,
      agentId: string,
      lastActivityAt: string,
      extra?: { isPrimary?: boolean; pinnedAt?: string | null; status?: string },
    ) => {
      liveAgents.set(agentId, {
        id: agentId,
        status: extra?.status ?? "idle",
        archivedAt: null,
        pendingPermissions: [],
        waitingOn: 0,
      });
      memoryStore.upsertThread({
        threadId,
        botId: bot.id,
        agentId,
        title: `Auto · ${threadId}`,
        isPrimary: extra?.isPrimary ?? false,
        kind: "schedule",
        pinnedAt: extra?.pinnedAt ?? null,
        createdByMemberId: null,
        createdAt: oldIso,
        lastActivityAt,
      });
    };

    makeSchedThread("thr_sched_old", "ag_sched_old", oldIso);
    makeSchedThread("thr_evt_old", "ag_evt_old", oldIso);
    makeSchedThread("thr_sched_boundary", "ag_sched_boundary", boundaryIso);
    makeSchedThread("thr_sched_fresh", "ag_sched_fresh", freshIso);
    makeSchedThread("thr_sched_pinned", "ag_sched_pinned", oldIso, { pinnedAt: freshIso });
    makeSchedThread("thr_sched_running", "ag_sched_running", oldIso, { status: "running" });
    makeSchedThread("thr_sched_active_run", "ag_sched_active_run", oldIso);
    makeSchedThread("thr_sched_primary", "ag_sched_primary", oldIso, { isPrimary: true });

    // Direct BotMemoryStore check: archiveStaleScheduleThreadsBatch sets 'auto_stale' and enforces guards
    makeSchedThread("thr_sched_mem_old", "ag_sched_mem_old", oldIso);
    const memBatchRes = memoryStore.archiveStaleScheduleThreadsBatch({
      botId: bot.id,
      candidates: [
        { threadId: "thr_sched_mem_old", expectedLastActivityAt: oldIso },
        { threadId: "thr_sched_boundary", expectedLastActivityAt: boundaryIso },
        { threadId: "thr_sched_pinned", expectedLastActivityAt: oldIso },
        { threadId: "thr_sched_primary", expectedLastActivityAt: oldIso },
      ],
      cutoffMs: nowMs - 7 * msPerDay,
      nowMs,
    });
    expect(memBatchRes.archivedThreadIds).toEqual(["thr_sched_mem_old"]);
    expect(memBatchRes.skippedThreadIds).toEqual([
      "thr_sched_boundary",
      "thr_sched_pinned",
      "thr_sched_primary",
    ]);
    expect(memoryStore.getThread("thr_sched_mem_old")?.archivedReason).toBe("auto_stale");
    expect(
      memoryStore.archiveStaleScheduleThreadsBatch({
        botId: bot.id,
        candidates: [{ threadId: "thr_sched_mem_old", expectedLastActivityAt: oldIso }],
        cutoffMs: nowMs - 7 * msPerDay,
        nowMs,
      }),
    ).toEqual({ archivedThreadIds: [], skippedThreadIds: ["thr_sched_mem_old"] });

    const rtInternals = rt as unknown as { activeRunThreadIds: Set<string> };
    rtInternals.activeRunThreadIds.add("thr_sched_active_run");
    try {
      // If agents.list fails, sweep skips without archiving
      listShouldThrow = true;
      expect(await rt.sweepStaleScheduleThreads(mockPaseo, nowMs)).toEqual({
        archivedThreadIds: [],
      });
      listShouldThrow = false;

      // Actual sweep archives only >7d non-primary, non-pinned, non-running schedule/event threads
      // and syncs them to the host (which transitions archivedReason from 'auto_stale' to 'paseo_archived').
      const sweepRes = await rt.sweepStaleScheduleThreads(mockPaseo, nowMs);
      expect(new Set(sweepRes.archivedThreadIds)).toEqual(
        new Set(["thr_sched_old", "thr_evt_old"]),
      );
      expect(memoryStore.getThread("thr_sched_old")?.archivedReason).toBe("paseo_archived");
      expect(memoryStore.getThread("thr_evt_old")?.archivedReason).toBe("paseo_archived");
      expect(memoryStore.getThreadHostArchivedAt("thr_sched_old")).not.toBeNull();
      expect(memoryStore.getThreadHostArchivedAt("thr_evt_old")).not.toBeNull();
      expect(memoryStore.getThread("thr_sched_boundary")?.archivedAt).toBeNull();
      expect(memoryStore.getThread("thr_sched_fresh")?.archivedAt).toBeNull();
      expect(memoryStore.getThread("thr_sched_pinned")?.archivedAt).toBeNull();
      expect(memoryStore.getThread("thr_sched_running")?.archivedAt).toBeNull();
      expect(memoryStore.getThread("thr_sched_active_run")?.archivedAt).toBeNull();
      expect(memoryStore.getThread("thr_sched_primary")?.archivedAt).toBeNull();
      expect(archivedAgentIds).toEqual(expect.arrayContaining(["ag_sched_old", "ag_evt_old"]));

      const auditEvents = ledger
        .queryAuditEvents({ category: "workspace_lifecycle", limit: 20 })
        .events.filter((e) => e.action === "bot.thread.auto_archived_stale_schedule");
      expect(auditEvents).toHaveLength(1);
      expect(auditEvents[0]?.targetOwnerId).toBe(`bot:${bot.id}`);

      // Idempotent second run
      expect(await rt.sweepStaleScheduleThreads(mockPaseo, nowMs)).toEqual({
        archivedThreadIds: [],
      });

      // 5. Hydration protects active schedule & event runs across restart (empty in-memory sets),
      //    and settling an event run clears active tracking so it can be archived later.
      const rtRestarted = new BotRuntime({
        botStore,
        memoryStore,
        secretStore,
        usageLedger: ledger,
        getHostId: () => "m4",
        getRosterMembers: () => [
          {
            id: "jerry",
            name: "Jerry",
            email: "jerry@acme.example",
            teams: ["core"],
            enabled: true,
          },
        ],
      });
      await rtRestarted.updateBot(
        {
          botId: bot.id,
          actorMemberId: "jerry",
          eventSubscriptions: [noneSub],
        },
        mockPaseo,
      );
      makeSchedThread("thr_sched_hydrated", "ag_sched_hydrated", oldIso);
      makeSchedThread("thr_evt_hydrated", "ag_evt_hydrated", oldIso);
      const recentRunIso = new Date(nowMs - 60_000).toISOString();
      memoryStore.recordTriggerRun(
        {
          runId: "run_sched_hyd_1",
          botId: bot.id,
          source: "schedule",
          triggerId: "sched-hyd",
          status: "queued",
          summary: "Queued sched",
          threadId: "thr_sched_hydrated",
          createdAt: recentRunIso,
        },
        {
          threadId: "thr_sched_hydrated",
          threadTitle: "Auto · thr_sched_hydrated",
          agentId: "ag_sched_hydrated",
          delivery: "dedicated",
          settlementStatus: "queued",
          settledAt: null,
        },
      );
      memoryStore.recordTriggerRun(
        {
          runId: "run_evt_hyd_1",
          botId: bot.id,
          source: "event",
          triggerId: noneSub.id,
          status: "queued",
          summary: "Queued event",
          threadId: "thr_evt_hydrated",
          createdAt: recentRunIso,
        },
        {
          threadId: "thr_evt_hydrated",
          threadTitle: `Event · ${noneSub.id} (${noneSub.eventKind})`,
          agentId: "ag_evt_hydrated",
          delivery: "dedicated",
          settlementStatus: "queued",
          settledAt: null,
        },
      );

      // Fresh runtime has empty in-memory sets; hydration from SQLite must guard both active threads,
      // while thr_sched_active_run (only in old rt's memory) is no longer protected.
      expect(await rtRestarted.sweepStaleScheduleThreads(mockPaseo, nowMs)).toEqual({
        archivedThreadIds: ["thr_sched_active_run"],
      });
      expect(memoryStore.getThread("thr_sched_hydrated")?.archivedAt).toBeNull();
      expect(memoryStore.getThread("thr_evt_hydrated")?.archivedAt).toBeNull();

      // Settling the event run clears activeRunThreadIds/activeRunAgentIds and allows archive.
      const evtSettleRes = await rtRestarted.handleScheduledRunTurnAfter({
        botId: bot.id,
        botAgentId: "ag_evt_hydrated",
        threadId: "thr_evt_hydrated",
        outcomeKind: "completed",
        stopKind: "done",
        asksUser: false,
        promptText: "[Event: turn.pr_created] Check PR #1",
        resultSummary: "All green",
        nowMs,
      });
      expect(evtSettleRes.settledRunId).toBe("run_evt_hyd_1");
      const settledEvtTracking = memoryStore.getTriggerRunTracking("run_evt_hyd_1");
      expect(settledEvtTracking?.settledAt).not.toBeNull();
      expect(settledEvtTracking?.settlementStatus).toBe("completed");
      expect(settledEvtTracking?.status).toBe("completed");
      expect(await rtRestarted.sweepStaleScheduleThreads(mockPaseo, nowMs)).toEqual({
        archivedThreadIds: ["thr_evt_hydrated"],
      });
      expect(memoryStore.getThread("thr_sched_hydrated")?.archivedAt).toBeNull();

      // 5b. Post-hydration DB active run & asks_user threads are protected by sweep,
      //     and hydrate insert aligns status with settlementStatus.
      makeSchedThread("thr_sched_post_hyd_run", "ag_sched_post_hyd_run", oldIso);
      makeSchedThread("thr_sched_asks_user", "ag_sched_asks_user", oldIso);
      memoryStore.recordThreadTurnCompletion("thr_sched_asks_user", {
        stopKind: "asks_user",
        asksUser: true,
        completedAt: oldIso,
      });
      memoryStore.recordTriggerRun(
        {
          runId: "run_post_hyd_active",
          botId: bot.id,
          source: "event",
          triggerId: noneSub.id,
          status: "queued",
          summary: "Inserted after initial hydration",
          threadId: "thr_sched_post_hyd_run",
          createdAt: recentRunIso,
        },
        {
          threadId: "thr_sched_post_hyd_run",
          threadTitle: "Auto · thr_sched_post_hyd_run",
          agentId: "ag_sched_post_hyd_run",
          delivery: "dedicated",
          settlementStatus: "queued",
          settledAt: null,
        },
      );
      expect(await rtRestarted.sweepStaleScheduleThreads(mockPaseo, nowMs)).toEqual({
        archivedThreadIds: [],
      });
      expect(memoryStore.getThread("thr_sched_post_hyd_run")?.archivedAt).toBeNull();
      expect(memoryStore.getThread("thr_sched_asks_user")?.archivedAt).toBeNull();

      // Direct TOCTOU check in archiveStaleScheduleThreadsBatch skips threads with active run.
      expect(
        memoryStore.archiveStaleScheduleThreadsBatch({
          botId: bot.id,
          candidates: [{ threadId: "thr_sched_post_hyd_run", expectedLastActivityAt: oldIso }],
          cutoffMs: nowMs - 7 * msPerDay,
          nowMs,
          activeRunSinceIso: new Date(nowMs - 24 * 60 * 60_000).toISOString(),
        }),
      ).toEqual({ archivedThreadIds: [], skippedThreadIds: ["thr_sched_post_hyd_run"] });
      // Omitting activeRunSinceIso still enforces the default 24h active-run guard.
      expect(
        memoryStore.archiveStaleScheduleThreadsBatch({
          botId: bot.id,
          candidates: [{ threadId: "thr_sched_post_hyd_run", expectedLastActivityAt: oldIso }],
          cutoffMs: nowMs - 7 * msPerDay,
          nowMs,
        }),
      ).toEqual({ archivedThreadIds: [], skippedThreadIds: ["thr_sched_post_hyd_run"] });

      await rtRestarted.settleScheduledRun({
        runId: "run_hydrate_completed",
        botId: bot.id,
        scheduleId: noneSub.id,
        source: "event",
        status: "completed",
        resultSummary: "Hydrated terminal",
        alreadyPersisted: false,
        nowMs,
      });
      const hydDone = memoryStore.getTriggerRunTracking("run_hydrate_completed");
      expect(hydDone?.status).toBe("completed");
      expect(hydDone?.settlementStatus).toBe("completed");
      expect(hydDone?.settledAt).not.toBeNull();

      await rtRestarted.settleScheduledRun({
        runId: "run_hydrate_canceled",
        botId: bot.id,
        scheduleId: noneSub.id,
        source: "event",
        status: "canceled",
        resultSummary: "Hydrated canceled",
        alreadyPersisted: false,
        nowMs,
      });
      const hydCanceled = memoryStore.getTriggerRunTracking("run_hydrate_canceled");
      expect(hydCanceled?.status).toBe("canceled");
      expect(hydCanceled?.settlementStatus).toBe("canceled");

      // 6. Cursor continuation / wrap-around with maxScanThreads & maxDueArchives
      const cursorNowMs = nowMs;
      const staleIds = [
        "thr_sched_cur_1",
        "thr_sched_cur_2",
        "thr_sched_cur_3",
        "thr_sched_cur_4",
        "thr_sched_cur_5",
      ];
      for (const [idx, tid] of staleIds.entries()) {
        makeSchedThread(
          tid,
          `ag_cur_${idx + 1}`,
          new Date(nowMs - (15 - idx) * msPerDay).toISOString(),
        );
      }
      const c1 = await rtRestarted.sweepStaleScheduleThreads(mockPaseo, cursorNowMs, {
        maxScanThreads: 2,
        maxDueArchives: 2,
      });
      const c2 = await rtRestarted.sweepStaleScheduleThreads(mockPaseo, cursorNowMs, {
        maxScanThreads: 2,
        maxDueArchives: 2,
      });
      const c3 = await rtRestarted.sweepStaleScheduleThreads(mockPaseo, cursorNowMs, {
        maxScanThreads: 2,
        maxDueArchives: 2,
      });
      const c4 = await rtRestarted.sweepStaleScheduleThreads(mockPaseo, cursorNowMs, {
        maxScanThreads: 2,
        maxDueArchives: 2,
      });
      expect(c1.archivedThreadIds).toHaveLength(2);
      expect(c2.archivedThreadIds).toHaveLength(2);
      expect(c3.archivedThreadIds).toHaveLength(1);
      expect(c4.archivedThreadIds).toEqual([]);
      expect(
        new Set([...c1.archivedThreadIds, ...c2.archivedThreadIds, ...c3.archivedThreadIds]),
      ).toEqual(new Set(staleIds));

      // 7. Concurrent ensureDedicatedEventThread (none & daily) creates only 1 Paseo agent each
      let concurrentCreates = 0;
      const slowPaseo = {
        ...mockPaseo,
        agents: {
          ...mockPaseo.agents,
          create: async () => {
            concurrentCreates += 1;
            await new Promise((resolve) => setTimeout(resolve, 25));
            const id = `ag_evt_conc_${concurrentCreates}`;
            liveAgents.set(id, {
              id,
              status: "idle",
              archivedAt: null,
              pendingPermissions: [],
              waitingOn: 0,
            });
            return { id };
          },
        },
      } as unknown as PluginHookContext["paseo"];
      const concNoneSub = {
        ...noneSub,
        id: "ops-watch-conc-none",
        threadRotation: "none" as const,
      };
      const [n1, n2] = await Promise.all([
        rtRestarted.ensureDedicatedEventThread(bot, concNoneSub, slowPaseo, { nowMs }),
        rtRestarted.ensureDedicatedEventThread(bot, concNoneSub, slowPaseo, { nowMs }),
      ]);
      expect(n1.threadId).toBe(n2.threadId);
      expect(n1.agentId).toBe(n2.agentId);
      expect(concurrentCreates).toBe(1);

      const concDailySub = {
        ...noneSub,
        id: "ops-watch-conc-daily",
        threadRotation: "daily" as const,
      };
      const [d1, d2] = await Promise.all([
        rtRestarted.ensureDedicatedEventThread(bot, concDailySub, slowPaseo, { nowMs }),
        rtRestarted.ensureDedicatedEventThread(bot, concDailySub, slowPaseo, { nowMs }),
      ]);
      expect(d1.threadId).toBe(d2.threadId);
      expect(d1.agentId).toBe(d2.agentId);
      expect(concurrentCreates).toBe(2);
    } finally {
      rtInternals.activeRunThreadIds.delete("thr_sched_active_run");
      ledger.close();
    }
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
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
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

  it("maintains botOrder >= pinnedBotKeys across dock reorder, drag-drop, and pin toggles, and aggregates alerts/urgency/quick-jumps", () => {
    const items = [
      { hostId: "m4", bot: { id: "a", name: "Alpha", createdAt: "2026-12-15T01:00:00.000Z" } },
      { hostId: "m4", bot: { id: "b", name: "Beta", createdAt: "2026-12-15T02:00:00.000Z" } },
      { hostId: "m4", bot: { id: "c", name: "Gamma", createdAt: "2026-12-15T03:00:00.000Z" } },
      { hostId: "m4", bot: { id: "d", name: "Delta", createdAt: "2026-12-15T04:00:00.000Z" } },
    ];
    const keys = items.map((i) => makeBotDockKey(i.hostId, i.bot.id));

    // Move pinned item left inside pinned zone
    const r1 = computeBotDockReorder({
      sortedKeys: keys,
      pinnedKeys: ["m4:a", "m4:b"],
      existingOrder: [...keys, "offline:z"],
      targetKey: "m4:b",
      targetIndex: 0,
    });
    expect(r1.pinnedBotKeys).toEqual(["m4:b", "m4:a"]);
    expect(r1.botOrder).toEqual(["m4:b", "m4:a", "m4:c", "m4:d", "offline:z"]);
    expect(sortBotsForDock(items, r1.pinnedBotKeys, r1.botOrder).map((i) => i.bot.id)).toEqual([
      "b",
      "a",
      "c",
      "d",
    ]);

    // Move unpinned item across pin boundary (into index 1 where 2 pinned items exist -> pins it)
    const r2 = computeBotDockReorder({
      sortedKeys: r1.botOrder.slice(0, 4),
      pinnedKeys: r1.pinnedBotKeys,
      existingOrder: r1.botOrder,
      targetKey: "m4:c",
      targetIndex: 1,
    });
    expect(r2.pinnedBotKeys).toEqual(["m4:b", "m4:c", "m4:a"]);
    expect(r2.botOrder.slice(0, 4)).toEqual(["m4:b", "m4:c", "m4:a", "m4:d"]);
    expect(r2.botOrder).toContain("offline:z");

    // Drag-drop pinned item past unpinned item -> unpins it cleanly
    const r3 = computeBotDockDragDrop({
      sortedKeys: ["m4:b", "m4:c", "m4:a", "m4:d"],
      pinnedKeys: ["m4:b", "m4:c", "m4:a"],
      existingOrder: ["m4:b", "m4:c", "m4:a", "m4:d"],
      sourceKey: "m4:b",
      targetKey: "m4:d",
      position: "after",
    });
    expect(r3.pinnedBotKeys).toEqual(["m4:c", "m4:a"]);
    expect(r3.botOrder).toEqual(["m4:c", "m4:a", "m4:d", "m4:b"]);
    expect(sortBotsForDock(items, r3.pinnedBotKeys, r3.botOrder).map((i) => i.bot.id)).toEqual([
      "c",
      "a",
      "d",
      "b",
    ]);

    // Toggle pin when none pinned -> pins at index 0; toggle unpin -> places right after pinned group
    const t1 = computeBotDockTogglePin({
      sortedKeys: ["m4:a", "m4:b", "m4:c"],
      pinnedKeys: [],
      existingOrder: ["m4:a", "m4:b", "m4:c"],
      targetKey: "m4:c",
    });
    expect(t1.pinnedBotKeys).toEqual(["m4:c"]);
    expect(t1.botOrder).toEqual(["m4:c", "m4:a", "m4:b"]);

    const t2 = computeBotDockTogglePin({
      sortedKeys: t1.botOrder,
      pinnedKeys: t1.pinnedBotKeys,
      existingOrder: t1.botOrder,
      targetKey: "m4:c",
    });
    expect(t2.pinnedBotKeys).toEqual([]);
    expect(t2.botOrder).toEqual(["m4:c", "m4:a", "m4:b"]);

    // Alert separation + urgency sort + quick jump
    const makeSummary = (
      id: string,
      status: "idle" | "running" | "waiting_permission" | "needs_input" | "unread" | "error",
      extra?: Partial<{
        unreadCount: number;
        pendingEvolutionCount: number;
        driftAlertTaskCount: number;
        needsInputCount: number;
        unreadThreadCount: number;
        threads: Array<{
          threadId: string;
          botId: string;
          agentId: string;
          title: string;
          isPrimary: boolean;
          createdByMemberId: string | null;
          createdAt: string;
          lastActivityAt: string;
          liveStatus?:
            | "idle"
            | "running"
            | "waiting_permission"
            | "needs_input"
            | "unread"
            | "error";
          unread?: boolean;
        }>;
      }>,
    ) => ({
      bot: {
        id,
        name: `Bot ${id}`,
        templateId: "conductor" as const,
        avatar: {
          kind: "preset" as const,
          presetId: "conductor" as const,
          color: "indigo" as const,
        },
        scope: "personal" as const,
        ownerMemberId: "jerry",
        teamSlug: null,
        maintainerMemberIds: [],
        primaryAgentId: `ag_${id}`,
        memoryPolicy: {
          mode: "local" as const,
          externalMcpIds: [],
          autoExtractMemory: false,
          coreMemoryMaxBytes: 8192,
        },
        mcpBindings: [],
        enabledHostSkillIds: [],
        enabledBuiltinToolGroups: [],
        webhooks: [],
        schedules: [],
        eventSubscriptions: [],
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 120,
          writePolicy: "safe-auto" as const,
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce" as const,
        },
        planGateEnabled: true,
        hidden: false,
        quickActions: [],
        createdAt: "2026-12-15T01:00:00.000Z",
        updatedAt: "2026-12-15T01:00:00.000Z",
      },
      hostId: "m4",
      avatarDataUri: null,
      status,
      unreadCount: extra?.unreadCount ?? 0,
      activeThreadCount: extra?.threads?.length ?? 0,
      pendingEvolutionCount: extra?.pendingEvolutionCount ?? 0,
      driftAlertTaskCount: extra?.driftAlertTaskCount ?? 0,
      needsInputCount: extra?.needsInputCount ?? 0,
      unreadThreadCount: extra?.unreadThreadCount ?? 0,
      threads: extra?.threads ?? [],
      canEdit: true,
    });

    const botIdle = makeSummary("idle", "idle");
    const botUnreadEvo = makeSummary("evo", "unread", {
      unreadCount: 2,
      pendingEvolutionCount: 1,
      unreadThreadCount: 1,
      threads: [
        {
          threadId: "thr_u",
          botId: "evo",
          agentId: "ag_u",
          title: "Unread Topic",
          isPrimary: true,
          createdByMemberId: "jerry",
          createdAt: "2026-12-15T01:00:00.000Z",
          lastActivityAt: "2026-12-15T02:00:00.000Z",
          liveStatus: "unread",
          unread: true,
        },
      ],
    });
    const botPerm = makeSummary("perm", "waiting_permission", {
      unreadCount: 1,
      threads: [
        {
          threadId: "thr_p",
          botId: "perm",
          agentId: "ag_p",
          title: "Approve Deploy",
          isPrimary: false,
          createdByMemberId: "jerry",
          createdAt: "2026-12-15T01:00:00.000Z",
          lastActivityAt: "2026-12-15T03:00:00.000Z",
          liveStatus: "waiting_permission",
          unread: true,
        },
      ],
    });

    const alertSummary = computeBotDockAlertSummary([botIdle, botUnreadEvo, botPerm]);
    expect(alertSummary).toEqual({
      interventionCount: 1,
      unreadMessageCount: 1,
      evolutionCount: 1,
      driftAlertTaskCount: 0,
      runningCount: 0,
      totalAttentionCount: 3,
    });

    const botWithDrift = makeSummary("drift-bot", "idle", {
      unreadCount: 0,
      driftAlertTaskCount: 2,
      threads: [],
    });
    const driftSummary = computeBotDockAlertSummary([botIdle, botWithDrift]);
    expect(driftSummary.driftAlertTaskCount).toBe(2);
    expect(driftSummary.totalAttentionCount).toBe(2);
    expect(sortBotsByUrgency([botIdle, botWithDrift], [], []).map((s) => s.bot.id)).toEqual([
      "drift-bot",
      "idle",
    ]);
    expect(
      sortBotsByUrgency([botIdle, botUnreadEvo, botPerm], ["m4:idle"], []).map((s) => s.bot.id),
    ).toEqual(["perm", "evo", "idle"]);

    const quick = pickQuickJumpThreads(
      [
        {
          threadId: "t_old",
          botId: "b1",
          agentId: "a1",
          title: "Old",
          isPrimary: false,
          createdByMemberId: "jerry",
          createdAt: "2026-12-15T01:00:00.000Z",
          lastActivityAt: "2026-12-15T01:00:00.000Z",
          liveStatus: "idle",
        },
        {
          threadId: "t_primary",
          botId: "b1",
          agentId: "a2",
          title: "Main",
          isPrimary: true,
          createdByMemberId: "jerry",
          createdAt: "2026-12-15T01:00:00.000Z",
          lastActivityAt: "2026-12-15T02:00:00.000Z",
          liveStatus: "idle",
        },
        {
          threadId: "t_perm",
          botId: "b1",
          agentId: "a3",
          title: "Urgent",
          isPrimary: false,
          createdByMemberId: "jerry",
          createdAt: "2026-12-15T01:00:00.000Z",
          lastActivityAt: "2026-12-15T01:30:00.000Z",
          liveStatus: "waiting_permission",
        },
      ],
      2,
    );
    expect(quick.map((t) => t.threadId)).toEqual(["t_perm", "t_primary"]);
  });

  it("aggregates cross-bot inbox items with visibility checks, stripped proposal markdown, and schedule thread linking", async () => {
    let seq = 0;
    const liveEntries: Array<Record<string, unknown>> = [];
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          seq += 1;
          return { id: `ag_inbox_${seq}` };
        },
        list: async () => ({ entries: liveEntries }),
        ref: () => ({
          send: async () => {},
          refresh: async () => ({ agent: { archivedAt: null } }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const teamCreated = await runtime.createBot(
      {
        name: "Core Conductor",
        templateId: "conductor",
        scope: "team",
        teamSlug: "core",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "daily-patrol",
            name: "Daily Patrol",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Patrol",
            threadMode: "dedicated",
            enabled: true,
          },
        ],
      },
      mockPaseo,
    );
    const hiddenCreated = await runtime.createBot(
      {
        name: "Private Bob Bot",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "bob",
      },
      mockPaseo,
    );

    const teamBot = teamCreated.summary.bot;
    const teamPrimaryThread = teamCreated.summary.threads[0]!;
    const schedThread = await runtime.ensureDedicatedScheduleThread(
      teamBot,
      teamBot.schedules[0]!,
      mockPaseo,
    );

    liveEntries.push({
      id: teamPrimaryThread.agentId,
      status: "idle",
      pendingPermissions: [{ id: "perm_x" }],
    });

    const now = new Date().toISOString();
    memoryStore.createEvolutionProposal({
      proposalId: "prop_team_1",
      botId: teamBot.id,
      target: "soul",
      skillId: null,
      title: "Tighten PR checklist",
      rationale: "Avoid missed checks",
      proposedMarkdown: "# Huge Markdown Body That Must Be Stripped",
      createdAt: now,
    });
    memoryStore.createEvolutionProposal({
      proposalId: "prop_bob_secret",
      botId: hiddenCreated.summary.bot.id,
      target: "soul",
      skillId: null,
      title: "Secret Bob Proposal",
      rationale: "Private",
      proposedMarkdown: "# Private",
      createdAt: now,
    });

    memoryStore.createDelegation({
      delegationId: "del_inbox_1",
      callerAgentId: "ag_caller_1",
      callerWorkspaceId: "ws_1",
      callerTitle: "Fix Sidebar",
      botId: teamBot.id,
      botName: teamBot.name,
      botThreadId: teamPrimaryThread.threadId,
      botAgentId: teamPrimaryThread.agentId,
      actorMemberId: "jerry",
      taskSummary: "Verify dock ordering",
      intent: "review_plan",
      mode: "auto",
      status: "completed",
      verdict: "approve",
      resultSummary: "All checks verified.",
      callbackDelivered: true,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    });
    // Trigger run with source='delegation' should NOT duplicate in trigger runs list
    memoryStore.recordTriggerRun({
      runId: "run_del_dup",
      botId: teamBot.id,
      source: "delegation",
      triggerId: "ag_caller_1",
      status: "queued",
      summary: "Delegated run duplicate",
      createdAt: now,
    });
    memoryStore.recordTriggerRun({
      runId: "run_sched_1",
      botId: teamBot.id,
      source: "schedule",
      triggerId: "daily-patrol",
      status: "queued",
      summary: "Scheduled patrol queued",
      createdAt: now,
    });
    // Old run beyond 24h must be filtered out when sinceHours=24
    const oldIso = new Date(Date.now() - 48 * 3_600_000).toISOString();
    memoryStore.recordTriggerRun({
      runId: "run_sched_old",
      botId: teamBot.id,
      source: "schedule",
      triggerId: "daily-patrol",
      status: "queued",
      summary: "Old patrol",
      createdAt: oldIso,
    });

    const inbox = await runtime.getBotInbox({ actorMemberId: "alice", sinceHours: 24 }, mockPaseo);
    expect(inbox.hostId).toBe("m4");
    expect(inbox.needsInput).toEqual([
      expect.objectContaining({
        botId: teamBot.id,
        threadId: teamPrimaryThread.threadId,
        status: "waiting_permission",
        pendingPermissions: 1,
      }),
    ]);
    expect(inbox.pendingEvolution).toHaveLength(1);
    expect(inbox.pendingEvolution[0]).toEqual({
      proposalId: "prop_team_1",
      botId: teamBot.id,
      botName: teamBot.name,
      target: "soul",
      skillId: null,
      title: "Tighten PR checklist",
      createdAt: now,
    });
    expect("proposedMarkdown" in inbox.pendingEvolution[0]!).toBe(false);

    expect(inbox.activities.map((a) => a.id).sort()).toEqual(["del_inbox_1", "run_sched_1"]);
    const schedAct = inbox.activities.find((a) => a.id === "run_sched_1")!;
    expect(schedAct.kind).toBe("schedule");
    expect(schedAct.threadId).toBe(schedThread.threadId);
  });

  it("tightens unread rules to human/intervention threads, sweeps 7d settled delegations as auto_stale with revival, and enforces batch archive + inbox caps", async () => {
    expect(
      formatDelegationThreadTitle(
        "Build Agent",
        "  # Fix   all failing typecheck errors across monorepo packages cleanly now  ",
      ),
    ).toBe("Fix all failing typecheck err…");
    expect(formatDelegationThreadTitle("Build Agent", null)).toBe("Delegate · Build Agent");

    let seq = 0;
    const liveEntries: Array<{
      id: string;
      status: string;
      pendingPermissions?: unknown[];
    }> = [];
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          seq += 1;
          return { id: `ag_m2_${seq}` };
        },
        list: async () => ({ entries: liveEntries }),
        ref: () => ({
          send: async () => {},
          setTitle: async () => {},
          refresh: async () => ({ agent: { archivedAt: null } }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const created = await runtime.createBot(
      {
        name: "M2 Patrol",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "nightly",
            name: "Nightly Patrol",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Run checks",
            threadMode: "dedicated",
            enabled: true,
          },
        ],
      },
      mockPaseo,
    );
    const bot = created.summary.bot;
    const primaryThread = created.summary.threads[0]!;
    const humanThread2 = (
      await runtime.createThread(
        { botId: bot.id, actorMemberId: "jerry", title: "Human Follow-up" },
        mockPaseo,
      )
    ).thread;
    const delThread = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_caller_stale",
      callerTitle: "Lead Agent",
      taskSummary: "Inspect SQLite index bloat",
      actorMemberId: "jerry",
      threadMode: "reuse_caller",
      paseo: mockPaseo,
    });
    expect(delThread.kind).toBe("delegation");
    expect(delThread.sourceAgentRef).toBe("m4:ag_caller_stale");
    expect(delThread.title).toBe("Inspect SQLite index bloat");

    const schedThread = await runtime.ensureDedicatedScheduleThread(
      bot,
      bot.schedules[0]!,
      mockPaseo,
    );
    expect(schedThread.kind).toBe("schedule");

    // Quiet completion on delegation & schedule stays idle/unread=false; human completion sets unread=true
    const completedAt = "2026-12-16T10:00:00.000Z";
    memoryStore.recordThreadTurnCompletion(delThread.threadId, {
      stopKind: "completed",
      asksUser: false,
      completedAt,
    });
    memoryStore.recordThreadTurnCompletion(schedThread.threadId, {
      stopKind: "completed",
      asksUser: false,
      completedAt,
    });
    memoryStore.recordThreadTurnCompletion(humanThread2.threadId, {
      stopKind: "completed",
      asksUser: false,
      completedAt,
    });

    const quietCheck = await runtime.getBot(bot.id, "jerry", mockPaseo);
    const qPrimary = quietCheck.summary!.threads.find(
      (t) => t.threadId === primaryThread.threadId,
    )!;
    const qHuman2 = quietCheck.summary!.threads.find((t) => t.threadId === humanThread2.threadId)!;
    const qDel = quietCheck.summary!.threads.find((t) => t.threadId === delThread.threadId)!;
    const qSched = quietCheck.summary!.threads.find((t) => t.threadId === schedThread.threadId)!;
    expect(qPrimary.liveStatus).toBe("idle");
    expect(qHuman2.liveStatus).toBe("unread");
    expect(qHuman2.unread).toBe(true);
    expect(qDel.liveStatus).toBe("idle");
    expect(qDel.unread).toBe(false);
    expect(qSched.liveStatus).toBe("idle");
    expect(qSched.unread).toBe(false);
    expect(quietCheck.summary!.unreadThreadCount).toBe(1);

    // Delegation asking caller splits into delegation_waiting without polluting user needsInput/unread
    memoryStore.recordThreadTurnCompletion(delThread.threadId, {
      stopKind: "asks_user",
      asksUser: true,
      completedAt: "2026-12-16T10:05:00.000Z",
    });
    const asksCheck = await runtime.getBot(bot.id, "jerry", mockPaseo);
    const qDelAsks = asksCheck.summary!.threads.find((t) => t.threadId === delThread.threadId)!;
    expect(qDelAsks.liveStatus).toBe("delegation_waiting");
    expect(qDelAsks.unread).toBe(false);
    expect(asksCheck.summary!.needsInputCount).toBe(0);
    expect(asksCheck.summary!.delegationWaitingCount).toBe(1);

    // Group/sort helper check
    const grouped = groupAndSortBotThreads(asksCheck.summary!.threads);
    expect(grouped.human).toHaveLength(2);
    expect(grouped.delegation).toHaveLength(1);
    expect(grouped.schedule).toHaveLength(1);
    expect(grouped.delegationHasActiveOrAlert).toBe(true);
    expect(grouped.scheduleHasAlertOrUnread).toBe(false);

    // 24h default stale sweep archives settled idle delegation, skips live permission & recent settled
    const nowMs = Date.parse("2026-12-16T12:00:00.000Z");
    const eightDaysAgo = new Date(nowMs - 8 * 24 * 60 * 60 * 1000).toISOString();
    const oneDayAgo = new Date(nowMs - 1 * 24 * 60 * 60 * 1000).toISOString();
    const twelveHoursAgo = new Date(nowMs - 12 * 60 * 60 * 1000).toISOString();

    memoryStore.touchThreadActivity(delThread.threadId, eightDaysAgo);
    memoryStore.setThreadDelegationSettled(delThread.threadId, eightDaysAgo);

    const delPerm = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_caller_perm",
      callerTitle: "Blocked Agent",
      taskSummary: "Needs permission",
      actorMemberId: "jerry",
      threadMode: "reuse_caller",
      paseo: mockPaseo,
    });
    memoryStore.touchThreadActivity(delPerm.threadId, eightDaysAgo);
    memoryStore.setThreadDelegationSettled(delPerm.threadId, eightDaysAgo);
    liveEntries.push({
      id: delPerm.agentId,
      status: "waiting_permission",
      pendingPermissions: [{ id: "perm_keep_alive" }],
    });

    const delRecent = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_caller_recent",
      callerTitle: "Recent Agent",
      taskSummary: "Settled 12h ago",
      actorMemberId: "jerry",
      threadMode: "reuse_caller",
      paseo: mockPaseo,
    });
    memoryStore.touchThreadActivity(delRecent.threadId, twelveHoursAgo);
    memoryStore.setThreadDelegationSettled(delRecent.threadId, twelveHoursAgo);

    const sweepRes = await runtime.sweepStaleDelegationThreads(mockPaseo, nowMs);
    expect(sweepRes.archivedThreadIds).toEqual([delThread.threadId]);
    expect(memoryStore.getThread(delThread.threadId)?.archivedReason).toBe("auto_stale");
    expect(memoryStore.getThread(delPerm.threadId)?.archivedAt).toBeNull();
    expect(memoryStore.getThread(delRecent.threadId)?.archivedAt).toBeNull();
    expect(memoryStore.getThread(humanThread2.threadId)?.archivedAt).toBeNull();
    expect(memoryStore.getThread(primaryThread.threadId)?.archivedAt).toBeNull();

    // Re-delegating to same caller revives auto_stale thread & clears delegationSettledAt
    const revivedDel = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_caller_stale",
      callerTitle: "Lead Agent",
      taskSummary: "Verify revived channel",
      actorMemberId: "jerry",
      threadMode: "reuse_caller",
      paseo: mockPaseo,
    });
    expect(revivedDel.threadId).toBe(delThread.threadId);
    expect(revivedDel.archivedAt).toBeNull();
    expect(revivedDel.archivedReason).toBeNull();
    expect(revivedDel.delegationSettledAt).toBeNull();
    expect(revivedDel.title).toBe("Verify revived channel");

    // Batch archive settled skips live-permission thread & human/primary threads
    memoryStore.setThreadDelegationSettled(revivedDel.threadId, oneDayAgo);
    const settledBatch = await runtime.batchArchiveThreads(
      {
        botId: bot.id,
        actorMemberId: "jerry",
        mode: { kind: "settled" },
        reason: "user",
      },
      mockPaseo,
    );
    expect(new Set(settledBatch.archivedThreadIds)).toEqual(
      new Set([revivedDel.threadId, delRecent.threadId]),
    );
    expect(memoryStore.getThread(delPerm.threadId)?.archivedAt).toBeNull();
    expect(memoryStore.getThread(humanThread2.threadId)?.archivedAt).toBeNull();

    // User-archived deterministic thread is NOT revived on re-delegation (spawns fresh thread ID)
    const freshAfterUserArchive = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_caller_stale",
      callerTitle: "Lead Agent",
      taskSummary: "New session after user archive",
      actorMemberId: "jerry",
      threadMode: "reuse_caller",
      paseo: mockPaseo,
    });
    expect(freshAfterUserArchive.threadId).not.toBe(revivedDel.threadId);
    expect(resolveBotThreadKind(freshAfterUserArchive)).toBe("delegation");

    // Manual updateThread pin + auto_stale restore + ids batch archive partial failure
    const pinnedRes = await runtime.updateThread(
      {
        botId: bot.id,
        threadId: humanThread2.threadId,
        actorMemberId: "jerry",
        pinned: true,
      },
      mockPaseo,
    );
    expect(pinnedRes.thread.pinnedAt).toBeTruthy();

    const idsBatch = await runtime.batchArchiveThreads(
      {
        botId: bot.id,
        actorMemberId: "jerry",
        mode: { kind: "ids", threadIds: [primaryThread.threadId, humanThread2.threadId] },
        reason: "user",
      },
      mockPaseo,
    );
    expect(idsBatch.ok).toBe(false);
    expect(idsBatch.archivedThreadIds).toEqual([humanThread2.threadId]);
    expect(idsBatch.failed).toEqual([
      expect.objectContaining({ threadId: primaryThread.threadId }),
    ]);

    memoryStore.setThreadArchived(freshAfterUserArchive.threadId, true, "auto_stale");
    const restoredStale = await runtime.updateThread(
      {
        botId: bot.id,
        threadId: freshAfterUserArchive.threadId,
        actorMemberId: "jerry",
        archived: false,
      },
      mockPaseo,
    );
    expect(restoredStale.thread.archivedAt).toBeNull();

    // getBotInbox enforces 200-cap and returns threadId: null for archived dedicated schedule thread
    await runtime.updateThread(
      {
        botId: bot.id,
        threadId: schedThread.threadId,
        actorMemberId: "jerry",
        archived: true,
      },
      mockPaseo,
    );
    const baseIso = new Date().toISOString();
    memoryStore.recordTriggerRun({
      runId: "run_archived_sched",
      botId: bot.id,
      source: "schedule",
      triggerId: "nightly",
      status: "queued",
      summary: "Ran with archived dedicated thread",
      createdAt: baseIso,
    });
    for (let i = 0; i < 205; i += 1) {
      memoryStore.createEvolutionProposal({
        proposalId: `evo_cap_${i}`,
        botId: bot.id,
        target: "soul",
        skillId: null,
        title: `Proposal ${i}`,
        rationale: "Cap check",
        proposedMarkdown: "# Body",
        createdAt: baseIso,
      });
      const thrRes = await runtime.createThread(
        { botId: bot.id, actorMemberId: "jerry", title: `Cap Thr ${i}` },
        mockPaseo,
      );
      liveEntries.push({
        id: thrRes.thread.agentId,
        status: "idle",
        pendingPermissions: [{ id: `perm_cap_${i}` }],
      });
    }
    const cappedInbox = await runtime.getBotInbox(
      { actorMemberId: "jerry", sinceHours: 24 },
      mockPaseo,
    );
    expect(cappedInbox.pendingEvolution).toHaveLength(200);
    expect(cappedInbox.needsInput).toHaveLength(200);
    const archivedSchedAct = cappedInbox.activities.find((a) => a.id === "run_archived_sched");
    expect(archivedSchedAct?.threadId).toBeNull();
    expect(isBotThreadEligibleForSettledArchive(primaryThread)).toBe(false);
  });

  it("auto-names blank human threads deterministically (<= 24 chars), adopts non-placeholder host titles, and locks manual titles", async () => {
    expect(BOT_THREAD_AUTO_TITLE_MAX_CHARS).toBe(24);
    expect(formatAutoThreadTitleFromMessage("   \n\t  ")).toBeNull();
    expect(
      formatAutoThreadTitleFromMessage("[from @alice]   #  Debug   SQLite\nlock contention"),
    ).toBe("Debug SQLite lock conte…");
    expect(
      formatAutoThreadTitleFromMessage(
        "[Scheduled: Daily] >> 排查登录接口超时和连接池泄漏问题请给出根因",
      ),
    ).toBe("排查登录接口超时和连接池泄漏问题请给出根因");
    expect(
      Array.from(formatAutoThreadTitleFromMessage("🚀".repeat(30)) ?? "").length,
    ).toBeLessThanOrEqual(24);

    expect(isBotThreadPlaceholderTitle("", "Ops Bot")).toBe(true);
    expect(isBotThreadPlaceholderTitle("New thread", "Ops Bot")).toBe(true);
    expect(isBotThreadPlaceholderTitle("Ops Bot · #2", "Ops Bot")).toBe(true);
    expect(isBotThreadPlaceholderTitle("Ops Bot · #2 #2", "Ops Bot")).toBe(true);
    expect(isBotThreadPlaceholderTitle("Ops Bot · Team", "Ops Bot")).toBe(true);
    expect(isBotThreadPlaceholderTitle("排查登录超时问题", "Ops Bot")).toBe(false);

    let seq = 0;
    const setTitleCalls: Array<{ agentId: string; title: string }> = [];
    const liveEntries: Array<{ id: string; title?: string; status: string }> = [];
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          seq += 1;
          return { id: `ag_m3_${seq}` };
        },
        list: async () => ({ entries: liveEntries }),
        ref: (agentId: string) => ({
          send: async () => {},
          setTitle: async (title: string) => {
            setTitleCalls.push({ agentId, title });
          },
          refresh: async () => ({ agent: { archivedAt: null } }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const created = await runtime.createBot(
      {
        name: "Ops Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      mockPaseo,
    );
    const bot = created.summary.bot;
    const primary = created.summary.threads[0]!;
    expect(primary.titleSource).toBe("user");

    const blankThread = (
      await runtime.createThread({ botId: bot.id, actorMemberId: "jerry" }, mockPaseo)
    ).thread;
    expect(blankThread.titleSource).toBe("default");
    expect(blankThread.title).toMatch(/^Ops Bot · #\d+$/);

    const explicitThread = (
      await runtime.createThread(
        { botId: bot.id, actorMemberId: "jerry", title: "Pinned Release Check" },
        mockPaseo,
      )
    ).thread;
    expect(explicitThread.titleSource).toBe("user");
    expect(explicitThread.title).toBe("Pinned Release Check");

    // 1. First message on blank non-primary human thread auto-names <= 24 chars & calls setTitle
    await runtime.sendMessage(
      {
        botId: bot.id,
        threadId: blankThread.threadId,
        actorMemberId: "alice",
        text: "请帮我检查 CI 里偶发超时的单元测试用例并给修复建议",
      },
      mockPaseo,
    );
    const afterFirstSend = memoryStore.getThread(blankThread.threadId)!;
    expect(afterFirstSend.titleSource).toBe("auto");
    expect(afterFirstSend.title).toBe("请帮我检查 CI 里偶发超时的单元测试用例并给…");
    expect(Array.from(afterFirstSend.title).length).toBeLessThanOrEqual(24);
    expect(setTitleCalls).toContainEqual({
      agentId: blankThread.agentId,
      title: afterFirstSend.title,
    });

    // Second message does NOT overwrite auto title
    await runtime.sendMessage(
      {
        botId: bot.id,
        threadId: blankThread.threadId,
        actorMemberId: "alice",
        text: "另外看看磁盘占用问题",
      },
      mockPaseo,
    );
    expect(memoryStore.getThread(blankThread.threadId)?.title).toBe(afterFirstSend.title);

    // Primary and explicit-title threads stay untouched
    await runtime.sendMessage(
      {
        botId: bot.id,
        threadId: primary.threadId,
        actorMemberId: "alice",
        text: "Primary message should not rename main topic",
      },
      mockPaseo,
    );
    expect(memoryStore.getThread(primary.threadId)?.title).toBe(primary.title);

    await runtime.sendMessage(
      {
        botId: bot.id,
        threadId: explicitThread.threadId,
        actorMemberId: "alice",
        text: "Explicit title should not change",
      },
      mockPaseo,
    );
    expect(memoryStore.getThread(explicitThread.threadId)?.title).toBe("Pinned Release Check");

    // 2. Host title adoption: ignores placeholder titles, adopts meaningful non-placeholder host title
    liveEntries.push({
      id: blankThread.agentId,
      title: `${bot.name} · #2`,
      status: "idle",
    });
    const ignoredPlaceholder = await runtime.listBots("jerry", mockPaseo);
    const blankAfterPlaceholder = ignoredPlaceholder.bots[0]!.threads.find(
      (t) => t.threadId === blankThread.threadId,
    )!;
    expect(blankAfterPlaceholder.title).toBe(afterFirstSend.title);

    liveEntries[0] = {
      id: blankThread.agentId,
      title: "CI 单元测试超时排查",
      status: "idle",
    };
    const adoptedRes = await runtime.listBots("jerry", mockPaseo);
    const blankAfterAdoption = adoptedRes.bots[0]!.threads.find(
      (t) => t.threadId === blankThread.threadId,
    )!;
    expect(blankAfterAdoption.title).toBe("CI 单元测试超时排查");
    expect(blankAfterAdoption.titleSource).toBe("auto");

    // 3. Manual rename locks titleSource to 'user', blocking host adoption & auto-naming
    await runtime.updateThread(
      {
        botId: bot.id,
        threadId: blankThread.threadId,
        actorMemberId: "jerry",
        title: "Manual Locked Title",
      },
      mockPaseo,
    );
    expect(memoryStore.getThread(blankThread.threadId)?.titleSource).toBe("user");
    liveEntries[0] = {
      id: blankThread.agentId,
      title: "Host Attempt Overwrite",
      status: "idle",
    };
    const afterLockRes = await runtime.listBots("jerry", mockPaseo);
    const lockedThread = afterLockRes.bots[0]!.threads.find(
      (t) => t.threadId === blankThread.threadId,
    )!;
    expect(lockedThread.title).toBe("Manual Locked Title");

    // 4. Personal Bot native turn fallback (maybeAutoNameThreadFromMessage invoked directly)
    const personalBot = (
      await runtime.createBot(
        {
          name: "Personal Concise",
          templateId: "conductor",
          scope: "personal",
          actorMemberId: "jerry",
        },
        mockPaseo,
      )
    ).summary.bot;
    const personalBlank = (
      await runtime.createThread({ botId: personalBot.id, actorMemberId: "jerry" }, mockPaseo)
    ).thread;
    const personalNamed = await runtime.maybeAutoNameThreadFromMessage({
      bot: personalBot,
      thread: personalBlank,
      messageText: "整理本周发布回滚预案和值班表",
      paseo: mockPaseo,
    });
    expect(personalNamed?.title).toBe("整理本周发布回滚预案和值班表");
    expect(personalNamed?.titleSource).toBe("auto");
  });

  it("supports AGENTS fallback, shared profile inheritance, read-only knowledge policy/tools, private memory isolation, daily fold, skill bundles, and 4-target evolutions", async () => {
    let seq = 0;
    const reloadCalls: string[] = [];
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          seq += 1;
          return { id: `ag_p1_${seq}` };
        },
        list: async () => ({ entries: [] }),
        ref: (agentId: string) => ({
          send: async () => {},
          setTitle: async () => {},
          refresh: async () => ({ agent: { id: agentId, status: "idle", archivedAt: null } }),
          reload: async () => {
            reloadCalls.push(agentId);
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    const toolCtx = {
      agent: {} as never,
      paseo: mockPaseo,
      signal: new AbortController().signal,
    };

    // 1. Profiles: member isolation & personal/team inheritance + roster summary
    runtime.saveProfile({
      scope: "member",
      targetId: "jerry",
      actorMemberId: "jerry",
      markdown: "Jerry likes short diffs and strict vitest.",
    });
    expect(
      runtime.getProfile({ scope: "member", targetId: "jerry", actorMemberId: "jerry" }).markdown,
    ).toContain("Jerry likes short diffs");
    expect(() =>
      runtime.getProfile({ scope: "member", targetId: "jerry", actorMemberId: "alice" }),
    ).toThrow(/Permission denied/);
    expect(() =>
      runtime.saveProfile({
        scope: "member",
        targetId: "jerry",
        actorMemberId: "alice",
        markdown: "hijack",
      }),
    ).toThrow(/Permission denied/);

    runtime.saveProfile({
      scope: "team",
      targetId: "core",
      actorMemberId: "jerry",
      markdown: "Core team uses release-checklists.",
    });
    expect(() =>
      runtime.getProfile({ scope: "team", targetId: "core", actorMemberId: "bob" }),
    ).toThrow(/Permission denied/);

    const personal = (
      await runtime.createBot(
        {
          id: "personal-p1",
          name: "Personal P1",
          templateId: "conductor",
          scope: "personal",
          actorMemberId: "jerry",
        },
        mockPaseo,
      )
    ).summary.bot;

    const teamBot = (
      await runtime.createBot(
        {
          id: "core-team-p1",
          name: "Core Team P1",
          templateId: "ops",
          scope: "team",
          teamSlug: "core",
          maintainerMemberIds: ["alice"],
          actorMemberId: "jerry",
          memoryPolicy: {
            mode: "local",
            externalMcpIds: [],
            autoExtractMemory: false,
            dailyAutoFold: true,
            recentDailyDays: 2,
            coreMemoryMaxBytes: 1024,
          },
        },
        mockPaseo,
      )
    ).summary.bot;

    // 2. AGENTS.md seeded for new bot, legacy bot missing AGENTS.md falls back to default, saveBrain overrides
    const seededPersonalBrain = runtime.readBrain({
      botId: personal.id,
      actorMemberId: "jerry",
    });
    expect(seededPersonalBrain.agentsIsDefault).toBe(false);

    // Simulate legacy bot workspace with no AGENTS.md on disk
    fs.unlinkSync(path.join(botStore.botsRootDir, personal.id, "AGENTS.md"));
    const legacyPersonalBrain = runtime.readBrain({
      botId: personal.id,
      actorMemberId: "jerry",
    });
    expect(legacyPersonalBrain.agentsIsDefault).toBe(true);
    expect(legacyPersonalBrain.inheritedProfileScope).toBe("member");
    expect(legacyPersonalBrain.inheritedProfileId).toBe("jerry");
    expect(legacyPersonalBrain.inheritedProfileMarkdown).toContain("Jerry likes short diffs");

    const openPersonalDefault = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: personal.primaryAgentId!,
          workspaceId: null,
          provider: "antigravity/gemini-4-hydrogen",
          cwd: "/tmp/p1-personal",
          reason: "resume",
          purpose: "interactive",
          title: "Personal P1",
          background: false,
          labels: {},
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: personal.id },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: mockPaseo, signal: new AbortController().signal },
    );
    expect(openPersonalDefault?.appendSystemPrompt?.[0]).toContain("[Bot Operating Manual]");
    expect(openPersonalDefault?.appendSystemPrompt?.[0]).toContain("Jerry likes short diffs");

    runtime.saveBrain({
      botId: personal.id,
      actorMemberId: "jerry",
      agentsMarkdown: "# Custom AGENTS\nAlways run npm run check:fast first.",
      userMarkdown: "Prefer zh-CN status updates.",
    });
    const updatedPersonalBrain = runtime.readBrain({
      botId: personal.id,
      actorMemberId: "jerry",
    });
    expect(updatedPersonalBrain.agentsIsDefault).toBe(false);
    expect(updatedPersonalBrain.agentsMarkdown).toContain("Custom AGENTS");

    const openPersonalOverride = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: personal.primaryAgentId!,
          workspaceId: null,
          provider: "antigravity/gemini-4-hydrogen",
          cwd: "/tmp/p1-personal",
          reason: "resume",
          purpose: "interactive",
          title: "Personal P1",
          background: false,
          labels: {},
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: personal.id },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: mockPaseo, signal: new AbortController().signal },
    );
    expect(openPersonalOverride?.appendSystemPrompt?.[0]).toContain("Custom AGENTS");
    expect(openPersonalOverride?.appendSystemPrompt?.[0]).toContain("Prefer zh-CN status updates.");

    // Team bot inherits team profile + scoped roster summary, NEVER owner personal profile
    const teamBrain = runtime.readBrain({
      botId: teamBot.id,
      actorMemberId: "jerry",
    });
    expect(teamBrain.inheritedProfileScope).toBe("team");
    expect(teamBrain.inheritedProfileId).toBe("core");
    expect(teamBrain.inheritedProfileMarkdown).toContain("Core team uses release-checklists.");
    expect(teamBrain.inheritedProfileMarkdown).not.toContain("Jerry likes short diffs");

    // 3. Read-only knowledge/ CRUD, roster guard, knowledgePolicy modes & read tools
    runtime.saveKnowledge({
      scope: "shared",
      relPath: "knowledge/host-sop.md",
      actorMemberId: "jerry",
      content: [
        "---",
        "title: Host SOP",
        "when_to_use: When checking host daemons",
        "---",
        "",
        "Restart daemon with systemctl.",
      ].join("\n"),
    });
    runtime.saveKnowledge({
      scope: "bot",
      botId: teamBot.id,
      relPath: "knowledge/team-runbook.md",
      actorMemberId: "jerry",
      content: [
        "---",
        "title: Team Runbook",
        "when_to_use: During release triage",
        "---",
        "",
        "Check build matrix before tagging.",
      ].join("\n"),
    });
    expect(() =>
      runtime.saveKnowledge({
        scope: "shared",
        relPath: "knowledge/bad.md",
        actorMemberId: "stranger",
        content: "nope",
      }),
    ).toThrow(/Permission denied: unknown roster member/);

    const readSharedDoc = runtime.readKnowledge({
      scope: "shared",
      relPath: "knowledge/host-sop.md",
      actorMemberId: "alice",
    });
    expect(readSharedDoc.found).toBe(true);
    expect(readSharedDoc.title).toBe("Host SOP");
    expect(readSharedDoc.whenToUse).toBe("When checking host daemons");

    // Primary thread open checks knowledge index + team profile + private isolation notice
    const primaryOpen = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: teamBot.primaryAgentId!,
          workspaceId: null,
          provider: "antigravity/gemini-4-hydrogen",
          cwd: "/tmp/p1-team",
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
      { paseo: mockPaseo, signal: new AbortController().signal },
    );
    const primaryPrompt = primaryOpen?.appendSystemPrompt?.[0] ?? "";
    expect(primaryPrompt).toContain("Core team uses release-checklists.");
    expect(primaryPrompt).toContain("@jerry (Jerry)");
    expect(primaryPrompt).toContain("@alice (Alice)");
    expect(primaryPrompt).not.toContain("@bob");
    expect(primaryPrompt).not.toContain("Jerry likes short diffs");
    expect(primaryPrompt).toContain("[Knowledge Index]");
    expect(primaryPrompt).toContain("When checking host daemons");
    expect(primaryPrompt).toContain("During release triage");
    expect(primaryPrompt).toContain("Privacy boundary: this is a shared team thread");

    const primaryTools = new Map(primaryOpen!.tools.map((tool) => [tool.name, tool]));
    const listLocalKnowledge = await primaryTools.get("bot_knowledge_list")!.execute({}, toolCtx);
    expect(listLocalKnowledge.text).toContain("knowledge/host-sop.md");
    expect(listLocalKnowledge.text).toContain("knowledge/team-runbook.md");

    const readTeamKnowledge = await primaryTools
      .get("bot_knowledge_read")!
      .execute({ scope: "bot", relPath: "knowledge/team-runbook.md" }, toolCtx);
    expect(readTeamKnowledge.text).toContain("Check build matrix before tagging.");

    // Policy: local with includeHostShared = false
    runtime.saveBrain({
      botId: teamBot.id,
      actorMemberId: "jerry",
      knowledgePolicy: {
        ...DEFAULT_BOT_KNOWLEDGE_POLICY,
        mode: "local",
        externalMcpIds: [],
        includeHostShared: false,
      },
    });
    const noSharedOpen = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: teamBot.primaryAgentId!,
          workspaceId: null,
          provider: "antigravity/gemini-4-hydrogen",
          cwd: "/tmp/p1-team",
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
      { paseo: mockPaseo, signal: new AbortController().signal },
    );
    expect(noSharedOpen?.appendSystemPrompt?.[0]).not.toContain("knowledge/host-sop.md");
    expect(noSharedOpen?.appendSystemPrompt?.[0]).toContain("knowledge/team-runbook.md");
    const noSharedTools = new Map(noSharedOpen!.tools.map((tool) => [tool.name, tool]));
    const sharedBlockedRes = await noSharedTools
      .get("bot_knowledge_read")!
      .execute({ scope: "shared", relPath: "knowledge/host-sop.md" }, toolCtx);
    expect(sharedBlockedRes.isError).toBe(true);

    // Policy: mode = "hub" disables local knowledge in prompt and both list/read tools
    runtime.saveBrain({
      botId: teamBot.id,
      actorMemberId: "jerry",
      knowledgePolicy: {
        ...DEFAULT_BOT_KNOWLEDGE_POLICY,
        mode: "hub",
        externalMcpIds: [],
        includeHostShared: true,
      },
    });
    const hubOpen = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: teamBot.primaryAgentId!,
          workspaceId: null,
          provider: "antigravity/gemini-4-hydrogen",
          cwd: "/tmp/p1-team",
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
      { paseo: mockPaseo, signal: new AbortController().signal },
    );
    expect(hubOpen?.appendSystemPrompt?.[0]).not.toContain("knowledge/team-runbook.md");
    const hubTools = new Map(hubOpen!.tools.map((tool) => [tool.name, tool]));
    const hubListRes = await hubTools.get("bot_knowledge_list")!.execute({}, toolCtx);
    expect((hubListRes.structuredContent as { docs: unknown[] }).docs).toEqual([]);
    const hubReadRes = await hubTools
      .get("bot_knowledge_read")!
      .execute({ scope: "bot", relPath: "knowledge/team-runbook.md" }, toolCtx);
    expect(hubReadRes.isError).toBe(true);

    // Restore local knowledge & test deleteKnowledge
    runtime.saveBrain({
      botId: teamBot.id,
      actorMemberId: "jerry",
      knowledgePolicy: {
        ...DEFAULT_BOT_KNOWLEDGE_POLICY,
        mode: "local",
        externalMcpIds: [],
        includeHostShared: true,
      },
    });
    const delKnowledgeRes = runtime.deleteKnowledge({
      scope: "shared",
      relPath: "knowledge/host-sop.md",
      actorMemberId: "jerry",
    });
    expect(delKnowledgeRes.deleted).toBe(true);
    expect(
      runtime.readKnowledge({
        scope: "shared",
        relPath: "knowledge/host-sop.md",
        actorMemberId: "jerry",
      }).found,
    ).toBe(false);

    // 4. Team Bot memory/private/<memberId>/ hard isolation
    runtime.saveBrain({
      botId: teamBot.id,
      actorMemberId: "jerry",
      archiveRelPath: "memory/private/jerry/secret.md",
      archiveContent: "Jerry secret token alias alpha-99.",
    });
    runtime.saveBrain({
      botId: teamBot.id,
      actorMemberId: "alice",
      archiveRelPath: "memory/private/alice/note.md",
      archiveContent: "Alice private alpha-99 plan.",
    });
    expect(() =>
      runtime.saveBrain({
        botId: teamBot.id,
        actorMemberId: "alice",
        archiveRelPath: "memory/private/jerry/secret.md",
        archiveContent: "overwrite",
      }),
    ).toThrow(/Permission denied/);
    expect(() =>
      runtime.deleteMemory({
        botId: teamBot.id,
        actorMemberId: "alice",
        relPath: "memory/private/jerry/secret.md",
      }),
    ).toThrow(/Permission denied/);

    // saveBrain rejects dual memory/MEMORY.md archive writes while deleteMemory can still clean up legacy copies
    for (const badRel of ["MEMORY.md", "memory/MEMORY.md", "memory/memory.md", "memory.md"]) {
      expect(() =>
        runtime.saveBrain({
          botId: teamBot.id,
          actorMemberId: "jerry",
          archiveRelPath: badRel,
          archiveContent: "dual copy",
        }),
      ).toThrow(/MEMORY\.md/);
    }
    runtime.saveBrain({
      botId: teamBot.id,
      actorMemberId: "jerry",
      coreMemoryMarkdown: "# Canonical Root Core\n",
    });
    const legacyArchivePath = path.join(botStore.resolveBotMemoryDir(teamBot.id), "MEMORY.md");
    fs.mkdirSync(path.dirname(legacyArchivePath), { recursive: true });
    fs.writeFileSync(legacyArchivePath, "# Legacy Duplicate\n", "utf8");
    const deleteLegacyRes = runtime.deleteMemory({
      botId: teamBot.id,
      actorMemberId: "jerry",
      relPath: "memory/MEMORY.md",
    });
    expect(deleteLegacyRes.deleted).toBe(true);
    expect(botStore.readArchiveMemory(teamBot.id, "memory/MEMORY.md")).toBeNull();
    expect(botStore.readCoreMemory(teamBot.id).content).toBe("# Canonical Root Core\n");

    // Shared primary thread blocks all private/ reads, writes, and search hits
    const primaryReadPriv = await primaryTools
      .get("bot_memory_read")!
      .execute({ relPath: "memory/private/jerry/secret.md" }, toolCtx);
    expect(primaryReadPriv.isError).toBe(true);
    const primaryWritePriv = await primaryTools.get("bot_memory_write")!.execute(
      {
        target: "archive",
        relPath: "memory/private/jerry/new.md",
        mode: "append",
        content: "leak",
      },
      toolCtx,
    );
    expect(primaryWritePriv.isError).toBe(true);
    const primarySearchPriv = await primaryTools
      .get("bot_memory_search")!
      .execute({ query: "alpha-99", limit: 10 }, toolCtx);
    expect((primarySearchPriv.structuredContent as { hits: unknown[] }).hits).toEqual([]);

    // Non-primary human thread by jerry allows jerry's private/ and blocks alice's private/
    const jerryThread = (
      await runtime.createThread(
        { botId: teamBot.id, actorMemberId: "jerry", title: "Jerry 1on1" },
        mockPaseo,
      )
    ).thread;
    const jerryOpen = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: jerryThread.agentId,
          workspaceId: null,
          provider: "antigravity/gemini-4-hydrogen",
          cwd: "/tmp/p1-team",
          reason: "resume",
          purpose: "interactive",
          title: "Jerry 1on1",
          background: false,
          labels: {},
          metadata: {
            [TEAM_COLLAB_BOT_ID_META_KEY]: teamBot.id,
            [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: jerryThread.threadId,
          },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: mockPaseo, signal: new AbortController().signal },
    );
    const jerryTools = new Map(jerryOpen!.tools.map((tool) => [tool.name, tool]));
    const readOwnPriv = await jerryTools
      .get("bot_memory_read")!
      .execute({ relPath: "memory/private/jerry/secret.md" }, toolCtx);
    expect(readOwnPriv.isError).toBeUndefined();
    expect(readOwnPriv.text).toContain("Jerry secret token alias alpha-99.");

    const readOtherPriv = await jerryTools
      .get("bot_memory_read")!
      .execute({ relPath: "memory/private/alice/note.md" }, toolCtx);
    expect(readOtherPriv.isError).toBe(true);

    const searchPriv = await jerryTools
      .get("bot_memory_search")!
      .execute({ query: "alpha-99", limit: 10 }, toolCtx);
    const hitPaths = (
      searchPriv.structuredContent as { hits: Array<{ relPath: string }> }
    ).hits.map((h) => h.relPath);
    expect(hitPaths).toContain("memory/private/jerry/secret.md");
    expect(hitPaths).not.toContain("memory/private/alice/note.md");

    // Promoting jerryThread to Primary on Team Bot triggers best-effort idle reload AND immediately
    // enforces shared private-memory isolation on already-injected bot_memory_* tools via live DB lookup
    const prevPrimaryTeamThread = memoryStore.listThreads(teamBot.id).find((t) => t.isPrimary)!;
    reloadCalls.length = 0;
    const promotedTeamRes = await runtime.updateThread(
      {
        botId: teamBot.id,
        threadId: jerryThread.threadId,
        actorMemberId: "jerry",
        setPrimary: true,
      },
      mockPaseo,
    );
    expect(promotedTeamRes.thread.isPrimary).toBe(true);
    expect(reloadCalls).toContain(jerryThread.agentId);
    expect(reloadCalls).toContain(prevPrimaryTeamThread.agentId);

    const readAfterPromote = await jerryTools
      .get("bot_memory_read")!
      .execute({ relPath: "memory/private/jerry/secret.md" }, toolCtx);
    expect(readAfterPromote.isError).toBe(true);
    const writeAfterPromote = await jerryTools.get("bot_memory_write")!.execute(
      {
        target: "archive",
        relPath: "memory/private/jerry/promoted-leak.md",
        mode: "append",
        content: "should not write",
      },
      toolCtx,
    );
    expect(writeAfterPromote.isError).toBe(true);
    const searchAfterPromote = await jerryTools
      .get("bot_memory_search")!
      .execute({ query: "alpha-99", limit: 10 }, toolCtx);
    expect((searchAfterPromote.structuredContent as { hits: unknown[] }).hits).toEqual([]);

    // Demote back to original primary -> jerry's thread immediately regains access to its own private memory
    await runtime.updateThread(
      {
        botId: teamBot.id,
        threadId: prevPrimaryTeamThread.threadId,
        actorMemberId: "jerry",
        setPrimary: true,
      },
      mockPaseo,
    );
    const readAfterDemote = await jerryTools
      .get("bot_memory_read")!
      .execute({ relPath: "memory/private/jerry/secret.md" }, toolCtx);
    expect(readAfterDemote.isError).toBeUndefined();
    expect(readAfterDemote.text).toContain("Jerry secret token alias alpha-99.");

    // 5. Daily memory folding (deduplicate + archive + maxBytes overflow error)
    runtime.saveBrain({
      botId: teamBot.id,
      actorMemberId: "jerry",
      coreMemoryMarkdown: "- Always verify build",
      archiveRelPath: "memory/daily/2026-12-16.md",
      archiveContent: [
        "# 2026-12-16",
        "- Always verify build",
        "- Pin node >= 22.13 in CI",
        "- Pin node >= 22.13 in CI",
      ].join("\n"),
    });
    const foldRes = runtime.foldDailyMemories({
      botId: teamBot.id,
      actorMemberId: "jerry",
      days: 7,
      archiveFoldedDaily: true,
    });
    expect(foldRes.foldedFiles).toEqual(["memory/daily/2026-12-16.md"]);
    expect(foldRes.appendedLines).toBe(1);
    expect(foldRes.coreMemoryMarkdown).toContain("[2026-12-16] Pin node >= 22.13 in CI");
    expect(botStore.readArchiveMemory(teamBot.id, "memory/daily/2026-12-16.md")).toBeNull();
    expect(
      botStore.readArchiveMemory(teamBot.id, "memory/topics/folded-2026-12.md")?.content,
    ).toContain("Pin node >= 22.13 in CI");

    // Overflow coreMemoryMaxBytes (1024) raises explicit error
    runtime.saveBrain({
      botId: teamBot.id,
      actorMemberId: "jerry",
      archiveRelPath: "memory/daily/2026-12-17.md",
      archiveContent: `- ${"Z".repeat(1200)}`,
    });
    expect(() =>
      runtime.foldDailyMemories({
        botId: teamBot.id,
        actorMemberId: "jerry",
        days: 7,
        archiveFoldedDaily: false,
      }),
    ).toThrow(/MEMORY\.md exceeds maxBytes/i);

    // 6. Progressive private skill bundles & scripts/ guardrail
    runtime.savePrivateSkillFile({
      botId: teamBot.id,
      skillId: "deploy-check",
      relPath: "SKILL.md",
      actorMemberId: "jerry",
      content:
        "---\nname: deploy-check\nwhen_to_use: Before release tags\n---\n\nRun smoke checks.",
    });
    runtime.savePrivateSkillFile({
      botId: teamBot.id,
      skillId: "deploy-check",
      relPath: "references/checklist.md",
      actorMemberId: "jerry",
      content: "1. Check migrations.\n2. Verify preview.",
    });
    const scriptDir = path.join(
      botStore.botsRootDir,
      teamBot.id,
      "skills",
      "deploy-check",
      "scripts",
    );
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.writeFileSync(path.join(scriptDir, "check.sh"), "#!/bin/sh\necho ok\n", "utf8");

    expect(() =>
      runtime.savePrivateSkillFile({
        botId: teamBot.id,
        skillId: "deploy-check",
        relPath: "scripts/check.sh",
        actorMemberId: "jerry",
        content: "rm -rf /",
      }),
    ).toThrow();
    expect(() =>
      runtime.savePrivateSkillFile({
        botId: teamBot.id,
        skillId: "deploy-check",
        relPath: "../escape.md",
        actorMemberId: "jerry",
        content: "bad",
      }),
    ).toThrow();

    const readRefFile = runtime.readPrivateSkillFile({
      botId: teamBot.id,
      skillId: "deploy-check",
      relPath: "references/checklist.md",
      actorMemberId: "jerry",
    });
    expect(readRefFile.found).toBe(true);
    expect(readRefFile.content).toContain("Check migrations.");
    expect(readRefFile.referenceFiles).toEqual(["references/checklist.md"]);
    expect(readRefFile.scriptFiles).toEqual(["scripts/check.sh"]);

    const skillMainToolRes = await primaryTools
      .get("bot_skill_read")!
      .execute({ skillId: "deploy-check" }, toolCtx);
    expect(skillMainToolRes.text).toContain("Run smoke checks.");
    expect(
      (skillMainToolRes.structuredContent as { referenceFiles: string[]; scriptFiles: string[] })
        .referenceFiles,
    ).toEqual(["references/checklist.md"]);
    expect((skillMainToolRes.structuredContent as { scriptFiles: string[] }).scriptFiles).toEqual([
      "scripts/check.sh",
    ]);

    const skillRefToolRes = await primaryTools
      .get("bot_skill_read")!
      .execute({ skillId: "deploy-check", relPath: "references/checklist.md" }, toolCtx);
    expect(skillRefToolRes.text).toContain("Verify preview.");

    // Forbidden evolution proposal paths (scripts/, profiles/, ..)
    for (const forbiddenPath of ["scripts/run.sh", "profiles/members/jerry.md", "../escape.md"]) {
      const blockedEvo = await primaryTools.get("bot_propose_evolution")!.execute(
        {
          target: "private_skill",
          skillId: "deploy-check",
          targetPath: forbiddenPath,
          title: "Forbidden path",
          rationale: "Test guardrail",
          proposedMarkdown: "bad",
        },
        toolCtx,
      );
      expect(blockedEvo.isError).toBe(true);
    }

    // 7. All 5 BotEvolutionTarget (soul, agents, user_override, private_skill reference, knowledge) + reject anti-pref
    const currentSoul = botStore.readSoul(teamBot.id).trimEnd();
    const currentAgents = botStore.readAgents(teamBot.id).content.trimEnd();
    const evoPayloads = [
      {
        target: "soul" as const,
        title: "Soul v2",
        rationale: "Crisp tone",
        proposedMarkdown: `${currentSoul ? `${currentSoul}\n` : "# Soul v2\n"}Stay brief.`,
      },
      {
        target: "agents" as const,
        title: "Agents v2",
        rationale: "Check lint",
        proposedMarkdown: `${currentAgents ? `${currentAgents}\n` : "# AGENTS v2\n"}Run check:agent.`,
      },
      {
        target: "user_override" as const,
        title: "User Override v2",
        rationale: "Bot-specific concise summary preference; does not duplicate shared profile.",
        proposedMarkdown: "# USER Override\nAlways summarize PR risk in 3 bullets.",
      },
      {
        target: "private_skill" as const,
        skillId: "deploy-check",
        targetPath: "references/checklist.md",
        title: "Checklist v2",
        rationale: "Add rollback note",
        proposedMarkdown: "1. Check migrations.\n2. Keep rollback tag.",
      },
      {
        target: "knowledge" as const,
        targetPath: "knowledge/evolved-runbook.md",
        title: "New Runbook",
        rationale: "Capture recovery step",
        proposedMarkdown: "---\ntitle: Recovery\n---\n\nRun diagnose.",
      },
    ];
    for (const payload of evoPayloads) {
      const queued = await primaryTools.get("bot_propose_evolution")!.execute(payload, toolCtx);
      expect(queued.isError).toBeUndefined();
      const proposalId = (queued.structuredContent as { proposal: { proposalId: string } }).proposal
        .proposalId;
      // Confirm SQLite round-trip preserves exact target (including user_override)
      expect(memoryStore.getEvolutionProposal(proposalId)?.target).toBe(payload.target);
      runtime.resolveEvolutionProposal({
        botId: teamBot.id,
        proposalId,
        decision: "accept",
        actorMemberId: "jerry",
      });
    }
    expect(botStore.readSoul(teamBot.id)).toContain("Stay brief.");
    expect(botStore.readAgents(teamBot.id).content).toContain("Run check:agent.");
    expect(botStore.readUserOverride(teamBot.id)).toContain(
      "Always summarize PR risk in 3 bullets.",
    );
    expect(
      botStore.readPrivateSkillReference(teamBot.id, "deploy-check", "references/checklist.md"),
    ).toContain("Keep rollback tag.");
    expect(
      botStore.readKnowledgeDoc("bot", "knowledge/evolved-runbook.md", teamBot.id)?.content,
    ).toContain("Run diagnose.");

    // user_override: shared profile path refusal, no-op, dedupe, and reject anti-pref
    const blockedProfileOverride = await primaryTools.get("bot_propose_evolution")!.execute(
      {
        target: "user_override",
        targetPath: "profiles/members/jerry.md",
        title: "Shared profile blocked",
        rationale: "Must be refused",
        proposedMarkdown: "# Shared\nBlocked.",
      },
      toolCtx,
    );
    expect(blockedProfileOverride.isError).toBe(true);

    const noopUserOverride = await primaryTools.get("bot_propose_evolution")!.execute(
      {
        target: "user_override",
        title: "No-op User Override",
        rationale: "Matches current USER.md",
        proposedMarkdown: "# USER Override\r\nAlways summarize PR risk in 3 bullets.\n",
      },
      toolCtx,
    );
    expect(noopUserOverride.isError).toBe(true);
    expect(noopUserOverride.text).toContain("No-op proposal");

    const dupUserOverrideA = await primaryTools.get("bot_propose_evolution")!.execute(
      {
        target: "user_override",
        title: "User Override v3",
        rationale: "Bot-specific preference only",
        proposedMarkdown: "# USER Override\nUse UTC timestamps in deploy alerts.",
      },
      toolCtx,
    );
    expect(dupUserOverrideA.isError).toBeUndefined();
    const dupUserOverrideAId = (
      dupUserOverrideA.structuredContent as { proposal: { proposalId: string } }
    ).proposal.proposalId;
    const dupUserOverrideB = await primaryTools.get("bot_propose_evolution")!.execute(
      {
        target: "user_override",
        title: "User Override v3 retry",
        rationale: "Duplicate check",
        proposedMarkdown: "# USER Override\r\nUse UTC timestamps in deploy alerts.\n",
      },
      toolCtx,
    );
    expect(dupUserOverrideB.isError).toBeUndefined();
    expect(
      (
        dupUserOverrideB.structuredContent as {
          deduplicated?: boolean;
          proposal: { proposalId: string };
        }
      ).deduplicated,
    ).toBe(true);
    expect(
      (dupUserOverrideB.structuredContent as { proposal: { proposalId: string } }).proposal
        .proposalId,
    ).toBe(dupUserOverrideAId);
    runtime.resolveEvolutionProposal({
      botId: teamBot.id,
      proposalId: dupUserOverrideAId,
      decision: "reject",
      decisionNote: "Prefer Asia/Shanghai",
      actorMemberId: "jerry",
    });
    expect(botStore.readArchiveMemory(teamBot.id, "memory/anti-preferences.md")?.content).toContain(
      'Avoid user_override proposal "User Override v3"',
    );

    const updatedAgents = botStore.readAgents(teamBot.id).content.trimEnd();
    const rejectQueued = await primaryTools.get("bot_propose_evolution")!.execute(
      {
        target: "agents",
        title: "Noisy Verbose Output",
        rationale: "Test rejection logging",
        proposedMarkdown: `${updatedAgents}\nWrite essays everywhere.`,
      },
      toolCtx,
    );
    expect(rejectQueued.isError).toBeUndefined();
    const rejectId = (rejectQueued.structuredContent as { proposal: { proposalId: string } })
      .proposal.proposalId;
    runtime.resolveEvolutionProposal({
      botId: teamBot.id,
      proposalId: rejectId,
      decision: "reject",
      decisionNote: "Keep output concise",
      actorMemberId: "jerry",
    });
    expect(botStore.readArchiveMemory(teamBot.id, "memory/anti-preferences.md")?.content).toContain(
      'Avoid agents proposal "Noisy Verbose Output"',
    );

    // Delete skill reference cleanup check
    const delRefRes = runtime.deletePrivateSkillFile({
      botId: teamBot.id,
      skillId: "deploy-check",
      relPath: "references/checklist.md",
      actorMemberId: "jerry",
    });
    expect(delRefRes.deleted).toBe(true);
  });

  it("injects 5-layer sibling context in BotTextOptimizer, deduplicates/blocks no-op evolution proposals, and upgrades legacy learning schedules", async () => {
    const capturedPrompts: Array<{ fieldKind: string; prompt: string }> = [];
    let currentFieldKind = "";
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
        create: async () => ({ id: "wks_opt_ctx" }),
        ref: () => ({
          setMetadata: async () => {},
          setLabel: async () => ({ labels: [] }),
        }),
      },
      agents: {
        create: async (opts: { prompt?: string; labels?: Record<string, unknown> }) => {
          seq += 1;
          if (
            opts.labels?.[TEAM_COLLAB_INTERNAL_META_KEY] === TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE
          ) {
            capturedPrompts.push({ fieldKind: currentFieldKind, prompt: opts.prompt ?? "" });
            return {
              id: `ag_opt_ctx_${seq}`,
              workspaceId: "wks_opt_ctx",
              waitForFinish: async () => ({
                status: "idle",
                lastMessage: JSON.stringify({
                  optimizedText: `# Refined ${currentFieldKind}`,
                  summary: `Updated ${currentFieldKind}`,
                }),
              }),
              archive: async () => ({}),
            };
          }
          return { id: `ag_bot_ctx_${seq}`, workspaceId: "wks_bot_ctx" };
        },
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: () => ({
          archive: async () => ({}),
          refresh: async () => ({ agent: { status: "idle", archivedAt: null } }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    runtime.saveProfile({
      scope: "member",
      targetId: "jerry",
      actorMemberId: "jerry",
      markdown: "# Jerry Shared Profile\nPrefers terse bullet updates in zh-CN.",
    });
    const created = await runtime.createBot(
      {
        name: "Context Bot",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
        soulMarkdown: "# Identity Soul\nAct as pragmatic release conductor.",
        agentsMarkdown: "# AGENTS Manual\nAlways verify pack:check before tagging.",
        userMarkdown: "# Bot USER Override\nUse strict release table format here.",
      },
      mockPaseo,
    );
    const botId = created.summary.bot.id;
    runtime.saveBrain({
      botId,
      actorMemberId: "jerry",
      coreMemoryMarkdown: "# Core Memory\nRemember registry pin PR after tag.",
    });
    runtime.saveKnowledge({
      scope: "bot",
      botId,
      relPath: "knowledge/deploy-guide.md",
      actorMemberId: "jerry",
      content:
        "---\ntitle: Deploy Guide\nwhen_to_use: Before tagging releases\n---\nCheck pack:check.",
    });
    runtime.savePrivateSkillFile({
      botId,
      skillId: "release-sop",
      relPath: "SKILL.md",
      actorMemberId: "jerry",
      content: "---\nname: release-sop\n---\nVerify release gate.",
    });

    const optimizer = new BotTextOptimizer({
      botStore,
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
    });

    const runFieldOpt = async (
      fieldKind: "bot_soul" | "bot_agents" | "bot_profile" | "bot_skill",
      contextHints?: Record<string, string>,
    ) => {
      currentFieldKind = fieldKind;
      return optimizer.optimize(
        {
          fieldKind,
          currentText: `Draft for ${fieldKind}`,
          botId,
          actorMemberId: "jerry",
          ...(contextHints ? { contextHints } : {}),
        },
        mockPaseo,
      );
    };

    await runFieldOpt("bot_soul");
    await runFieldOpt("bot_agents");
    await runFieldOpt("bot_profile", { profileTarget: "bot_user_override" });
    await runFieldOpt("bot_profile", { profileTarget: "shared_member", profileId: "jerry" });
    await runFieldOpt("bot_skill");

    expect(capturedPrompts[0]?.prompt).toContain("Always verify pack:check before tagging.");
    expect(capturedPrompts[1]?.prompt).toContain("Act as pragmatic release conductor.");
    expect(capturedPrompts[1]?.prompt).toContain("Remember registry pin PR after tag.");
    expect(capturedPrompts[1]?.prompt).toContain("Prefers terse bullet updates in zh-CN.");
    expect(capturedPrompts[1]?.prompt).toContain("knowledge/deploy-guide.md");
    expect(capturedPrompts[1]?.prompt).toContain("[private] release-sop");
    expect(capturedPrompts[2]?.prompt).toContain("Inherited Shared Profile");
    expect(capturedPrompts[2]?.prompt).toContain("Prefers terse bullet updates in zh-CN.");
    expect(capturedPrompts[3]?.prompt).toContain("Current AGENTS.md");
    expect(capturedPrompts[3]?.prompt).not.toContain("Inherited Shared Profile");
    expect(capturedPrompts[4]?.prompt).toContain("Always verify pack:check before tagging.");
    expect(capturedPrompts[4]?.prompt).toContain("knowledge/deploy-guide.md");
    expect(capturedPrompts[4]?.prompt).toContain("[private] release-sop");

    // Optimizer degrades safely if profile ID on a bot has unexpected characters
    botStore.upsertBot({ ...botStore.getBot(botId)!, scope: "team", teamSlug: "bad team!" });
    const safeOptRes = await runFieldOpt("bot_soul");
    expect(safeOptRes.ok).toBe(true);
    botStore.upsertBot({ ...botStore.getBot(botId)!, scope: "personal", teamSlug: null });

    // Unmaterialized AGENTS.md still rejects starter template as a no-op proposal
    const unmaterializedBot = (
      await runtime.createBot(
        {
          name: "Default Agents Bot",
          templateId: "ops",
          scope: "personal",
          actorMemberId: "jerry",
        },
        mockPaseo,
      )
    ).summary.bot;
    const unmatDirAgentsPath = path.join(botStore.resolveBotDir(unmaterializedBot.id), "AGENTS.md");
    fs.rmSync(unmatDirAgentsPath, { force: true });
    const openedUnmat = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: unmaterializedBot.primaryAgentId!,
          workspaceId: null,
          provider: "antigravity/gemini-4-hydrogen",
          cwd: "/tmp/unmat-bot",
          reason: "resume",
          purpose: "interactive",
          title: unmaterializedBot.name,
          background: false,
          labels: {},
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: unmaterializedBot.id },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: mockPaseo, signal: new AbortController().signal },
    );
    const unmatEvoTool = new Map(openedUnmat!.tools.map((t) => [t.name, t])).get(
      "bot_propose_evolution",
    )!;
    const noopDefaultAgents = await unmatEvoTool.execute(
      {
        target: "agents",
        title: "Same starter agents",
        rationale: "Check default no-op",
        proposedMarkdown: getDefaultAgentsMarkdown("ops", "en"),
      },
      { agent: {} as never, paseo: mockPaseo, signal: new AbortController().signal },
    );
    expect(noopDefaultAgents.isError).toBe(true);

    // Evolution tool: no-op check & pending dedup
    const opened = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: created.summary.bot.primaryAgentId!,
          workspaceId: null,
          provider: "antigravity/gemini-4-hydrogen",
          cwd: "/tmp/ctx-bot",
          reason: "resume",
          purpose: "interactive",
          title: created.summary.bot.name,
          background: false,
          labels: {},
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: botId },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: mockPaseo, signal: new AbortController().signal },
    );
    const evoTool = new Map(opened!.tools.map((t) => [t.name, t])).get("bot_propose_evolution")!;
    const toolCtx = {
      agent: {} as never,
      paseo: mockPaseo,
      signal: new AbortController().signal,
    };

    const noopSoul = await evoTool.execute(
      {
        target: "soul",
        title: "No-op Soul",
        rationale: "Same content",
        proposedMarkdown: "# Identity Soul\r\nAct as pragmatic release conductor.\n",
      },
      toolCtx,
    );
    expect(noopSoul.isError).toBe(true);
    expect(noopSoul.text).toContain("No-op proposal");

    const noopAgents = await evoTool.execute(
      {
        target: "agents",
        title: "No-op Agents",
        rationale: "Same agents content",
        proposedMarkdown: "# AGENTS Manual\nAlways verify pack:check before tagging.",
      },
      toolCtx,
    );
    expect(noopAgents.isError).toBe(true);

    const firstAgents = await evoTool.execute(
      {
        target: "agents",
        title: "Add smoke step",
        rationale: "Ensure preview works",
        proposedMarkdown: "# AGENTS Manual\n1. Verify pack:check.\n2. Run preview:verify.",
      },
      toolCtx,
    );
    expect(firstAgents.isError).toBeUndefined();
    const firstId = (firstAgents.structuredContent as { proposal: { proposalId: string } }).proposal
      .proposalId;

    const dupAgents = await evoTool.execute(
      {
        target: "agents",
        title: "Add smoke step again",
        rationale: "Duplicate retry",
        proposedMarkdown: "# AGENTS Manual\r\n1. Verify pack:check.\n2. Run preview:verify.\n",
      },
      toolCtx,
    );
    expect(dupAgents.isError).toBeUndefined();
    expect(
      (dupAgents.structuredContent as { deduplicated?: boolean; proposal: { proposalId: string } })
        .deduplicated,
    ).toBe(true);
    expect(
      (dupAgents.structuredContent as { proposal: { proposalId: string } }).proposal.proposalId,
    ).toBe(firstId);
    expect(memoryStore.listEvolutionProposals(botId, { status: "pending" })).toHaveLength(1);

    // Learning schedule v4 & legacy upgrade helpers
    expect(BOT_LEARNING_PROMPT_VERSION).toBe(4);
    const defaultSched = buildDefaultLearningSchedule({
      id: botId,
      name: "Context Bot",
      scope: "personal",
    });
    expect(defaultSched.prompt).toContain(
      `periodic learning cycle (v${BOT_LEARNING_PROMPT_VERSION})`,
    );
    expect(defaultSched.prompt).toContain("Routing order:");
    expect(defaultSched.prompt).toContain("shared profile");
    expect(defaultSched.prompt).toContain("target='user_override' (USER.md)");
    expect(defaultSched.prompt).toContain("MEMORY.md");
    expect(defaultSched.prompt).toContain("target='soul' (SOUL.md)");
    expect(defaultSched.prompt).toContain("target='agents' (AGENTS.md)");
    expect(defaultSched.prompt).toContain("target='private_skill'");
    expect(defaultSched.prompt).toContain("target='knowledge'");
    expect(defaultSched.prompt).toContain("Positive triggers for target='knowledge'");
    expect(defaultSched.prompt).toContain("(a) >=2 sessions");
    expect(defaultSched.prompt).toContain("(b) stable environment facts");
    expect(defaultSched.prompt).toContain("(c) a section in memory/daily or memory/topics");
    expect(isLegacyDefaultLearningPrompt(defaultSched.prompt)).toBe(false);

    // Guardrail prompt includes exact 7-layer / user_override / shared-profile protection wording
    const openedPrompt = (opened?.appendSystemPrompt ?? []).join("\n");
    expect(openedPrompt).toContain(
      "NEVER directly modify SOUL.md, AGENTS.md, private USER.md, shared profiles/, knowledge/, skill scripts/; submit soul / agents / user_override / private_skill / knowledge via bot_propose_evolution. Shared profiles (profiles/members|teams) are human-owned — never propose them.",
    );

    const v1LegacyPrompt = [
      "Run a focused periodic learning cycle for bot 'Context Bot' (context-bot).",
      "1. Call bot_recent_work_digest(days=7) to review recent user-agent sessions.",
      "3. Summarize into memory/digest-<YYYY-MM-DD>.md via bot_memory_write(target='archive').",
      "5. Submit with bot_propose_evolution instead of editing SOUL.md directly.",
    ].join("\n");
    const v2LegacyPrompt = [
      "Run a focused periodic learning cycle for bot 'Context Bot' (context-bot).",
      "1. Call bot_recent_work_digest(days=7) to review recent user-agent sessions, repeated corrections/failures, and permission patterns.",
      "5. If you discover a repeatable SOP worth turning into a skill OR a rule improvement for AGENTS.md / SOUL.md / knowledge/ (and it does not conflict with memory/anti-preferences.md), submit it with bot_propose_evolution for user approval instead of editing protected files directly.",
    ].join("\n");
    const v3LegacyPrompt = [
      "Run a focused periodic learning cycle (v3) for bot 'Context Bot' (context-bot).",
      "1. Call bot_recent_work_digest(days=7) to review recent user-agent sessions, repeated corrections/failures, and permission friction.",
      "5. If a durable structural improvement emerges (and does not conflict with memory/anti-preferences.md), route it to the single right layer via bot_propose_evolution with the COMPLETE updated Markdown (never edit protected files directly):",
      "   - target='agents' (AGENTS.md): boot routines, collaboration/delegation protocols.",
    ].join("\n");
    const customV3HeaderPrompt = [
      "Run a focused periodic learning cycle (v3) for bot 'Context Bot' (context-bot).",
      "1. Call bot_recent_work_digest(days=7) to review recent user-agent sessions.",
      "5. Custom owner directive: report only deployment failures.",
    ].join("\n");
    const customPrompt = "Custom nightly prompt: summarize only backend errors.";
    expect(isLegacyDefaultLearningPrompt(v1LegacyPrompt)).toBe(true);
    expect(isLegacyDefaultLearningPrompt(v2LegacyPrompt)).toBe(true);
    expect(isLegacyDefaultLearningPrompt(v3LegacyPrompt)).toBe(true);
    expect(isLegacyDefaultLearningPrompt(customV3HeaderPrompt)).toBe(false);
    expect(isLegacyDefaultLearningPrompt(customPrompt)).toBe(false);

    const legacyBot = botStore.getBot(botId)!;
    botStore.upsertBot({
      ...legacyBot,
      schedules: [
        {
          id: BOT_PERIODIC_LEARNING_SCHEDULE_ID,
          name: "My Digest",
          kind: "cron",
          intervalMinutes: 1440,
          cronExpr: "15 22 * * 1-5",
          quietHoursStart: "01:00",
          quietHoursEnd: "07:00",
          threadMode: "primary",
          enabled: false,
          prompt: v3LegacyPrompt,
        },
      ],
    });
    const customBot = (
      await runtime.createBot(
        {
          name: "Custom Sched Bot",
          templateId: "ops",
          scope: "personal",
          actorMemberId: "jerry",
        },
        mockPaseo,
      )
    ).summary.bot;
    botStore.upsertBot({
      ...customBot,
      schedules: [
        {
          id: BOT_PERIODIC_LEARNING_SCHEDULE_ID,
          name: "Custom Digest",
          kind: "cron",
          intervalMinutes: 1440,
          cronExpr: "0 20 * * *",
          threadMode: "dedicated",
          enabled: true,
          prompt: customPrompt,
        },
      ],
    });
    const parsed = TeamCollabBotsCreateInputSchema.safeParse({
      name: "Opt-In Learner",
      templateId: "custom",
      scope: "personal",
      actorMemberId: "jerry",
      enablePeriodicLearning: true,
    });
    expect(parsed.success).toBe(true);
    expect("enablePeriodicLearning" in teamCollabBotsUpdateRpc.input.shape).toBe(false);

    const optInCreated = await runtime.createBot(
      {
        name: "Opt-In Learner",
        templateId: "custom",
        scope: "personal",
        actorMemberId: "jerry",
        enablePeriodicLearning: true,
      },
      mockPaseo,
    );
    expect(optInCreated.summary.bot.schedules).toHaveLength(1);
    const createdLearning = optInCreated.summary.bot.schedules[0]!;
    expect(createdLearning.id).toBe(BOT_PERIODIC_LEARNING_SCHEDULE_ID);
    expect(createdLearning.kind).toBe("cron");
    expect(createdLearning.cronExpr).toBe("0 23 * * 1-5");
    expect(createdLearning.threadMode).toBe("dedicated");
    expect(createdLearning.enabled).toBe(true);
    expect(createdLearning.prompt).toContain("cycle (v4)");
    expect(createdLearning.prompt).toContain(optInCreated.summary.bot.id);

    const optOutCreated = await runtime.createBot(
      {
        name: "Opt-Out Learner",
        templateId: "custom",
        scope: "personal",
        actorMemberId: "jerry",
        enablePeriodicLearning: false,
      },
      mockPaseo,
    );
    expect(optOutCreated.summary.bot.schedules).toEqual([]);

    const emptySchedBot = (
      await runtime.createBot(
        {
          name: "No Schedule Bot",
          templateId: "custom",
          scope: "personal",
          actorMemberId: "jerry",
        },
        mockPaseo,
      )
    ).summary.bot;
    expect(botStore.getBot(emptySchedBot.id)!.schedules).toEqual([]);

    const refreshedCount = runtime.refreshLegacyLearningSchedules();
    expect(refreshedCount).toBe(1);
    const updatedLegacy = botStore.getBot(botId)!.schedules[0]!;
    expect(updatedLegacy.prompt).toContain(
      `periodic learning cycle (v${BOT_LEARNING_PROMPT_VERSION})`,
    );
    expect(updatedLegacy.cronExpr).toBe("15 22 * * 1-5");
    expect(updatedLegacy.quietHoursStart).toBe("01:00");
    expect(updatedLegacy.threadMode).toBe("primary");
    expect(updatedLegacy.enabled).toBe(false);
    expect(updatedLegacy.name).toBe("My Digest");
    expect(botStore.getBot(customBot.id)!.schedules[0]!.prompt).toBe(customPrompt);
    // refreshLegacyLearningSchedules never injects periodic-learning into bots without it
    expect(botStore.getBot(emptySchedBot.id)!.schedules).toEqual([]);
    expect(refreshLegacyLearningSchedule(botStore.getBot(botId)!).refreshed).toBe(false);

    // updateBot omitting schedules preserves enabled=false and enabled=true states
    await runtime.updateBot(
      {
        botId,
        actorMemberId: "jerry",
        description: "Updated desc without touching schedules",
      },
      mockPaseo,
    );
    expect(botStore.getBot(botId)!.schedules[0]!.enabled).toBe(false);
    await runtime.updateBot(
      {
        botId: customBot.id,
        actorMemberId: "jerry",
        description: "Updated custom bot desc",
      },
      mockPaseo,
    );
    expect(botStore.getBot(customBot.id)!.schedules[0]!.enabled).toBe(true);
  });

  it("enforces manual Primary thread permissions, atomic switch, archive/delete fallback, inbound routing, and dispatch callback isolation", async () => {
    let seq = 0;
    const sentMessages: Array<{ agentId: string; text: string }> = [];
    const archivedOnHost = new Set<string>();
    const missingOnHost = new Set<string>();

    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          seq += 1;
          return { id: `ag_mp_${seq}` };
        },
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: (agentId: string) => ({
          send: async (text: string) => {
            sentMessages.push({ agentId, text });
          },
          setTitle: async () => {},
          refresh: async () => {
            if (missingOnHost.has(agentId)) {
              throw new Error(`Unknown agent ${agentId}`);
            }
            return {
              agent: {
                id: agentId,
                status: "idle",
                archivedAt: archivedOnHost.has(agentId) ? "2026-12-18T10:00:00.000Z" : null,
              },
            };
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    // 1. Personal bot: only owner can setPrimary; unauthorized call leaves title untouched (atomic upfront check)
    const personalBot = (
      await runtime.createBot(
        {
          id: "manual-pri-personal",
          name: "Personal Primary",
          templateId: "conductor",
          scope: "personal",
          actorMemberId: "jerry",
        },
        mockPaseo,
      )
    ).summary.bot;
    const pThr1 = memoryStore.listThreads(personalBot.id)[0]!;
    const pThr2 = (
      await runtime.createThread(
        { botId: personalBot.id, actorMemberId: "jerry", title: "Secondary" },
        mockPaseo,
      )
    ).thread;
    await expect(
      runtime.updateThread(
        {
          botId: personalBot.id,
          threadId: pThr2.threadId,
          actorMemberId: "alice",
          title: "Tampered",
          setPrimary: true,
        },
        mockPaseo,
      ),
    ).rejects.toThrow(/permission/i);
    expect(memoryStore.getThread(pThr2.threadId)?.title).toBe("Secondary");
    expect(memoryStore.getThread(pThr2.threadId)?.isPrimary).toBe(false);
    expect(memoryStore.getThread(pThr1.threadId)?.isPrimary).toBe(true);

    // 2. Team bot: regular member denied (even with title patch); owner & maintainer allowed
    const teamBot = (
      await runtime.createBot(
        {
          id: "manual-pri-team",
          name: "Team Primary",
          templateId: "ops",
          scope: "team",
          teamSlug: "core",
          maintainerMemberIds: ["alice"],
          actorMemberId: "jerry",
        },
        mockPaseo,
      )
    ).summary.bot;
    const tThr1 = memoryStore.listThreads(teamBot.id)[0]!;
    const tThr2 = (
      await runtime.createThread(
        { botId: teamBot.id, actorMemberId: "jerry", title: "Team Secondary" },
        mockPaseo,
      )
    ).thread;
    const tThrPinnedOlder = (
      await runtime.createThread(
        { botId: teamBot.id, actorMemberId: "jerry", title: "Pinned Older" },
        mockPaseo,
      )
    ).thread;
    await runtime.updateThread(
      {
        botId: teamBot.id,
        threadId: tThrPinnedOlder.threadId,
        actorMemberId: "jerry",
        pinned: true,
      },
      mockPaseo,
    );
    // Make tThr2 strictly more recently active than tThrPinnedOlder
    memoryStore.touchThreadActivity(tThr2.threadId, "2026-12-18T11:00:00.000Z");
    memoryStore.touchThreadActivity(tThrPinnedOlder.threadId, "2026-12-18T09:00:00.000Z");

    await expect(
      runtime.updateThread(
        {
          botId: teamBot.id,
          threadId: tThr2.threadId,
          actorMemberId: "bob",
          title: "Unauthorized",
          setPrimary: true,
        },
        mockPaseo,
      ),
    ).rejects.toThrow(/permission/i);
    expect(memoryStore.getThread(tThr2.threadId)?.title).toBe("Team Secondary");

    // Maintainer alice promotes tThr2 -> atomic switch + groupAndSortBotThreads puts Primary before pinned thread
    const alicePromoted = await runtime.updateThread(
      {
        botId: teamBot.id,
        threadId: tThr2.threadId,
        actorMemberId: "alice",
        setPrimary: true,
      },
      mockPaseo,
    );
    expect(alicePromoted.thread.isPrimary).toBe(true);
    expect(alicePromoted.activeThreads.filter((t) => t.isPrimary).map((t) => t.threadId)).toEqual([
      tThr2.threadId,
    ]);
    expect(botStore.getBot(teamBot.id)?.primaryAgentId).toBe(tThr2.agentId);
    const grouped = groupAndSortBotThreads(alicePromoted.activeThreads);
    expect(grouped.human[0]?.threadId).toBe(tThr2.threadId);
    expect(pickPrimaryBotThreadId(alicePromoted.activeThreads)).toBe(tThr2.threadId);
    expect(
      resolveDefaultBotThreadId({
        threads: alicePromoted.activeThreads,
        lastThreadId: tThrPinnedOlder.threadId,
      }),
    ).toBe(tThrPinnedOlder.threadId);
    expect(
      resolveDefaultBotThreadId({
        threads: alicePromoted.activeThreads,
        requestedThreadId: tThr2.threadId,
        lastThreadId: tThrPinnedOlder.threadId,
      }),
    ).toBe(tThr2.threadId);
    expect(
      resolveDefaultBotThreadId({
        threads: alicePromoted.activeThreads,
        lastThreadId: "thr_deleted_or_archived",
      }),
    ).toBe(tThr2.threadId);

    // 3. Supports setting delegation/schedule as primary & unsetting, while rejecting archived/deleted
    const delThread = await runtime.ensureDelegationThread({
      bot: botStore.getBot(teamBot.id)!,
      callerAgentId: "ag_caller_x",
      callerTitle: "Caller",
      taskSummary: "Task",
      actorMemberId: "jerry",
      threadMode: "reuse_caller",
      paseo: mockPaseo,
    });
    const schedThread = await runtime.ensureDedicatedScheduleThread(
      botStore.getBot(teamBot.id)!,
      {
        id: "sched_1",
        name: "Patrol",
        kind: "interval",
        intervalMinutes: 60,
        threadMode: "dedicated",
        enabled: true,
        prompt: "Check",
      },
      mockPaseo,
    );
    const delPrimary = await runtime.updateThread(
      {
        botId: teamBot.id,
        threadId: delThread.threadId,
        actorMemberId: "jerry",
        setPrimary: true,
      },
      mockPaseo,
    );
    expect(delPrimary.thread.isPrimary).toBe(true);
    expect(botStore.getBot(teamBot.id)?.primaryAgentId).toBe(delThread.agentId);

    const schedPrimary = await runtime.updateThread(
      {
        botId: teamBot.id,
        threadId: schedThread.threadId,
        actorMemberId: "jerry",
        setPrimary: true,
      },
      mockPaseo,
    );
    expect(schedPrimary.thread.isPrimary).toBe(true);
    expect(memoryStore.getThread(delThread.threadId)?.isPrimary).toBe(false);
    expect(botStore.getBot(teamBot.id)?.primaryAgentId).toBe(schedThread.agentId);

    // Unsetting primary clears primaryAgentId without promoting any fallback
    const unsetSched = await runtime.updateThread(
      {
        botId: teamBot.id,
        threadId: schedThread.threadId,
        actorMemberId: "jerry",
        setPrimary: false,
      },
      mockPaseo,
    );
    expect(unsetSched.thread.isPrimary).toBe(false);
    expect(unsetSched.activeThreads.some((t) => t.isPrimary)).toBe(false);
    expect(botStore.getBot(teamBot.id)?.primaryAgentId).toBeNull();

    // Restore tThr2 as primary for subsequent inbound & dispatch checks
    await runtime.updateThread(
      {
        botId: teamBot.id,
        threadId: tThr2.threadId,
        actorMemberId: "jerry",
        setPrimary: true,
      },
      mockPaseo,
    );

    await expect(
      runtime.updateThread(
        {
          botId: teamBot.id,
          threadId: tThrPinnedOlder.threadId,
          actorMemberId: "jerry",
          archived: true,
          setPrimary: true,
        },
        mockPaseo,
      ),
    ).rejects.toThrow(/archived/i);

    await runtime.updateThread(
      { botId: teamBot.id, threadId: tThr1.threadId, actorMemberId: "jerry", archived: true },
      mockPaseo,
    );
    await expect(
      runtime.updateThread(
        { botId: teamBot.id, threadId: tThr1.threadId, actorMemberId: "jerry", setPrimary: true },
        mockPaseo,
      ),
    ).rejects.toThrow(/archived/i);
    await runtime.updateThread(
      { botId: teamBot.id, threadId: tThr1.threadId, actorMemberId: "jerry", archived: false },
      mockPaseo,
    );
    memoryStore.touchThreadActivity(tThr1.threadId, "2026-12-18T12:00:00.000Z");

    // 4. Inbound default routing & dispatch callback anti-cross-talk
    await runtime.sendMessage(
      { botId: teamBot.id, actorMemberId: "jerry", text: "Hello new primary" },
      mockPaseo,
    );
    expect(sentMessages.at(-1)?.agentId).toBe(tThr2.agentId);

    // Dispatch started from tThr2 -> switch primary to tThr1 -> callback MUST still go to tThr2
    const dspActive = memoryStore.createBotDispatch({
      sourceBotId: teamBot.id,
      sourceThreadId: tThr2.threadId,
      targetAgentId: "ag_worker_1",
      workspaceId: "ws_1",
      action: "send",
      notifyOnComplete: true,
      promptPreview: "Run check",
    });
    await runtime.updateThread(
      { botId: teamBot.id, threadId: tThr1.threadId, actorMemberId: "jerry", setPrimary: true },
      mockPaseo,
    );
    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_worker_1",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultSummary: "Worker 1 done",
      paseo: mockPaseo,
    });
    expect(sentMessages.at(-1)).toEqual(
      expect.objectContaining({
        agentId: tThr2.agentId,
        text: expect.stringContaining(dspActive.dispatchId),
      }),
    );

    // Dispatch started from tThrPinnedOlder -> archive tThrPinnedOlder -> callback MUST NOT cross-route to tThr1
    const dspArchived = memoryStore.createBotDispatch({
      sourceBotId: teamBot.id,
      sourceThreadId: tThrPinnedOlder.threadId,
      targetAgentId: "ag_worker_2",
      workspaceId: "ws_1",
      action: "send",
      notifyOnComplete: true,
      promptPreview: "Run archived test",
    });
    await runtime.updateThread(
      {
        botId: teamBot.id,
        threadId: tThrPinnedOlder.threadId,
        actorMemberId: "jerry",
        archived: true,
      },
      mockPaseo,
    );
    const sentCountBefore = sentMessages.length;
    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_worker_2",
      workspaceId: "ws_1",
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultSummary: "Worker 2 done",
      paseo: mockPaseo,
    });
    expect(sentMessages).toHaveLength(sentCountBefore);
    expect(
      memoryStore
        .listTriggerRuns(teamBot.id, 10)
        .some((r) => r.triggerId === `dispatch:${dspArchived.dispatchId}` && r.status === "failed"),
    ).toBe(true);

    // Restore tThrPinnedOlder (older activity than tThr2) and test external agent deletion + archive fallback
    await runtime.updateThread(
      {
        botId: teamBot.id,
        threadId: tThrPinnedOlder.threadId,
        actorMemberId: "jerry",
        archived: false,
      },
      mockPaseo,
    );
    memoryStore.touchThreadActivity(tThrPinnedOlder.threadId, "2026-12-18T08:00:00.000Z");
    memoryStore.touchThreadActivity(tThr2.threadId, "2026-12-18T13:00:00.000Z");

    // External Paseo deletion on tThr1 (current Primary) when trying setPrimary on deleted target or reconciling
    missingOnHost.add(tThr2.agentId);
    await expect(
      runtime.updateThread(
        { botId: teamBot.id, threadId: tThr2.threadId, actorMemberId: "jerry", setPrimary: true },
        mockPaseo,
      ),
    ).rejects.toThrow(/deleted|archived/i);
    expect(memoryStore.getThread(tThr2.threadId)?.archivedReason).toBe("paseo_archived");

    // Archive current Primary tThr1 -> leaves 0 primary (no fallback promotion to tThrPinnedOlder)
    const archFallback = await runtime.updateThread(
      { botId: teamBot.id, threadId: tThr1.threadId, actorMemberId: "jerry", archived: true },
      mockPaseo,
    );
    expect(archFallback.activeThreads.filter((t) => t.isPrimary)).toEqual([]);
    expect(botStore.getBot(teamBot.id)?.primaryAgentId).toBeNull();

    // Unscoped sendMessage with existing human thread reuses recent human thread WITHOUT promoting it to primary
    const sentReuse = await runtime.sendMessage(
      { botId: teamBot.id, actorMemberId: "jerry", text: "Reuse human without primary" },
      mockPaseo,
    );
    expect(sentReuse.threadId).toBe(tThrPinnedOlder.threadId);
    expect(memoryStore.getThread(tThrPinnedOlder.threadId)?.isPrimary).toBe(false);
    expect(botStore.getBot(teamBot.id)?.primaryAgentId).toBeNull();

    // Delete remaining human thread tThrPinnedOlder -> primaryAgentId stays null; next sendMessage creates new non-primary human thread
    const delLast = runtime.handleManagedThreadDeleted(teamBot.id, tThrPinnedOlder.threadId);
    expect(delLast.deleted).toBe(true);
    expect(delLast.nextPrimary).toBeNull();
    expect(botStore.getBot(teamBot.id)?.primaryAgentId).toBeNull();

    const sentAfterClear = await runtime.sendMessage(
      { botId: teamBot.id, actorMemberId: "jerry", text: "Fresh start" },
      mockPaseo,
    );
    expect(sentAfterClear.threadId).not.toBe(delThread.threadId);
    expect(sentAfterClear.threadId).not.toBe(schedThread.threadId);
    expect(memoryStore.getThread(sentAfterClear.threadId)?.kind).toBe("human");
    expect(memoryStore.getThread(sentAfterClear.threadId)?.isPrimary).toBe(false);
    expect(botStore.getBot(teamBot.id)?.primaryAgentId).toBeNull();
  });

  it("handles refresh() null/{agent:null}, idle reload fail-closed, bots.json compensation rollback, drift alignment, and batch/dispatch primary guards", async () => {
    let seq = 0;
    const sentMessages: Array<{ agentId: string; text: string }> = [];
    const reloadCalls: string[] = [];
    const nullRefreshAgents = new Set<string>();
    const emptyAgentEnvelopeAgents = new Set<string>();
    const transientErrorAgents = new Set<string>();

    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          seq += 1;
          return { id: `ag_rev_${seq}` };
        },
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: (agentId: string) => ({
          send: async (text: string) => {
            sentMessages.push({ agentId, text });
          },
          setTitle: async () => {},
          refresh: async () => {
            if (nullRefreshAgents.has(agentId)) {
              return null;
            }
            if (emptyAgentEnvelopeAgents.has(agentId)) {
              return { agent: null };
            }
            if (transientErrorAgents.has(agentId)) {
              throw new Error("ECONNRESET temporary network jitter");
            }
            return { agent: { id: agentId, status: "idle", archivedAt: null } };
          },
          reload: async () => {
            reloadCalls.push(agentId);
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const teamBot = (
      await runtime.createBot(
        {
          id: "team-review-reg",
          name: "Team Review Reg",
          templateId: "conductor",
          scope: "team",
          teamSlug: "core",
          actorMemberId: "jerry",
        },
        mockPaseo,
      )
    ).summary.bot;
    const thr1 = memoryStore.listThreads(teamBot.id)[0]!;
    const thr2 = (
      await runtime.createThread(
        { botId: teamBot.id, actorMemberId: "alice", title: "Human 2" },
        mockPaseo,
      )
    ).thread;
    const thr3 = (
      await runtime.createThread(
        { botId: teamBot.id, actorMemberId: "jerry", title: "Human 3" },
        mockPaseo,
      )
    ).thread;

    // 1. Item #7: reloadManagedAgentIfIdle skips reload when snap is null (previous Primary thr1 returns null -> skipped; thr3 reloads)
    nullRefreshAgents.add(thr1.agentId);
    await runtime.updateThread(
      { botId: teamBot.id, threadId: thr3.threadId, actorMemberId: "jerry", setPrimary: true },
      mockPaseo,
    );
    expect(reloadCalls).toEqual([thr3.agentId]);
    expect(reloadCalls).not.toContain(thr1.agentId);
    nullRefreshAgents.clear();

    reloadCalls.length = 0;
    // Now switch back to thr1 while thr3's refresh returns null (previousPrimary reload fail-closed)
    emptyAgentEnvelopeAgents.add(thr3.agentId);
    await runtime.updateThread(
      { botId: teamBot.id, threadId: thr1.threadId, actorMemberId: "jerry", setPrimary: true },
      mockPaseo,
    );
    expect(reloadCalls).toEqual([thr1.agentId]);
    expect(reloadCalls).not.toContain(thr3.agentId);
    emptyAgentEnvelopeAgents.clear();

    // 2. Item #1: refresh() returning null or { agent: null } detects deleted agents; transient ECONNRESET does not
    nullRefreshAgents.add(thr2.agentId);
    await expect(
      runtime.updateThread(
        { botId: teamBot.id, threadId: thr2.threadId, actorMemberId: "jerry", setPrimary: true },
        mockPaseo,
      ),
    ).rejects.toThrow(/deleted|archived/i);
    expect(memoryStore.getThread(thr2.threadId)?.archivedReason).toBe("paseo_archived");

    // Transient network error on thr3 must NOT mark thr3 archived; { agent: null } on current Primary thr1 MUST archive & leave 0 primary (no forced fallback)
    transientErrorAgents.add(thr3.agentId);
    emptyAgentEnvelopeAgents.add(thr1.agentId);
    await runtime.reconcileArchivedThreads(teamBot.id, mockPaseo);
    expect(memoryStore.getThread(thr3.threadId)?.archivedAt).toBeNull();
    expect(memoryStore.getThread(thr1.threadId)?.archivedReason).toBe("paseo_archived");
    expect(memoryStore.getThread(thr3.threadId)?.isPrimary).toBe(false);
    expect(botStore.getBot(teamBot.id)?.primaryAgentId).toBeNull();
    transientErrorAgents.clear();
    emptyAgentEnvelopeAgents.clear();
    // Re-promote thr3 as primary for subsequent drift/rollback tests
    await runtime.updateThread(
      { botId: teamBot.id, threadId: thr3.threadId, actorMemberId: "jerry", setPrimary: true },
      mockPaseo,
    );

    // 3. Item #3: Idempotent reconcile/handleManagedAgentArchived with drifted historical primaryAgentId repairs rather than nulling
    const thr4 = (
      await runtime.createThread(
        { botId: teamBot.id, actorMemberId: "jerry", title: "Human 4" },
        mockPaseo,
      )
    ).thread;
    memoryStore.touchThreadActivity(thr4.threadId, "2026-12-18T11:00:00.000Z");
    // Corrupt botStore.primaryAgentId back to already paseo_archived thr1.agentId
    botStore.upsertBot({ ...botStore.getBot(teamBot.id)!, primaryAgentId: thr1.agentId });
    runtime.handleManagedAgentArchived(thr1.agentId, "2026-12-18T10:00:00.000Z");
    expect(botStore.getBot(teamBot.id)?.primaryAgentId).toBe(thr3.agentId);

    // 4. Item #4: bots.json write failure during updateThread(setPrimary) compensates SQLite back to thr3
    const upsertSpy = vi.spyOn(botStore, "upsertBot").mockImplementationOnce(() => {
      throw new Error("EIO: disk full writing bots.json");
    });
    await expect(
      runtime.updateThread(
        { botId: teamBot.id, threadId: thr4.threadId, actorMemberId: "jerry", setPrimary: true },
        mockPaseo,
      ),
    ).rejects.toThrow(/EIO: disk full/);
    upsertSpy.mockRestore();
    expect(memoryStore.getThread(thr3.threadId)?.isPrimary).toBe(true);
    expect(memoryStore.getThread(thr4.threadId)?.isPrimary).toBe(false);
    expect(botStore.getBot(teamBot.id)?.primaryAgentId).toBe(thr3.agentId);

    // 5. Item #4: reconcileBotPrimaryAgentIds & read paths heal primaryAgentId drift (both active mismatch and archived-only nulling)
    botStore.upsertBot({ ...botStore.getBot(teamBot.id)!, primaryAgentId: thr1.agentId });
    expect(runtime.reconcileBotPrimaryAgentIds()).toBe(1);
    expect(botStore.getBot(teamBot.id)?.primaryAgentId).toBe(thr3.agentId);

    // Read-path self-healing when drift happens externally
    botStore.upsertBot({ ...botStore.getBot(teamBot.id)!, primaryAgentId: thr4.agentId });
    const summaryAligned = await runtime.getBot(teamBot.id, "jerry", mockPaseo);
    expect(summaryAligned.summary?.bot.primaryAgentId).toBe(thr3.agentId);
    expect(botStore.getBot(teamBot.id)?.primaryAgentId).toBe(thr3.agentId);

    // Bot whose only historical primary was archived clears primaryAgentId to null on reconcileBotPrimaryAgentIds
    const soloBot = (
      await runtime.createBot(
        {
          id: "solo-drift",
          name: "Solo Drift",
          templateId: "ops",
          scope: "personal",
          actorMemberId: "jerry",
        },
        mockPaseo,
      )
    ).summary.bot;
    const soloThr = memoryStore.listThreads(soloBot.id)[0]!;
    memoryStore.setThreadArchived(soloThr.threadId, true, "user");
    botStore.upsertBot({ ...botStore.getBot(soloBot.id)!, primaryAgentId: soloThr.agentId });
    expect(runtime.reconcileBotPrimaryAgentIds()).toBe(1);
    expect(botStore.getBot(soloBot.id)?.primaryAgentId).toBeNull();

    // 6. Group 4a: batchArchiveThreads rejects primary & preserves/repairs fallback + closed dispatch strictThreadId
    const thr5 = (
      await runtime.createThread(
        { botId: teamBot.id, actorMemberId: "jerry", title: "Human 5" },
        mockPaseo,
      )
    ).thread;
    memoryStore.touchThreadActivity(thr5.threadId, "2026-12-18T12:00:00.000Z");
    const batchRes = await runtime.batchArchiveThreads(
      {
        botId: teamBot.id,
        actorMemberId: "jerry",
        mode: { kind: "ids", threadIds: [thr3.threadId, thr4.threadId] },
        reason: "user",
      },
      mockPaseo,
    );
    expect(batchRes.ok).toBe(false);
    expect(batchRes.archivedThreadIds).toEqual([thr4.threadId]);
    expect(batchRes.failed).toEqual([
      expect.objectContaining({
        threadId: thr3.threadId,
        error: expect.stringMatching(/primary/i),
      }),
    ]);
    expect(botStore.getBot(teamBot.id)?.primaryAgentId).toBe(thr3.agentId);

    // Closed/archived dispatched worker targeting archived sourceThreadId thr4 MUST NOT cross-route to thr3
    const dspClosed = memoryStore.createBotDispatch({
      sourceBotId: teamBot.id,
      sourceThreadId: thr4.threadId,
      targetAgentId: "ag_worker_closed",
      workspaceId: "ws_closed",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Do work from thr4",
    });
    const sentCountBeforeClose = sentMessages.length;
    await runtime.handleDispatchedAgentClosedOrArchived("ag_worker_closed", mockPaseo);
    expect(sentMessages).toHaveLength(sentCountBeforeClose);
    expect(
      memoryStore
        .listTriggerRuns(teamBot.id, 20)
        .some((r) => r.triggerId === `dispatch:${dspClosed.dispatchId}` && r.status === "failed"),
    ).toBe(true);

    // Successful dispatch callbacks settle trigger run immediately to completed (not stuck at queued)
    // and attach a readable overflow pointer when summary exceeds dispatchCallbackSummary (1200 chars).
    const dspDone = memoryStore.createBotDispatch({
      sourceBotId: teamBot.id,
      sourceThreadId: thr3.threadId,
      targetAgentId: "ag_worker_done_overflow",
      workspaceId: "ws_done",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Long summary work",
    });
    const longBody = `HEADER\n${"x".repeat(1600)}\nTAIL_TOKEN=ghp_1234567890abcdef`;
    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_worker_done_overflow",
      dispatchId: dspDone.dispatchId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultSummary: longBody,
      paseo: mockPaseo,
    });
    const doneRun = memoryStore
      .listTriggerRuns(teamBot.id, 20)
      .find((r) => r.triggerId === `dispatch:${dspDone.dispatchId}`);
    expect(doneRun?.status).toBe("completed");
    const doneTracking = memoryStore.getTriggerRunTracking(doneRun!.runId);
    expect(doneTracking?.settlementStatus).toBe("completed");
    expect(doneTracking?.settledAt).not.toBeNull();
    const sentCallback = sentMessages.find((m) => m.text.includes(dspDone.dispatchId));
    expect(sentCallback).toBeDefined();
    expect(sentCallback!.text).toContain("result-overflow/");
    const summaryPart = sentCallback!.text.split("Summary:\n")[1] ?? "";
    expect(summaryPart.length).toBeLessThanOrEqual(1200);
    const { readResultOverflow, resolveResultOverflowDir } =
      await import("../server/result-overflow-store.js");
    const recovered = readResultOverflow(
      resolveResultOverflowDir(botStore.botsRootDir),
      summaryPart,
    );
    expect(recovered).not.toBeNull();
    expect(recovered).toContain("HEADER");
    expect(recovered).not.toContain("ghp_1234567890abcdef");

    const dspClosedOk = memoryStore.createBotDispatch({
      sourceBotId: teamBot.id,
      sourceThreadId: thr3.threadId,
      targetAgentId: "ag_worker_closed_ok",
      workspaceId: "ws_closed_ok",
      action: "create",
      notifyOnComplete: true,
      promptPreview: "Closed after active thread",
    });
    await runtime.handleDispatchedAgentClosedOrArchived("ag_worker_closed_ok", mockPaseo);
    const closedOkRun = memoryStore
      .listTriggerRuns(teamBot.id, 20)
      .find((r) => r.triggerId === `dispatch:${dspClosedOk.dispatchId}`);
    expect(closedOkRun?.status).toBe("completed");
    const closedOkTracking = memoryStore.getTriggerRunTracking(closedOkRun!.runId);
    expect(closedOkTracking?.settlementStatus).toBe("completed");
    expect(closedOkTracking?.settledAt).not.toBeNull();

    // Artificially archive thr3 -> batchArchiveThreads leaves 0 primary (no fallback promotion to thr5) and clears primaryAgentId
    const thr6 = (
      await runtime.createThread(
        { botId: teamBot.id, actorMemberId: "jerry", title: "Human 6" },
        mockPaseo,
      )
    ).thread;
    memoryStore.setThreadArchived(thr3.threadId, true, "user");
    const batchFallbackRes = await runtime.batchArchiveThreads(
      {
        botId: teamBot.id,
        actorMemberId: "jerry",
        mode: { kind: "ids", threadIds: [thr6.threadId] },
        reason: "user",
      },
      mockPaseo,
    );
    expect(batchFallbackRes.archivedThreadIds).toEqual([thr6.threadId]);
    expect(memoryStore.getThread(thr5.threadId)?.isPrimary).toBe(false);
    expect(botStore.getBot(teamBot.id)?.primaryAgentId).toBeNull();
  });

  it("supports 0-primary persistence, primary-unset on any thread kind, dedicated triggers when schedule/event thread is primary, and fail-closed primary-mode triggers", async () => {
    let seq = 0;
    const sentMessages: Array<{ agentId: string; text: string }> = [];
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          seq += 1;
          return { id: `ag_unbind_${seq}` };
        },
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: (agentId: string) => ({
          send: async (text: string) => {
            sentMessages.push({ agentId, text });
          },
          setTitle: async () => {},
          refresh: async () => ({ agent: { id: agentId, status: "idle", archivedAt: null } }),
          reload: async () => {},
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const scheduleItem = {
      id: "sched_unbind_1",
      name: "Unbind Check",
      kind: "interval" as const,
      intervalMinutes: 30,
      threadMode: "dedicated" as const,
      enabled: true,
      prompt: "Check status",
    };
    const eventSub = {
      id: "evt_unbind_1",
      eventKind: "turn.failed" as const,
      promptTemplate: "Analyze failure: {{summary}}",
      threadMode: "dedicated" as const,
      enabled: true,
    };

    const created = await runtime.createBot(
      {
        id: "unbind-bot",
        name: "Unbind Bot",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
        schedules: [scheduleItem],
        eventSubscriptions: [eventSub],
      },
      mockPaseo,
    );
    const initialThr = memoryStore.listThreads(created.summary.bot.id)[0]!;
    expect(initialThr.isPrimary).toBe(true);

    // 1. Unset initial primary -> 0 primary persists across reopening BotMemoryStore & BotStore
    const unsetRes = await runtime.updateThread(
      {
        botId: "unbind-bot",
        threadId: initialThr.threadId,
        actorMemberId: "jerry",
        setPrimary: false,
      },
      mockPaseo,
    );
    expect(unsetRes.thread.isPrimary).toBe(false);
    expect(unsetRes.activeThreads.some((t) => t.isPrimary)).toBe(false);
    expect(botStore.getBot("unbind-bot")?.primaryAgentId).toBeNull();

    // Creating a new thread when 0 primary exists does NOT force isPrimary=true
    const secondary = await runtime.createThread(
      { botId: "unbind-bot", actorMemberId: "jerry", title: "Secondary Topic" },
      mockPaseo,
    );
    expect(secondary.thread.isPrimary).toBe(false);
    expect(botStore.getBot("unbind-bot")?.primaryAgentId).toBeNull();

    // Reopen stores to confirm 0 primary persists on disk
    memoryStore.close();
    const reopenedSecretStore = new SecretStore({ dataDir: tmpDir });
    const reopenedBotStore = new BotStore({ dataDir: tmpDir });
    const reopenedMemory = new BotMemoryStore(reopenedBotStore);
    try {
      expect(reopenedBotStore.getBot("unbind-bot")?.primaryAgentId).toBeNull();
      expect(reopenedMemory.listThreads("unbind-bot").some((t) => t.isPrimary)).toBe(false);
    } finally {
      reopenedMemory.close();
    }
    const mem2 = new BotMemoryStore(reopenedBotStore);
    const rt2 = new BotRuntime({
      botStore: reopenedBotStore,
      memoryStore: mem2,
      secretStore: reopenedSecretStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@example.com", teams: ["core"], enabled: true },
      ],
    });
    try {
      const botLive = reopenedBotStore.getBot("unbind-bot")!;

      // 2. threadMode === "primary" with 0 primary fails closed across schedule, event, manual, and sendAutomatedMessage
      const countBeforeFailClosed = mem2.listThreads(botLive.id).length;
      await expect(
        rt2.resolveScheduleTargetThread(
          botLive,
          { ...scheduleItem, threadMode: "primary" },
          mockPaseo,
        ),
      ).rejects.toThrow(/primary.*dedicated|dedicated.*primary/i);
      await expect(
        rt2.resolveEventTargetThread(botLive, { ...eventSub, threadMode: "primary" }, mockPaseo),
      ).rejects.toThrow(/primary.*dedicated|dedicated.*primary/i);
      await expect(
        rt2.resolveManualRunTargetThread(
          botLive,
          { ...scheduleItem, threadMode: "primary" },
          "jerry",
          mockPaseo,
        ),
      ).rejects.toThrow(/primary.*dedicated|dedicated.*primary/i);
      await expect(
        rt2.resolveManualRunTargetThread(botLive, null, "jerry", mockPaseo, {
          threadMode: "primary",
        }),
      ).rejects.toThrow(/primary.*dedicated|dedicated.*primary/i);
      await expect(
        rt2.sendAutomatedMessage(botLive.id, "Hello", mockPaseo, {
          schedule: { ...scheduleItem, threadMode: "primary" },
        }),
      ).rejects.toThrow(/primary.*dedicated|dedicated.*primary/i);
      expect(mem2.listThreads(botLive.id)).toHaveLength(countBeforeFailClosed);
      expect(sentMessages).toHaveLength(0);

      // 3. Set dedicated schedule thread (thr_sched_*) and event thread (thr_evt_*) as primary -> dedicated triggers still succeed!
      const schedDedicated = await rt2.ensureDedicatedScheduleThread(
        botLive,
        scheduleItem,
        mockPaseo,
      );
      expect(schedDedicated.threadId.startsWith("thr_sched_")).toBe(true);
      await rt2.updateThread(
        {
          botId: botLive.id,
          threadId: schedDedicated.threadId,
          actorMemberId: "jerry",
          setPrimary: true,
        },
        mockPaseo,
      );
      const schedTarget = await rt2.resolveScheduleTargetThread(
        reopenedBotStore.getBot(botLive.id)!,
        scheduleItem,
        mockPaseo,
      );
      expect(schedTarget.delivery).toBe("dedicated");
      expect(schedTarget.thread.threadId).toBe(schedDedicated.threadId);
      expect(schedTarget.thread.isPrimary).toBe(true);

      const manualDedTarget = await rt2.resolveManualRunTargetThread(
        reopenedBotStore.getBot(botLive.id)!,
        scheduleItem,
        "jerry",
        mockPaseo,
      );
      expect(manualDedTarget.delivery).toBe("dedicated");
      expect(manualDedTarget.thread.threadId).toBe(schedDedicated.threadId);

      const autoSent = await rt2.sendAutomatedMessage(botLive.id, "Run dedicated", mockPaseo, {
        schedule: scheduleItem,
      });
      expect(autoSent.delivery).toBe("dedicated");
      expect(autoSent.threadId).toBe(schedDedicated.threadId);

      const evtDedicated = await rt2.ensureDedicatedEventThread(botLive, eventSub, mockPaseo);
      expect(evtDedicated.threadId.startsWith("thr_evt_")).toBe(true);
      await rt2.updateThread(
        {
          botId: botLive.id,
          threadId: evtDedicated.threadId,
          actorMemberId: "jerry",
          setPrimary: true,
        },
        mockPaseo,
      );
      const evtTarget = await rt2.resolveEventTargetThread(
        reopenedBotStore.getBot(botLive.id)!,
        eventSub,
        mockPaseo,
      );
      expect(evtTarget.delivery).toBe("dedicated");
      expect(evtTarget.thread.threadId).toBe(evtDedicated.threadId);
      expect(evtTarget.thread.isPrimary).toBe(true);

      // 4. Unset event primary back to 0 primary; sendMessage without threadId does not promote any thread to primary
      await rt2.updateThread(
        {
          botId: botLive.id,
          threadId: evtDedicated.threadId,
          actorMemberId: "jerry",
          setPrimary: false,
        },
        mockPaseo,
      );
      const msgRes = await rt2.sendMessage(
        { botId: botLive.id, actorMemberId: "jerry", text: "Ping with 0 primary" },
        mockPaseo,
      );
      expect(mem2.getThread(msgRes.threadId)?.kind).toBe("human");
      expect(mem2.getThread(msgRes.threadId)?.isPrimary).toBe(false);
      expect(reopenedBotStore.getBot(botLive.id)?.primaryAgentId).toBeNull();
    } finally {
      mem2.close();
    }
  });

  it("rejects invalid schedule timezone values in createBot and updateBot without mutating store", async () => {
    const mockPaseo = {
      providers: { snapshot: async () => ({ providers: [] }) },
      workspaces: { list: async () => ({ entries: [] }) },
      agents: { create: async () => ({ id: "ag_tz_unused" }) },
    } as unknown as PluginHookContext["paseo"];

    for (const badTz of ["Mars/Olympus", ""]) {
      await expect(
        runtime.createBot(
          {
            id: "bad-tz-create",
            name: "Bad TZ",
            templateId: "ops",
            scope: "team",
            actorMemberId: "jerry",
            schedules: [
              {
                id: "s1",
                name: "S1",
                kind: "cron",
                intervalMinutes: 60,
                cronExpr: "0 9 * * *",
                timezone: badTz,
                prompt: "Check",
                enabled: true,
              },
            ],
          },
          mockPaseo,
        ),
      ).rejects.toThrow(/Invalid IANA timezone/);
      expect(botStore.getBot("bad-tz-create")).toBeNull();
    }

    await runtime.createBot(
      {
        id: "valid-tz-bot",
        name: "Valid TZ",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "s1",
            name: "S1",
            kind: "cron",
            intervalMinutes: 60,
            cronExpr: "0 9 * * *",
            timezone: "Asia/Shanghai",
            prompt: "Original",
            enabled: true,
          },
        ],
      },
      mockPaseo,
    );

    for (const badTz of ["Mars/Olympus", ""]) {
      await expect(
        runtime.updateBot(
          {
            botId: "valid-tz-bot",
            actorMemberId: "jerry",
            schedules: [
              {
                id: "s1",
                name: "S1",
                kind: "cron",
                intervalMinutes: 60,
                cronExpr: "0 9 * * *",
                timezone: badTz,
                prompt: "Mutated",
                enabled: true,
              },
            ],
          },
          mockPaseo,
        ),
      ).rejects.toThrow(/Invalid IANA timezone/);
      expect(botStore.getBot("valid-tz-bot")?.schedules[0]?.timezone).toBe("Asia/Shanghai");
      expect(botStore.getBot("valid-tz-bot")?.schedules[0]?.prompt).toBe("Original");
    }
  });

  it("isolates delegation threads by taskId/threadMode, removes title fallback, blocks reviving deleted auto_stale agents, and coalesces concurrent creation", async () => {
    let seq = 0;
    let createCalls = 0;
    const deletedAgents = new Set<string>();
    const archivedAgents = new Set<string>();
    const onRefreshHooks = new Map<string, () => void>();
    let gatePromise: Promise<void> | null = null;
    let releaseGate: (() => void) | null = null;
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          createCalls += 1;
          if (gatePromise) {
            await gatePromise;
          }
          seq += 1;
          return { id: `ag_iso_${seq}` };
        },
        list: async () => ({ entries: [] }),
        ref: (agentId: string) => ({
          send: async () => {},
          setTitle: async () => {},
          refresh: async () => {
            const hook = onRefreshHooks.get(agentId);
            if (hook) {
              onRefreshHooks.delete(agentId);
              hook();
            }
            if (deletedAgents.has(agentId)) {
              return { agent: null };
            }
            return {
              agent: {
                archivedAt: archivedAgents.has(agentId) ? "2026-12-16T00:00:00.000Z" : null,
              },
            };
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const created = await runtime.createBot(
      {
        id: "iso-ops",
        name: "Iso Ops",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      mockPaseo,
    );
    const bot = created.summary.bot;

    // 1. Title fallback removed: two different callers with identical title & taskSummary get distinct threads
    const tCallerA = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_caller_a",
      callerTitle: "Plan Gate Worker",
      taskSummary: "Plan Gate: Implementation Plan Approval",
      actorMemberId: "jerry",
      threadMode: "reuse_caller",
      paseo: mockPaseo,
    });
    const tCallerB = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_caller_b",
      callerTitle: "Plan Gate Worker",
      taskSummary: "Plan Gate: Implementation Plan Approval",
      actorMemberId: "jerry",
      threadMode: "reuse_caller",
      paseo: mockPaseo,
    });
    expect(tCallerA.title).toBe(tCallerB.title);
    expect(tCallerA.threadId).not.toBe(tCallerB.threadId);
    expect(tCallerA.threadId).toBe(computeDelegationThreadId(bot.id, "ag_caller_a"));
    expect(tCallerB.threadId).toBe(computeDelegationThreadId(bot.id, "ag_caller_b"));

    // 2. per_task requires non-empty taskId (fail-closed)
    await expect(
      runtime.ensureDelegationThread({
        bot,
        callerAgentId: "ag_caller_a",
        threadMode: "per_task",
        taskId: "   ",
        paseo: mockPaseo,
      }),
    ).rejects.toThrow(/requires a non-empty taskId/i);

    // 3. per_task deterministic ID, 7d auto_stale sweep, and revival on same taskId
    const tTask1 = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_bot_cto",
      callerTitle: "CTO Bot",
      taskSummary: "Audit nginx config",
      actorMemberId: "jerry",
      threadMode: "per_task",
      taskId: "tsk_0011223344556677",
      paseo: mockPaseo,
    });
    expect(tTask1.threadId).toBe(computeTaskDelegationThreadId(bot.id, "tsk_0011223344556677"));
    expect(tTask1.sourceAgentRef).toBe("m4:ag_bot_cto|task:tsk_0011223344556677");

    // Same taskId from another caller reuses the same task thread
    const tTask1Again = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_bot_other",
      callerTitle: "Other Bot",
      taskSummary: "Follow up nginx",
      actorMemberId: "jerry",
      threadMode: "per_task",
      taskId: "tsk_0011223344556677",
      paseo: mockPaseo,
    });
    expect(tTask1Again.threadId).toBe(tTask1.threadId);

    const nowMs = Date.parse("2026-12-19T12:00:00.000Z");
    const eightDaysAgo = new Date(nowMs - 8 * 24 * 60 * 60 * 1000).toISOString();
    memoryStore.touchThreadActivity(tTask1.threadId, eightDaysAgo);
    memoryStore.setThreadDelegationSettled(tTask1.threadId, eightDaysAgo);

    const swept = await runtime.sweepStaleDelegationThreads(mockPaseo, nowMs);
    expect(swept.archivedThreadIds).toContain(tTask1.threadId);
    expect(memoryStore.getThread(tTask1.threadId)?.archivedReason).toBe("auto_stale");

    const revivedTask1 = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_bot_cto",
      callerTitle: "CTO Bot",
      taskSummary: "Revive nginx audit",
      actorMemberId: "jerry",
      threadMode: "per_task",
      taskId: "tsk_0011223344556677",
      paseo: mockPaseo,
    });
    expect(revivedTask1.threadId).toBe(tTask1.threadId);
    expect(revivedTask1.archivedAt).toBeNull();
    expect(revivedTask1.delegationSettledAt).toBeNull();

    // 4. auto_stale with deleted underlying Paseo agent must NOT revive dead agent; marks paseo_archived & spawns replacement
    memoryStore.touchThreadActivity(tTask1.threadId, eightDaysAgo);
    memoryStore.setThreadDelegationSettled(tTask1.threadId, eightDaysAgo);
    await runtime.sweepStaleDelegationThreads(mockPaseo, nowMs);
    expect(memoryStore.getThread(tTask1.threadId)?.archivedReason).toBe("auto_stale");
    deletedAgents.add(tTask1.agentId);

    const replacedDeleted = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_bot_cto",
      callerTitle: "CTO Bot",
      taskSummary: "Re-run after deleted agent",
      actorMemberId: "jerry",
      threadMode: "per_task",
      taskId: "tsk_0011223344556677",
      paseo: mockPaseo,
    });
    expect(replacedDeleted.threadId).not.toBe(tTask1.threadId);
    expect(replacedDeleted.threadId.startsWith("thr_del_tsk_")).toBe(true);
    expect(memoryStore.getThread(tTask1.threadId)?.archivedReason).toBe("paseo_archived");

    // 5. User-archived per_task thread spawns replacement thr_del_tsk_<rand> reused by subsequent same-taskId calls
    const tTask2 = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_bot_cto",
      callerTitle: "CTO Bot",
      taskSummary: "User archived test",
      actorMemberId: "jerry",
      threadMode: "per_task",
      taskId: "tsk_aabbccddeeff0011",
      paseo: mockPaseo,
    });
    memoryStore.archiveThreadWithPrimaryFallback({
      botId: bot.id,
      threadId: tTask2.threadId,
      reason: "user",
    });
    const tTask2Replaced = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_bot_cto",
      callerTitle: "CTO Bot",
      taskSummary: "Retry after user archive",
      actorMemberId: "jerry",
      threadMode: "per_task",
      taskId: "tsk_aabbccddeeff0011",
      paseo: mockPaseo,
    });
    expect(tTask2Replaced.threadId).not.toBe(tTask2.threadId);
    expect(tTask2Replaced.threadId.startsWith("thr_del_tsk_")).toBe(true);
    const tTask2Reused = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_bot_third",
      callerTitle: "Third Bot",
      taskSummary: "Follow up on replacement",
      actorMemberId: "jerry",
      threadMode: "per_task",
      taskId: "tsk_aabbccddeeff0011",
      paseo: mockPaseo,
    });
    expect(tTask2Reused.threadId).toBe(tTask2Replaced.threadId);

    // 6. new_thread spawns unique thr_del_<12hex> each time; reuse_caller never matches per_task or new_thread
    const tNew1 = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_fresh_caller",
      callerTitle: "Fresh",
      taskSummary: "Run 1",
      actorMemberId: "jerry",
      threadMode: "new_thread",
      paseo: mockPaseo,
    });
    const tNew2 = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_fresh_caller",
      callerTitle: "Fresh",
      taskSummary: "Run 2",
      actorMemberId: "jerry",
      threadMode: "new_thread",
      paseo: mockPaseo,
    });
    expect(tNew1.threadId).not.toBe(tNew2.threadId);
    expect(tNew1.sourceAgentRef).toBe("m4:ag_fresh_caller|new");
    expect(tNew1.threadId.startsWith("thr_del_tsk_")).toBe(false);
    expect(tNew2.threadId.startsWith("thr_del_tsk_")).toBe(false);
    await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_fresh_caller",
      callerTitle: "Fresh",
      taskSummary: "Task bound",
      actorMemberId: "jerry",
      threadMode: "per_task",
      taskId: "tsk_9988776655443322",
      paseo: mockPaseo,
    });
    const tFreshReuse = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_fresh_caller",
      callerTitle: "Fresh",
      taskSummary: "Caller reuse",
      actorMemberId: "jerry",
      threadMode: "reuse_caller",
      paseo: mockPaseo,
    });
    expect(tFreshReuse.threadId).toBe(computeDelegationThreadId(bot.id, "ag_fresh_caller"));
    expect(tFreshReuse.threadId).not.toBe(tNew1.threadId);
    expect(tFreshReuse.threadId).not.toBe(tNew2.threadId);

    // 7. inFlightDelegationThreadById coalesces concurrent first-time creation for the same deterministic key
    createCalls = 0;
    gatePromise = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const p1 = runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_race_caller",
      callerTitle: "Race",
      taskSummary: "Concurrent A",
      actorMemberId: "jerry",
      threadMode: "per_task",
      taskId: "tsk_deadbeefcafebabe",
      paseo: mockPaseo,
    });
    const p2 = runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_race_caller",
      callerTitle: "Race",
      taskSummary: "Concurrent B",
      actorMemberId: "jerry",
      threadMode: "per_task",
      taskId: "tsk_deadbeefcafebabe",
      paseo: mockPaseo,
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(createCalls).toBe(1);
    releaseGate!();
    gatePromise = null;
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(createCalls).toBe(1);
    expect(r1.threadId).toBe(r2.threadId);
    expect(r1.agentId).toBe(r2.agentId);

    // 8. auto_stale with refreshState.archivedAt set must NOT revive archived agent; marks paseo_archived & spawns replacement
    const tArchived = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_bot_cto",
      callerTitle: "CTO Bot",
      taskSummary: "Archived agent check",
      actorMemberId: "jerry",
      threadMode: "per_task",
      taskId: "tsk_arch112233445566",
      paseo: mockPaseo,
    });
    memoryStore.touchThreadActivity(tArchived.threadId, eightDaysAgo);
    memoryStore.setThreadDelegationSettled(tArchived.threadId, eightDaysAgo);
    await runtime.sweepStaleDelegationThreads(mockPaseo, nowMs);
    expect(memoryStore.getThread(tArchived.threadId)?.archivedReason).toBe("auto_stale");
    archivedAgents.add(tArchived.agentId);

    const replacedArchived = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_bot_cto",
      callerTitle: "CTO Bot",
      taskSummary: "Re-run after host archive",
      actorMemberId: "jerry",
      threadMode: "per_task",
      taskId: "tsk_arch112233445566",
      paseo: mockPaseo,
    });
    expect(replacedArchived.threadId).not.toBe(tArchived.threadId);
    expect(replacedArchived.threadId.startsWith("thr_del_tsk_")).toBe(true);
    expect(memoryStore.getThread(tArchived.threadId)?.archivedReason).toBe("paseo_archived");

    // 9. Concurrent manual restore during auto_stale refresh() returns restored original thread without creating a duplicate
    const tRestoreRace = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_bot_cto",
      callerTitle: "CTO Bot",
      taskSummary: "Manual restore race",
      actorMemberId: "jerry",
      threadMode: "per_task",
      taskId: "tsk_rest112233445566",
      paseo: mockPaseo,
    });
    memoryStore.touchThreadActivity(tRestoreRace.threadId, eightDaysAgo);
    memoryStore.setThreadDelegationSettled(tRestoreRace.threadId, eightDaysAgo);
    await runtime.sweepStaleDelegationThreads(mockPaseo, nowMs);
    expect(memoryStore.getThread(tRestoreRace.threadId)?.archivedReason).toBe("auto_stale");
    onRefreshHooks.set(tRestoreRace.agentId, () => {
      memoryStore.setThreadArchived(tRestoreRace.threadId, false, "user");
      memoryStore.setThreadDelegationSettled(tRestoreRace.threadId, eightDaysAgo);
    });
    createCalls = 0;

    const restoredRaceResult = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_bot_cto",
      callerTitle: "CTO Bot",
      taskSummary: "Resume manually restored thread",
      actorMemberId: "jerry",
      threadMode: "per_task",
      taskId: "tsk_rest112233445566",
      paseo: mockPaseo,
    });
    expect(createCalls).toBe(0);
    expect(restoredRaceResult.threadId).toBe(tRestoreRace.threadId);
    expect(restoredRaceResult.archivedAt).toBeNull();
    expect(restoredRaceResult.delegationSettledAt).toBeNull();
  });

  it("L1 & L4: manual restore reuses reopenThreadIfSoftArchived probe safety and readBrain/listBots enforce dual-track privacy redaction", async () => {
    const ts = "2026-12-18T10:00:00.000Z";
    let agentSeq = 0;
    const mockPaseo = {
      agents: {
        create: async () => ({ id: `ag_l4_${++agentSeq}` }),
        list: async () => ({ entries: [] }),
      },
    } as unknown as PluginHookContext["paseo"];
    const teamBot = (
      await runtime.createBot(
        {
          id: "l4-team-bot",
          name: "L4 Team Bot",
          templateId: "ops",
          scope: "team",
          actorMemberId: "alice",
        },
        mockPaseo,
      )
    ).summary.bot;
    const bobPrivBot = (
      await runtime.createBot(
        {
          id: "l4-bob-priv",
          name: "Bob Secret Bot",
          templateId: "ops",
          scope: "personal",
          actorMemberId: "bob",
        },
        mockPaseo,
      )
    ).summary.bot;

    memoryStore.upsertThread({
      threadId: "thr_l1_soft",
      botId: teamBot.id,
      agentId: "ag_l1_soft",
      title: "Soft Archived L1",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
      archivedAt: ts,
      archivedReason: "tasks_completed",
    });

    // H2: real BotRuntime probeOnly check probes read-only without reopening or promoting
    const alivePaseo = {
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { id: "ag_l1_soft", archivedAt: null } }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    const probeRes = await runtime.reopenThreadIfSoftArchived({
      threadIds: ["thr_l1_soft"],
      expectedBotId: teamBot.id,
      allowedReasons: ["tasks_completed", "user", "auto_stale"],
      mode: "explicit",
      probeOnly: true,
      paseo: alivePaseo,
    });
    expect(probeRes.reopenedThreadIds).toEqual([]);
    expect(memoryStore.getThread("thr_l1_soft")?.archivedAt).toBeTruthy();

    // R2-M1: skipProbe: true reopens soft-archived thread without calling refresh(), while still refusing paseo_archived
    let skipRefreshCalls = 0;
    const throwingRefreshPaseo = {
      agents: {
        ref: () => ({
          refresh: async () => {
            skipRefreshCalls += 1;
            throw new Error("should not be called when skipProbe is true");
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    const skipRes = await runtime.reopenThreadIfSoftArchived({
      threadIds: ["thr_l1_soft"],
      expectedBotId: teamBot.id,
      allowedReasons: ["tasks_completed", "user", "auto_stale"],
      mode: "explicit",
      skipProbe: true,
      paseo: throwingRefreshPaseo,
    });
    expect(skipRefreshCalls).toBe(0);
    expect(skipRes.reopenedThreadIds).toEqual(["thr_l1_soft"]);
    expect(memoryStore.getThread("thr_l1_soft")?.archivedAt).toBeNull();

    memoryStore.setThreadArchived("thr_l1_soft", true, "paseo_archived", ts);
    await expect(
      runtime.reopenThreadIfSoftArchived({
        threadIds: ["thr_l1_soft"],
        expectedBotId: teamBot.id,
        allowedReasons: ["tasks_completed", "user", "auto_stale"],
        mode: "explicit",
        skipProbe: true,
        paseo: throwingRefreshPaseo,
      }),
    ).rejects.toThrow(/paseo agent was archived/i);
    expect(skipRefreshCalls).toBe(0);
    memoryStore.setThreadArchived("thr_l1_soft", true, "tasks_completed", ts);

    // L1: transient error leaves archivedReason intact & throws retryably
    const transientPaseo = {
      agents: {
        ref: () => ({
          refresh: async () => {
            throw new Error("socket hang up");
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    await expect(
      runtime.updateThread(
        { botId: teamBot.id, threadId: "thr_l1_soft", archived: false, actorMemberId: "alice" },
        transientPaseo,
      ),
    ).rejects.toThrow(/retry/i);
    expect(memoryStore.getThread("thr_l1_soft")?.archivedReason).toBe("tasks_completed");

    // L1: confirmed deleted agent marks paseo_archived & refuses restore
    const deadPaseo = {
      agents: {
        ref: () => ({
          refresh: async () => null,
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    await expect(
      runtime.updateThread(
        { botId: teamBot.id, threadId: "thr_l1_soft", archived: false, actorMemberId: "alice" },
        deadPaseo,
      ),
    ).rejects.toThrow(/archived/i);
    expect(memoryStore.getThread("thr_l1_soft")?.archivedReason).toBe("paseo_archived");

    // L4: team bot thread has 1 done visible team task + 1 active invisible private child + 1 direct invisible private task
    memoryStore.upsertThread({
      threadId: "thr_l4_dual",
      botId: teamBot.id,
      agentId: "ag_l4_dual",
      title: "Dual Track Thread",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    const teamDone = memoryStore.createTask({
      title: "Visible Team Done Task",
      status: "done",
      ownerBotId: teamBot.id,
      requesterKind: "member",
      requesterId: "alice",
      sourceThreadId: "thr_l4_dual",
      eventActorKind: "member",
      eventActorId: "alice",
    });
    const secretChild = memoryStore.createTask({
      parentTaskId: teamDone.taskId,
      title: "Top Secret Private Subtask",
      status: "in_progress",
      ownerBotId: bobPrivBot.id,
      requesterKind: "member",
      requesterId: "bob",
      eventActorKind: "member",
      eventActorId: "bob",
    });
    const secretDirect = memoryStore.createTask({
      title: "Top Secret Direct Private Task",
      status: "done",
      ownerBotId: bobPrivBot.id,
      requesterKind: "member",
      requesterId: "bob",
      sourceThreadId: "thr_l4_dual",
      eventActorKind: "member",
      eventActorId: "bob",
    });

    const aliceBrain = runtime.readBrain({ botId: teamBot.id, actorMemberId: "alice" });
    const aliceList = await runtime.listBots("alice", mockPaseo);
    const aliceBrainThr = aliceBrain.threads.find((t) => t.threadId === "thr_l4_dual")!;
    const aliceListThr = aliceList.bots
      .find((b) => b.bot.id === teamBot.id)!
      .threads.find((t) => t.threadId === "thr_l4_dual")!;

    for (const thr of [aliceBrainThr, aliceListThr]) {
      expect(thr.taskSummary?.activeCount).toBeGreaterThan(0);
      expect(thr.taskSummary?.allTasksTerminal).toBe(false);
      expect(thr.taskSummary?.readyToArchive).toBe(false);
      expect(thr.taskSummary?.directTasks.map((d) => d.taskId)).toEqual([teamDone.taskId]);
    }
    const aliceJson = JSON.stringify({ aliceBrain, aliceList });
    expect(aliceJson).not.toContain(secretChild.taskId);
    expect(aliceJson).not.toContain("Top Secret Private Subtask");
    expect(aliceJson).not.toContain(secretDirect.taskId);
    expect(aliceJson).not.toContain("Top Secret Direct Private Task");
    expect(aliceJson).not.toContain("Bob Secret Bot");

    // Owner Bob sees his own private direct task
    const bobBrain = runtime.readBrain({ botId: teamBot.id, actorMemberId: "bob" });
    const bobThr = bobBrain.threads.find((t) => t.threadId === "thr_l4_dual")!;
    expect(bobThr.taskSummary?.directTasks.map((d) => d.taskId)).toEqual(
      expect.arrayContaining([teamDone.taskId, secretDirect.taskId]),
    );
  });

  it("persists hidden, coerces primary personal bots to visible, and preserves hidden bots in listBots, task counts, and getBotInbox", async () => {
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
        { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
      ],
    });
    const rtWithTasks = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      botTaskService: taskService,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
        { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
      ],
    });

    let seq = 0;
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => ({ id: `ag_hid_${++seq}` }),
        list: async () => ({
          entries: [
            {
              id: "ag_hid_1",
              status: "idle",
              pendingPermissions: [{ id: "perm_1", kind: "tool", name: "Bash" }],
              archivedAt: null,
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: () => ({
          send: async () => {},
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const createdHidden = await rtWithTasks.createBot(
      {
        id: "harness-bg",
        name: "Harness Curator BG",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        hidden: true,
      },
      mockPaseo,
    );
    expect(createdHidden.summary.bot.hidden).toBe(true);
    expect(isBotFrontstageVisible(createdHidden.summary)).toBe(false);

    // Update omitting hidden preserves true
    const renamed = await rtWithTasks.updateBot(
      { botId: "harness-bg", actorMemberId: "jerry", name: "Harness Curator BG v2" },
      mockPaseo,
    );
    expect(renamed.summary.bot.hidden).toBe(true);

    // Explicit update hidden=false then true
    const unhidden = await rtWithTasks.updateBot(
      { botId: "harness-bg", actorMemberId: "jerry", hidden: false },
      mockPaseo,
    );
    expect(unhidden.summary.bot.hidden).toBe(false);
    expect(isBotFrontstageVisible(unhidden.summary)).toBe(true);

    const rehidden = await rtWithTasks.updateBot(
      { botId: "harness-bg", actorMemberId: "jerry", hidden: true },
      mockPaseo,
    );
    expect(rehidden.summary.bot.hidden).toBe(true);

    // Primary personal bot cannot be hidden on create, update, or claim
    const primaryAttempt = await rtWithTasks.createBot(
      {
        id: "jerry-chief-bg",
        name: "Chief",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
        isPrimaryPersonalBot: true,
        hidden: true,
      },
      mockPaseo,
    );
    expect(primaryAttempt.summary.bot.isPrimaryPersonalBot).toBe(true);
    expect(primaryAttempt.summary.bot.hidden).toBe(false);

    const primaryUpdated = await rtWithTasks.updateBot(
      { botId: "jerry-chief-bg", actorMemberId: "jerry", hidden: true },
      mockPaseo,
    );
    expect(primaryUpdated.summary.bot.hidden).toBe(false);

    const hiddenPersonal = await rtWithTasks.createBot(
      {
        id: "jerry-secret-bg",
        name: "Secret BG",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
        hidden: true,
      },
      mockPaseo,
    );
    expect(hiddenPersonal.summary.bot.hidden).toBe(true);

    const claimed = await rtWithTasks.ensurePrimaryBot(
      { actorMemberId: "jerry", claimBotId: "jerry-secret-bg", createIfMissing: false },
      mockPaseo,
    );
    expect(claimed.summary?.bot.isPrimaryPersonalBot).toBe(true);
    expect(claimed.summary?.bot.hidden).toBe(false);

    // Seed active task + pending evolution proposal on hidden bot
    memoryStore.createTask({
      title: "Curator nightly audit",
      status: "in_progress",
      ownerBotId: "harness-bg",
      requesterKind: "member",
      requesterId: "jerry",
      eventActorKind: "member",
      eventActorId: "jerry",
    });
    memoryStore.createEvolutionProposal({
      proposalId: "evo_bg_1",
      botId: "harness-bg",
      target: "soul",
      skillId: null,
      title: "Tighten audit checklist",
      rationale: "Reduce duplicate findings",
      proposedMarkdown: "# Soul\nTightened checklist.",
      createdAt: new Date().toISOString(),
    });

    // listBots retains hidden bot and populates task counts
    const listed = await rtWithTasks.listBots("alice", mockPaseo);
    const hiddenInList = listed.bots.find((b) => b.bot.id === "harness-bg");
    expect(hiddenInList).toBeDefined();
    expect(hiddenInList?.bot.hidden).toBe(true);
    expect(hiddenInList?.activeTaskCount).toBe(1);

    const partitioned = partitionBotsByVisibility(listed.bots);
    expect(partitioned.hidden.map((b) => b.bot.id)).toContain("harness-bg");
    expect(partitioned.visible.map((b) => b.bot.id)).not.toContain("harness-bg");

    // Task summary counts map includes hidden bot
    const countsMap = await taskService.getBotTaskSummaryCountsMap(["harness-bg"], mockPaseo);
    expect(countsMap.get("harness-bg")?.activeTaskCount).toBe(1);

    // getBotInbox includes hidden bot's pendingEvolution and waiting_permission/needsInput
    const inbox = await rtWithTasks.getBotInbox(
      { actorMemberId: "alice", sinceHours: 24 },
      mockPaseo,
    );
    expect(inbox.pendingEvolution.some((p) => p.botId === "harness-bg")).toBe(true);
    expect(inbox.needsInput.some((n) => n.botId === "harness-bg")).toBe(true);
  });

  it("lists pending evolution proposals cross-bot with live currentMarkdown, riskTier sorting, and atomic knowledge-only batch accept", async () => {
    const mockPaseo = {
      agents: {
        create: async () => ({ id: "ag_evo_unused" }),
        list: async () => ({ entries: [] }),
        ref: () => ({ send: async () => {}, refresh: async () => ({ agent: null }) }),
      },
    } as unknown as PluginHookContext["paseo"];

    const teamBot = (
      await runtime.createBot(
        {
          id: "team-evo",
          name: "Team Evo",
          templateId: "conductor",
          scope: "team",
          teamSlug: "core",
          actorMemberId: "jerry",
        },
        mockPaseo,
      )
    ).summary.bot;
    const privBot = (
      await runtime.createBot(
        {
          id: "bob-priv-evo",
          name: "Bob Private Evo",
          templateId: "ops",
          scope: "personal",
          actorMemberId: "bob",
        },
        mockPaseo,
      )
    ).summary.bot;

    botStore.writeSoul(teamBot.id, "# Live Soul v1");
    botStore.writeKnowledgeDoc(
      "bot",
      "knowledge/existing.md",
      "---\ntitle: Existing\nwhen_to_use: Always\n---\nold body\n",
      teamBot.id,
    );
    // Ensure AGENTS.md and USER.md are absent to verify live read returns "" (not default template)
    const agentsPath = path.join(botStore.resolveBotDir(teamBot.id), "AGENTS.md");
    if (fs.existsSync(agentsPath)) fs.unlinkSync(agentsPath);

    memoryStore.createEvolutionProposal({
      proposalId: "evo_soul_hi",
      botId: teamBot.id,
      target: "soul",
      skillId: null,
      title: "Soul Update",
      rationale: "Update role",
      proposedMarkdown: "# Live Soul v2",
      createdAt: "2026-12-21T03:00:00.000Z",
    });
    memoryStore.createEvolutionProposal({
      proposalId: "evo_agents_hi",
      botId: teamBot.id,
      target: "agents",
      skillId: null,
      title: "Agents Update",
      rationale: "Add gate",
      proposedMarkdown: "# Custom Agents",
      createdAt: "2026-12-21T04:00:00.000Z",
    });
    memoryStore.createEvolutionProposal({
      proposalId: "evo_user_hi",
      botId: teamBot.id,
      target: "user_override",
      skillId: null,
      title: "User Override Update",
      rationale: "Local override",
      proposedMarkdown: "# Local User Override",
      createdAt: "2026-12-21T02:00:00.000Z",
    });
    memoryStore.createEvolutionProposal({
      proposalId: "evo_skill_med",
      botId: teamBot.id,
      target: "private_skill",
      skillId: "triage-sop",
      targetPath: "SKILL.md",
      title: "Skill SOP Update",
      rationale: "Repeatable steps",
      proposedMarkdown: "---\nname: Triage\ndescription: SOP\n---\nbody",
      createdAt: "2026-12-21T01:00:00.000Z",
    });
    memoryStore.createEvolutionProposal({
      proposalId: "evo_know_old",
      botId: teamBot.id,
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/existing.md",
      title: "Knowledge Existing",
      rationale: "Updated fact",
      proposedMarkdown: "---\ntitle: Existing\nwhen_to_use: Always\n---\nnew body\n",
      createdAt: "2026-12-20T10:00:00.000Z",
    });
    memoryStore.createEvolutionProposal({
      proposalId: "evo_know_new",
      botId: teamBot.id,
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/new-fact.md",
      title: "Knowledge New",
      rationale: "New stable fact",
      proposedMarkdown: "---\ntitle: New Fact\nwhen_to_use: Lookup\n---\nfact body\n",
      createdAt: "2026-12-21T05:00:00.000Z",
    });
    memoryStore.createEvolutionProposal({
      proposalId: "evo_bob_hidden",
      botId: privBot.id,
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/secret.md",
      title: "Bob Secret Knowledge",
      rationale: "Private",
      proposedMarkdown: "secret",
      createdAt: "2026-12-21T06:00:00.000Z",
    });

    // Alice (team viewer, cannot edit jerry's team bot) sees team-evo only with canEdit=false
    const aliceList = runtime.listPendingEvolutionProposals({ actorMemberId: "alice" });
    expect(aliceList.hostId).toBe("m4");
    expect(aliceList.items.map((i) => i.proposalId)).toEqual([
      "evo_know_new",
      "evo_know_old",
      "evo_skill_med",
      "evo_agents_hi",
      "evo_soul_hi",
      "evo_user_hi",
    ]);
    expect(aliceList.items.every((i) => !i.canEdit)).toBe(true);
    expect(aliceList.items.some((i) => i.proposalId === "evo_bob_hidden")).toBe(false);

    // Risk tier mapping & relPath & live currentMarkdown checks
    const byId = new Map(aliceList.items.map((i) => [i.proposalId, i]));
    expect(resolveEvolutionRiskTier("knowledge")).toBe("low");
    expect(resolveEvolutionRiskTier("private_skill")).toBe("medium");
    expect(resolveEvolutionRiskTier("user_override")).toBe("high");
    expect(resolveEvolutionRiskTier("agents")).toBe("high");
    expect(resolveEvolutionRiskTier("soul")).toBe("high");
    expect(byId.get("evo_know_old")!.currentMarkdown).toContain("old body");
    expect(byId.get("evo_know_new")!.currentMarkdown).toBe("");
    expect(byId.get("evo_soul_hi")!.currentMarkdown).toBe("# Live Soul v1");
    expect(byId.get("evo_agents_hi")!.currentMarkdown).toBe("");
    expect(byId.get("evo_user_hi")!.currentMarkdown).toBe("");
    expect(byId.get("evo_skill_med")!.currentMarkdown).toBe("");
    expect(resolveEvolutionProposalRelPath(byId.get("evo_skill_med")!)).toBe(
      "skills/triage-sop/SKILL.md",
    );

    // Target filtering
    const onlyKnowledge = runtime.listPendingEvolutionProposals({
      actorMemberId: "jerry",
      target: "knowledge",
    });
    expect(onlyKnowledge.items.map((i) => i.proposalId)).toEqual(["evo_know_new", "evo_know_old"]);
    expect(onlyKnowledge.items.every((i) => i.canEdit)).toBe(true);

    // Unauthorized actor rejected before any write
    expect(() =>
      runtime.batchAcceptEvolutionProposals({
        botId: teamBot.id,
        proposalIds: ["evo_know_old", "evo_know_new"],
        actorMemberId: "alice",
      }),
    ).toThrow();
    expect(memoryStore.getEvolutionProposal("evo_know_old")?.status).toBe("pending");

    // Mixed batch with non-knowledge rejects entire batch atomically (no partial writes)
    expect(() =>
      runtime.batchAcceptEvolutionProposals({
        botId: teamBot.id,
        proposalIds: ["evo_know_old", "evo_soul_hi"],
        actorMemberId: "jerry",
      }),
    ).toThrow(/only supports 'knowledge'/i);
    expect(memoryStore.getEvolutionProposal("evo_know_old")?.status).toBe("pending");
    expect(memoryStore.getEvolutionProposal("evo_soul_hi")?.status).toBe("pending");
    expect(
      botStore.readKnowledgeDoc("bot", "knowledge/existing.md", teamBot.id)?.content,
    ).toContain("old body");
    expect(botStore.readSoul(teamBot.id)).toBe("# Live Soul v1");

    // Pure knowledge batch succeeds atomically and writes both files
    const batchRes = runtime.batchAcceptEvolutionProposals({
      botId: teamBot.id,
      proposalIds: ["evo_know_old", "evo_know_new"],
      actorMemberId: "jerry",
    });
    expect(batchRes.ok).toBe(true);
    expect(batchRes.accepted.map((p) => p.proposalId).sort()).toEqual([
      "evo_know_new",
      "evo_know_old",
    ]);
    expect(
      botStore.readKnowledgeDoc("bot", "knowledge/existing.md", teamBot.id)?.content,
    ).toContain("new body");
    expect(
      botStore.readKnowledgeDoc("bot", "knowledge/new-fact.md", teamBot.id)?.content,
    ).toContain("fact body");

    // Single resolve semantics unchanged for non-knowledge proposals
    const singleSoul = runtime.resolveEvolutionProposal({
      botId: teamBot.id,
      proposalId: "evo_soul_hi",
      actorMemberId: "jerry",
      decision: "accept",
    });
    expect(singleSoul.ok).toBe(true);
    expect(singleSoul.proposal.status).toBe("accepted");
    expect(botStore.readSoul(teamBot.id)).toBe("# Live Soul v2");
  });

  it("writes bot.schedule.auto_refresh system audit events only when refreshLegacyLearningSchedules rewrites a bot", async () => {
    const ledger = new UsageLedger({ dataDir: tmpDir });
    try {
      const auditedRuntime = new BotRuntime({
        botStore,
        memoryStore,
        secretStore,
        usageLedger: ledger,
        getHostId: () => "m4",
        getRosterMembers: () => [
          {
            id: "jerry",
            name: "Jerry",
            email: "jerry@acme.example",
            teams: ["core"],
            enabled: true,
          },
        ],
      });
      const mockPaseo = {
        agents: {
          create: async () => ({ id: "ag_aud_unused" }),
          list: async () => ({ entries: [] }),
          ref: () => ({ send: async () => {}, refresh: async () => ({ agent: null }) }),
        },
      } as unknown as PluginHookContext["paseo"];

      const v3Prompt = [
        "Run a focused periodic learning cycle (v3) for bot 'Legacy V3' (legacy-v3).",
        "1. Call bot_recent_work_digest(days=7).",
        "5. route it to the single right layer via bot_propose_evolution target='agents' (AGENTS.md)",
      ].join("\n");
      const v1Prompt = [
        "Run a focused periodic learning cycle for bot 'Legacy V1' (legacy-v1).",
        "1. Call bot_recent_work_digest(days=7).",
        "Save digest to memory/digest-<YYYY-MM-DD>.md",
      ].join("\n");

      const v3Bot = (
        await auditedRuntime.createBot(
          {
            id: "legacy-v3",
            name: "Legacy V3",
            templateId: "ops",
            scope: "personal",
            actorMemberId: "jerry",
          },
          mockPaseo,
        )
      ).summary.bot;
      botStore.upsertBot({
        ...v3Bot,
        schedules: [
          {
            id: BOT_PERIODIC_LEARNING_SCHEDULE_ID,
            name: "Digest",
            kind: "cron",
            intervalMinutes: 1440,
            cronExpr: "0 23 * * 1-5",
            threadMode: "dedicated",
            enabled: true,
            prompt: v3Prompt,
          },
        ],
      });

      const v1Bot = (
        await auditedRuntime.createBot(
          {
            id: "legacy-v1",
            name: "Legacy V1",
            templateId: "ops",
            scope: "personal",
            actorMemberId: "jerry",
          },
          mockPaseo,
        )
      ).summary.bot;
      botStore.upsertBot({
        ...v1Bot,
        schedules: [
          {
            id: BOT_PERIODIC_LEARNING_SCHEDULE_ID,
            name: "Digest",
            kind: "cron",
            intervalMinutes: 1440,
            cronExpr: "0 23 * * 1-5",
            threadMode: "dedicated",
            enabled: false,
            prompt: v1Prompt,
          },
        ],
      });

      const v4Bot = (
        await auditedRuntime.createBot(
          {
            id: "current-v4",
            name: "Current V4",
            templateId: "ops",
            scope: "personal",
            actorMemberId: "jerry",
            enablePeriodicLearning: true,
          },
          mockPaseo,
        )
      ).summary.bot;
      expect(v4Bot.schedules).toHaveLength(1);

      const customBot = (
        await auditedRuntime.createBot(
          {
            id: "custom-prompt",
            name: "Custom Prompt",
            templateId: "ops",
            scope: "personal",
            actorMemberId: "jerry",
          },
          mockPaseo,
        )
      ).summary.bot;
      botStore.upsertBot({
        ...customBot,
        schedules: [
          {
            id: BOT_PERIODIC_LEARNING_SCHEDULE_ID,
            name: "Custom",
            kind: "cron",
            intervalMinutes: 1440,
            cronExpr: "0 20 * * *",
            threadMode: "dedicated",
            enabled: true,
            prompt: "My completely custom learning prompt.",
          },
        ],
      });

      await auditedRuntime.createBot(
        {
          id: "no-sched",
          name: "No Sched",
          templateId: "custom",
          scope: "personal",
          actorMemberId: "jerry",
        },
        mockPaseo,
      );

      const firstCount = auditedRuntime.refreshLegacyLearningSchedules();
      expect(firstCount).toBe(2);

      const eventsAfterFirst = ledger
        .queryAuditEvents({ category: "policy_change", limit: 20 })
        .events.filter((e) => e.action === "bot.schedule.auto_refresh");
      expect(eventsAfterFirst).toHaveLength(2);
      for (const ev of eventsAfterFirst) {
        expect(ev.action).toBe("bot.schedule.auto_refresh");
        expect(ev.actorSource).toBe("system");
        expect(ev.actorId).toBe("system");
      }
      const v3Ev = eventsAfterFirst.find((e) => e.summary.includes("legacy-v3"));
      const v1Ev = eventsAfterFirst.find((e) => e.summary.includes("legacy-v1"));
      expect(v3Ev?.summary).toContain("v3 -> v4");
      expect(v1Ev?.summary).toContain("v1 -> v4");

      // Re-running with nothing to rewrite must not emit extra audit events
      const secondCount = auditedRuntime.refreshLegacyLearningSchedules();
      expect(secondCount).toBe(0);
      const eventsAfterSecond = ledger
        .queryAuditEvents({ category: "policy_change", limit: 20 })
        .events.filter((e) => e.action === "bot.schedule.auto_refresh");
      expect(eventsAfterSecond).toHaveLength(2);
    } finally {
      ledger.close();
    }
  });

  it("sweeps settled delegation threads using botThreadTaskAutoArchiveHours, task closures, guardrails, fail-closed list, and TOCTOU checks", async () => {
    const ledgerDir = path.join(tmpDir, "del-sweep-audit");
    fs.mkdirSync(ledgerDir, { recursive: true });
    const ledger = new UsageLedger({ dataDir: ledgerDir });
    try {
      let hostAutoArchiveHours = 24;
      let agentSeq = 0;
      let failAgentsList = false;
      let onAgentsList: (() => void) | null = null;
      const liveEntries: Array<Record<string, unknown>> = [];

      const scopedRuntime = new BotRuntime({
        botStore,
        memoryStore,
        secretStore,
        usageLedger: ledger,
        getHostId: () => "host-1",
        getRosterMembers: () => [
          {
            id: "jerry",
            name: "Jerry",
            email: "jerry@acme.example",
            teams: ["core"],
            enabled: true,
          },
        ],
        getPolicies: () => ({
          enforceWorktreeOnCreate: true,
          botThreadTaskAutoArchiveHours: hostAutoArchiveHours,
        }),
      });
      const mockPaseo = {
        providers: {
          snapshot: async () => ({
            entries: [
              { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
            ],
          }),
        },
        agents: {
          create: async () => {
            agentSeq += 1;
            return { id: `ag_delsweep_${agentSeq}` };
          },
          list: async () => {
            if (onAgentsList) {
              const hook = onAgentsList;
              onAgentsList = null;
              hook();
            }
            if (failAgentsList) {
              throw new Error("agents.list unavailable");
            }
            return { entries: liveEntries };
          },
          ref: () => ({
            send: async () => {},
            setTitle: async () => {},
          }),
        },
      } as unknown as PluginHookContext["paseo"];

      const botA = (
        await scopedRuntime.createBot(
          { id: "del-a", name: "Del A", templateId: "ops", scope: "team", actorMemberId: "jerry" },
          mockPaseo,
        )
      ).summary.bot;
      const botB = (
        await scopedRuntime.createBot(
          { id: "del-b", name: "Del B", templateId: "ops", scope: "team", actorMemberId: "jerry" },
          mockPaseo,
        )
      ).summary.bot;

      const makeSettledDel = async (
        targetBot: typeof botA,
        caller: string,
        settledIso: string,
        activityIso = settledIso,
      ) => {
        const thr = await scopedRuntime.ensureDelegationThread({
          bot: targetBot,
          callerAgentId: caller,
          callerTitle: caller,
          taskSummary: `Task for ${caller}`,
          actorMemberId: "jerry",
          threadMode: "reuse_caller",
          paseo: mockPaseo,
        });
        memoryStore.touchThreadActivity(thr.threadId, activityIso);
        memoryStore.setThreadDelegationSettled(thr.threadId, settledIso);
        return thr;
      };

      const nowMs = Date.parse("2026-12-20T12:00:00.000Z");
      const hAgo = (hours: number) => new Date(nowMs - hours * 3_600_000).toISOString();

      // 1. Default 24h TTL: 25h no tasks -> archive + audit; 23h -> keep
      const del25h = await makeSettledDel(botA, "c_25h", hAgo(25));
      const del23h = await makeSettledDel(botA, "c_23h", hAgo(23));
      const r1 = await scopedRuntime.sweepStaleDelegationThreads(mockPaseo, nowMs);
      expect(r1.archivedThreadIds).toEqual([del25h.threadId]);
      expect(memoryStore.getThread(del25h.threadId)?.archivedReason).toBe("auto_stale");
      expect(memoryStore.getThread(del23h.threadId)?.archivedAt).toBeNull();

      const auditEvents = ledger
        .queryAuditEvents({ category: "workspace_lifecycle", limit: 20 })
        .events.filter((e) => e.action === "bot.thread.auto_archived_stale_delegation");
      expect(auditEvents).toHaveLength(1);
      expect(auditEvents[0]?.targetOwnerId).toBe(`bot:${botA.id}`);

      // 2. Host override: 48h keeps 30h thread; 0 disables globally
      hostAutoArchiveHours = 48;
      const del30h = await makeSettledDel(botA, "c_30h", hAgo(30));
      expect(await scopedRuntime.sweepStaleDelegationThreads(mockPaseo, nowMs)).toEqual({
        archivedThreadIds: [],
      });
      hostAutoArchiveHours = 0;
      expect(await scopedRuntime.sweepStaleDelegationThreads(mockPaseo, nowMs)).toEqual({
        archivedThreadIds: [],
      });

      // 3. Bot-level guardrails override: botA=6h archives 8h thread; botB=0 stays off
      hostAutoArchiveHours = 24;
      await scopedRuntime.updateBot(
        {
          botId: botA.id,
          actorMemberId: "jerry",
          guardrails: { ...botA.guardrails, taskAutoArchiveHours: 6 },
        },
        mockPaseo,
      );
      await scopedRuntime.updateBot(
        {
          botId: botB.id,
          actorMemberId: "jerry",
          guardrails: { ...botB.guardrails, taskAutoArchiveHours: 0 },
        },
        mockPaseo,
      );
      const delBotA8h = await makeSettledDel(botA, "c_a_8h", hAgo(8));
      const delBotB30h = await makeSettledDel(botB, "c_b_30h", hAgo(30));
      const rOverride = await scopedRuntime.sweepStaleDelegationThreads(mockPaseo, nowMs);
      expect(new Set(rOverride.archivedThreadIds)).toEqual(
        new Set([del23h.threadId, del30h.threadId, delBotA8h.threadId]),
      );
      expect(memoryStore.getThread(delBotB30h.threadId)?.archivedAt).toBeNull();

      // Restore botA to inherit host 24h
      await scopedRuntime.updateBot(
        {
          botId: botA.id,
          actorMemberId: "jerry",
          guardrails: { ...botA.guardrails, taskAutoArchiveHours: null },
        },
        mockPaseo,
      );

      // 4. Task closure rules
      const delActiveTask = await makeSettledDel(botA, "c_active_task", hAgo(48));
      memoryStore.createTask({
        title: "Active waiting task",
        status: "waiting",
        ownerBotId: botA.id,
        sourceThreadId: delActiveTask.threadId,
        nowIso: hAgo(48),
      });

      const delActiveSubtask = await makeSettledDel(botA, "c_active_sub", hAgo(48));
      const parentDone = memoryStore.createTask({
        title: "Done parent",
        status: "done",
        ownerBotId: botA.id,
        sourceThreadId: delActiveSubtask.threadId,
        nowIso: hAgo(48),
      });
      memoryStore.createTask({
        title: "Active child",
        status: "in_progress",
        ownerBotId: botA.id,
        parentTaskId: parentDone.taskId,
        nowIso: hAgo(48),
      });

      const delDoneRecent = await makeSettledDel(botA, "c_done_recent", hAgo(48));
      memoryStore.createTask({
        title: "Just finished",
        status: "done",
        ownerBotId: botA.id,
        sourceThreadId: delDoneRecent.threadId,
        nowIso: hAgo(2),
      });

      const delDoneOld = await makeSettledDel(botA, "c_done_old", hAgo(48));
      const doneOldParent = memoryStore.createTask({
        title: "Done old parent",
        status: "done",
        ownerBotId: botA.id,
        sourceThreadId: delDoneOld.threadId,
        nowIso: hAgo(30),
      });
      memoryStore.createTask({
        title: "Cancelled old child",
        status: "cancelled",
        ownerBotId: botA.id,
        parentTaskId: doneOldParent.taskId,
        nowIso: hAgo(26),
      });

      // 5. Guardrails: pinned, running, waitingOn, pendingPermissions, requiresAttention, active dispatch/delegation
      const delPinned = await makeSettledDel(botA, "c_pinned", hAgo(48));
      memoryStore.setThreadPinned(delPinned.threadId, true, hAgo(40));

      const delRunning = await makeSettledDel(botA, "c_running", hAgo(48));
      liveEntries.push({ id: delRunning.agentId, status: "running" });

      const delWaitingOn = await makeSettledDel(botA, "c_waiting_on", hAgo(48));
      liveEntries.push({ id: delWaitingOn.agentId, status: "idle", waitingOn: 1 });

      const delPerm = await makeSettledDel(botA, "c_perm", hAgo(48));
      liveEntries.push({
        id: delPerm.agentId,
        status: "idle",
        pendingPermissions: [{ id: "perm_1" }],
      });

      const delAttention = await makeSettledDel(botA, "c_attention", hAgo(48));
      liveEntries.push({ id: delAttention.agentId, status: "idle", requiresAttention: true });

      const delDispatch = await makeSettledDel(botA, "c_dispatch", hAgo(48));
      memoryStore.createBotDispatch({
        dispatchId: "dsp_guard_1",
        sourceBotId: botA.id,
        sourceThreadId: delDispatch.threadId,
        targetAgentId: "ag_worker_guard",
        workspaceId: "ws-guard",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Still running",
        createdAt: hAgo(1),
      });

      const delLiveArchived = await makeSettledDel(botA, "c_live_archived", hAgo(48));
      liveEntries.push({
        id: delLiveArchived.agentId,
        status: "closed",
        archivedAt: hAgo(5),
      });

      // 6. Fail-closed when agents.list throws
      failAgentsList = true;
      expect(await scopedRuntime.sweepStaleDelegationThreads(mockPaseo, nowMs)).toEqual({
        archivedThreadIds: [],
      });
      expect(memoryStore.getThread(delDoneOld.threadId)?.archivedAt).toBeNull();
      failAgentsList = false;

      // 7. Run sweep: only delDoneOld archives; delLiveArchived becomes paseo_archived
      const rGuard = await scopedRuntime.sweepStaleDelegationThreads(mockPaseo, nowMs);
      expect(rGuard.archivedThreadIds).toEqual([delDoneOld.threadId]);
      expect(memoryStore.getThread(delDoneOld.threadId)?.archivedReason).toBe("auto_stale");
      expect(memoryStore.getThread(delLiveArchived.threadId)?.archivedReason).toBe(
        "paseo_archived",
      );
      for (const blocked of [
        delActiveTask,
        delActiveSubtask,
        delDoneRecent,
        delPinned,
        delRunning,
        delWaitingOn,
        delPerm,
        delAttention,
        delDispatch,
      ]) {
        expect(memoryStore.getThread(blocked.threadId)?.archivedAt).toBeNull();
      }

      // 8. TOCTOU race: thread pinned / active task added during agents.list is skipped in tx
      const delRacePin = await makeSettledDel(botA, "c_race_pin", hAgo(48));
      const delRaceTask = await makeSettledDel(botA, "c_race_task", hAgo(48));
      onAgentsList = () => {
        memoryStore.setThreadPinned(delRacePin.threadId, true, hAgo(1));
        memoryStore.createTask({
          title: "Late active task",
          status: "pending",
          ownerBotId: botA.id,
          sourceThreadId: delRaceTask.threadId,
          nowIso: hAgo(1),
        });
      };
      const rRace = await scopedRuntime.sweepStaleDelegationThreads(mockPaseo, nowMs);
      expect(rRace.archivedThreadIds).toEqual([]);
      expect(memoryStore.getThread(delRacePin.threadId)?.archivedAt).toBeNull();
      expect(memoryStore.getThread(delRaceTask.threadId)?.archivedAt).toBeNull();

      // 9. findSettledDelegationAutoArchiveCandidateThreads respects pinned_at IS NULL
      expect(
        memoryStore
          .findSettledDelegationAutoArchiveCandidateThreads([botA.id], { limit: 50 })
          .some((t) => t.threadId === delPinned.threadId),
      ).toBe(false);
    } finally {
      ledger.close();
    }
  });

  it("rotates stale delegation sweep cursor across maxScanThreads, maxDueArchives, wrap-around, and agents.list failure", async () => {
    let agentSeq = 0;
    let failAgentsList = false;
    const liveEntries: Array<Record<string, unknown>> = [];
    const scopedRuntime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "host-1",
      getRosterMembers: () => [
        {
          id: "jerry",
          name: "Jerry",
          email: "jerry@acme.example",
          teams: ["core"],
          enabled: true,
        },
      ],
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        botThreadTaskAutoArchiveHours: 24,
      }),
    });
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          agentSeq += 1;
          return { id: `ag_rot_${agentSeq}` };
        },
        list: async () => {
          if (failAgentsList) {
            throw new Error("agents.list unavailable");
          }
          return { entries: liveEntries };
        },
        ref: () => ({
          send: async () => {},
          setTitle: async () => {},
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const bot = (
      await scopedRuntime.createBot(
        {
          id: "rot-bot",
          name: "Rot Bot",
          templateId: "ops",
          scope: "team",
          actorMemberId: "jerry",
        },
        mockPaseo,
      )
    ).summary.bot;

    const nowMs = Date.parse("2026-12-20T12:00:00.000Z");
    const hAgo = (hours: number) => new Date(nowMs - hours * 3_600_000).toISOString();
    const makeSettledDel = async (caller: string, settledIso: string) => {
      const thr = await scopedRuntime.ensureDelegationThread({
        bot,
        callerAgentId: caller,
        callerTitle: caller,
        taskSummary: `Task for ${caller}`,
        actorMemberId: "jerry",
        threadMode: "reuse_caller",
        paseo: mockPaseo,
      });
      memoryStore.touchThreadActivity(thr.threadId, settledIso);
      memoryStore.setThreadDelegationSettled(thr.threadId, settledIso);
      return thr;
    };

    // 1. maxScanThreads anti-starvation + wrap-around + full-pass reset
    const b1 = await makeSettledDel("rot_b1", hAgo(60));
    const b2 = await makeSettledDel("rot_b2", hAgo(59));
    const b3 = await makeSettledDel("rot_b3", hAgo(58));
    const a4 = await makeSettledDel("rot_a4", hAgo(57));
    const b1Task = memoryStore.createTask({
      title: "Block B1",
      status: "in_progress",
      ownerBotId: bot.id,
      sourceThreadId: b1.threadId,
      nowIso: hAgo(60),
    });
    memoryStore.createTask({
      title: "Block B2",
      status: "in_progress",
      ownerBotId: bot.id,
      sourceThreadId: b2.threadId,
      nowIso: hAgo(59),
    });
    memoryStore.createTask({
      title: "Block B3",
      status: "in_progress",
      ownerBotId: bot.id,
      sourceThreadId: b3.threadId,
      nowIso: hAgo(58),
    });

    // Sweep 1 scans [B1, B2], archives nothing, saves cursor at B2
    expect(
      await scopedRuntime.sweepStaleDelegationThreads(mockPaseo, nowMs, { maxScanThreads: 2 }),
    ).toEqual({ archivedThreadIds: [] });

    // Sweep 2 resumes after B2, scans [B3, A4], archives A4, saves cursor at A4
    expect(
      await scopedRuntime.sweepStaleDelegationThreads(mockPaseo, nowMs, { maxScanThreads: 2 }),
    ).toEqual({ archivedThreadIds: [a4.threadId] });

    // Unblock B1; Sweep 3 wraps around to cursor=null, scans [B1, B2], archives B1
    memoryStore.updateTask(b1Task.taskId, { status: "done", nowIso: hAgo(30) });
    expect(
      await scopedRuntime.sweepStaleDelegationThreads(mockPaseo, nowMs, { maxScanThreads: 2 }),
    ).toEqual({ archivedThreadIds: [b1.threadId] });

    // Full pass with maxScanThreads=10 scans remaining [B2, B3] and resets cursor to null
    expect(
      await scopedRuntime.sweepStaleDelegationThreads(mockPaseo, nowMs, { maxScanThreads: 10 }),
    ).toEqual({ archivedThreadIds: [] });

    // 2. maxDueArchives mid-page truncation & agents.list failure preserves cursor
    const d1 = await makeSettledDel("rot_d1", hAgo(70));
    const d2 = await makeSettledDel("rot_d2", hAgo(69));
    const d3 = await makeSettledDel("rot_d3", hAgo(68));

    // maxScanThreads=1 hits D1 immediately, proving full pass above reset cursor to null
    expect(
      await scopedRuntime.sweepStaleDelegationThreads(mockPaseo, nowMs, {
        maxScanThreads: 1,
        maxDueArchives: 1,
      }),
    ).toEqual({ archivedThreadIds: [d1.threadId] });

    // Fail agents.list while D2 is next: must return empty without advancing cursor
    failAgentsList = true;
    expect(
      await scopedRuntime.sweepStaleDelegationThreads(mockPaseo, nowMs, {
        maxScanThreads: 10,
        maxDueArchives: 1,
      }),
    ).toEqual({ archivedThreadIds: [] });
    failAgentsList = false;

    // Next sweeps pick up D2, then D3 in order without skipping
    expect(
      await scopedRuntime.sweepStaleDelegationThreads(mockPaseo, nowMs, {
        maxScanThreads: 10,
        maxDueArchives: 1,
      }),
    ).toEqual({ archivedThreadIds: [d2.threadId] });
    expect(
      await scopedRuntime.sweepStaleDelegationThreads(mockPaseo, nowMs, {
        maxScanThreads: 10,
        maxDueArchives: 1,
      }),
    ).toEqual({ archivedThreadIds: [d3.threadId] });
  });

  it("creates Managed Bot primary, secondary, and delegation threads with leaf=false when ModelRouter is active", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const failover = new RoutingFailoverManager();
    const router = new ModelRouter({ routingFailover: failover });
    const routedRuntime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      modelRouter: router,
      routingFailover: failover,
      getHostId: () => "host-1",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: [], enabled: true },
      ],
    });

    const createCalls: Array<{
      labels?: Record<string, string>;
      metadata?: Record<string, unknown>;
    }> = [];
    let seq = 0;
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              status: "available",
              models: [{ id: "gemini-4-hydrogen" }],
              modes: [{ id: "auto", isUnattended: true }],
            },
          ],
        }),
      },
      agents: {
        create: async (opts: {
          labels?: Record<string, string>;
          metadata?: Record<string, unknown>;
        }) => {
          seq += 1;
          createCalls.push(opts);
          return { id: `ag_managed_${seq}` };
        },
        ref: () => ({
          current: () => null,
          refresh: async () => null,
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const created = await routedRuntime.createBot(
      {
        name: "Coordinator",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
        provider: "antigravity",
        model: "gemini-4-hydrogen",
      },
      mockPaseo,
    );
    const bot = created.summary.bot;
    await routedRuntime.createThread(
      { botId: bot.id, title: "Secondary Thread", actorMemberId: "jerry" },
      mockPaseo,
    );
    await routedRuntime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_caller_1",
      taskSummary: "Delegation check",
      threadMode: "new_thread",
      actorMemberId: "jerry",
      paseo: mockPaseo,
    });

    expect(createCalls.length).toBeGreaterThanOrEqual(3);
    for (const call of createCalls) {
      const routing = parseAgentRoutingMetadata(call.metadata);
      expect(routing?.leaf).toBe(false);
      expect(call.labels?.[TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY]).toBeUndefined();
    }
    failover.dispose();
  });

  it("normalizes and derives concise delegation titles while keeping legacy Delegate · compatibility", async () => {
    // 1. normalizeDelegationTitle
    expect(normalizeDelegationTitle(null)).toBeNull();
    expect(normalizeDelegationTitle("   \n\t  ")).toBeNull();
    expect(normalizeDelegationTitle("  修复\n\t 登录  超时  ", 60)).toBe("修复 登录 超时");
    expect(normalizeDelegationTitle("🚀✨🔥", 1)).toBe("🚀");
    expect(normalizeDelegationTitle("🚀✨🔥", 2)).toBe("🚀…");
    const longExplicit = "🚀".repeat(65);
    const normLong = normalizeDelegationTitle(longExplicit, 60)!;
    expect(Array.from(normLong)).toHaveLength(60);
    expect(normLong.endsWith("…")).toBe(true);

    // 2. deriveConciseDelegationTitle
    expect(deriveConciseDelegationTitle(null)).toBeNull();
    expect(deriveConciseDelegationTitle("\n---\n***\n>\n##\n- [ ]\n1. \n")).toBeNull();
    expect(
      deriveConciseDelegationTitle(
        "\r\n---\r\n> ## - [x] **[P0] 修复 `team_bot_delegate` 问题**。补充单测\r\n第二行详细说明",
        30,
      ),
    ).toBe("P0 修复 team_bot_delegate 问题");
    expect(
      deriveConciseDelegationTitle(
        "![](https://example.com/empty.png)\n查看 [设计文档](https://example.com/a_(b).md?x=1) 并检查 _auth_ 与 bot_task_service",
        40,
      ),
    ).toBe("查看 设计文档 并检查 auth 与 bot_task_service");
    expect(
      deriveConciseDelegationTitle(
        "检查 bot-delegation.ts v1.2 和 https://example.com/api?a=1. 同时验证单测",
        40,
      ),
    ).toBe("检查 bot-delegation.ts v1.2 和 https://exa…");
    expect(
      deriveConciseDelegationTitle("检查 bot-delegation.ts 和 v1.2 版本。同时验证单测", 40),
    ).toBe("检查 bot-delegation.ts 和 v1.2 版本");
    expect(
      deriveConciseDelegationTitle("Fix *auth* and **foo_bar** in bot_task_service! Next line", 40),
    ).toBe("Fix auth and foo_bar in bot_task_service");
    const emojiDerived = deriveConciseDelegationTitle(
      "🚀✨🔥🎉 修复核心委派链路并发竞态问题排查",
      10,
    )!;
    expect(Array.from(emojiDerived)).toHaveLength(10);
    expect(emojiDerived.endsWith("…")).toBe(true);

    // 3. formatDelegationThreadTitle precedence & fallback
    expect(
      formatDelegationThreadTitle("Lead Agent", "Very long task body", "  短标题\n测试  "),
    ).toBe("短标题 测试");
    expect(formatDelegationThreadTitle("Lead Agent", "---\n> ###\n", "   \n  ")).toBe(
      "Delegate · Lead Agent",
    );
    expect(formatDelegationThreadTitle("   ", null, null)).toBe("Delegate · Agent");

    // 4. New prefix-free thr_del_* and legacy Delegate · threads behave identically
    const prefixFreeThr = {
      threadId: "thr_del_new123",
      botId: "b1",
      agentId: "ag1",
      title: "修复登录超时",
      isPrimary: false,
      createdByMemberId: "jerry",
      createdAt: "2026-12-20T00:00:00.000Z",
      lastActivityAt: "2026-12-20T00:01:00.000Z",
      delegationSettledAt: "2026-12-20T00:01:00.000Z",
    };
    const legacyPrefixThr = {
      threadId: "thr_custom_legacy",
      botId: "b1",
      agentId: "ag2",
      title: "Delegate · Caller · Legacy task",
      isPrimary: false,
      createdByMemberId: "jerry",
      createdAt: "2026-12-20T00:00:00.000Z",
      lastActivityAt: "2026-12-20T00:02:00.000Z",
      delegationSettledAt: "2026-12-20T00:02:00.000Z",
    };
    expect(resolveBotThreadKind(prefixFreeThr)).toBe("delegation");
    expect(resolveBotThreadKind(legacyPrefixThr)).toBe("delegation");
    expect(isBotThreadEligibleForSettledArchive(prefixFreeThr)).toBe(true);
    expect(isBotThreadEligibleForSettledArchive(legacyPrefixThr)).toBe(true);
    const grouped = groupAndSortBotThreads([prefixFreeThr, legacyPrefixThr]);
    expect(grouped.delegation).toHaveLength(2);
    expect(grouped.settledDelegationCount).toBe(2);

    // 5. ensureDelegationThread honors explicit title, rawTask multiline, and noise fallback
    let seq = 0;
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          seq += 1;
          return { id: `ag_concise_${seq}` };
        },
        list: async () => ({ entries: [] }),
        ref: () => ({
          send: async () => {},
          setTitle: async () => {},
          refresh: async () => ({ agent: { archivedAt: null } }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    const created = await runtime.createBot(
      { name: "Concise Bot", templateId: "ops", scope: "team", actorMemberId: "jerry" },
      mockPaseo,
    );
    const bot = created.summary.bot;

    const explicitThr = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_c1",
      callerTitle: "Main",
      taskSummary: "Very long fallback task description",
      title: "  显式\n短标题  ",
      actorMemberId: "jerry",
      threadMode: "new_thread",
      paseo: mockPaseo,
    });
    expect(explicitThr.title).toBe("显式 短标题");
    expect(explicitThr.kind).toBe("delegation");

    const derivedThr = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_c2",
      callerTitle: "Main",
      taskSummary: "--- ## 修复 `bot-delegation.ts` 登录。详情",
      rawTask: "---\n\n## 修复 `bot-delegation.ts` 登录。详情\n第二行",
      actorMemberId: "jerry",
      threadMode: "new_thread",
      paseo: mockPaseo,
    });
    expect(derivedThr.title).toBe("修复 bot-delegation.ts 登录");

    const fallbackThr = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_c3",
      callerTitle: "Lead Caller",
      taskSummary: "---",
      rawTask: "---\n> #\n",
      actorMemberId: "jerry",
      threadMode: "new_thread",
      paseo: mockPaseo,
    });
    expect(fallbackThr.title).toBe("Delegate · Lead Caller");

    // 6. ReDoS guard: unclosed Markdown link/image and repeated parens complete in linear time
    const t0 = Date.now();
    const unclosedLink = `[点击查看](${"a".repeat(250)}`;
    const unclosedImg = `![预览图](${"b".repeat(250)}`;
    const unclosedParens = `[nested](${"(x)".repeat(80)}`;
    expect(deriveConciseDelegationTitle(unclosedLink, 30)).toBeTruthy();
    expect(deriveConciseDelegationTitle(unclosedImg, 30)).toBeTruthy();
    expect(deriveConciseDelegationTitle(unclosedParens, 30)).toBeTruthy();
    expect(Date.now() - t0).toBeLessThan(200);

    // 7. Fenced code blocks: prefer task description outside fences; fall back inside only when no outside line exists
    expect(deriveConciseDelegationTitle("```ts\nconst x = 1;\n```\n修复登录态过期问题", 30)).toBe(
      "修复登录态过期问题",
    );
    expect(deriveConciseDelegationTitle("~~~bash\nnpm run check\n~~~\n排查 CI 失败原因", 30)).toBe(
      "排查 CI 失败原因",
    );
    expect(deriveConciseDelegationTitle("```\nconst y = 2;\n```\n检查单测覆盖率", 30)).toBe(
      "检查单测覆盖率",
    );
    expect(deriveConciseDelegationTitle("```ts\nconst onlyCode = true;\n```", 30)).toBe(
      "const onlyCode = true",
    );
    expect(deriveConciseDelegationTitle("```inline code```", 30)).toBe("inline code");

    // 8. Pure punctuation / non-semantic lines return null and fall back to Delegate · <caller>
    for (const punct of ["...", "。。。", "!!!", "???", ":::", "**...**"]) {
      expect(deriveConciseDelegationTitle(punct, 30)).toBeNull();
      expect(formatDelegationThreadTitle("Lead Caller", punct, null)).toBe(
        "Delegate · Lead Caller",
      );
    }
    expect(deriveConciseDelegationTitle("...\n**...**\n修复登录", 30)).toBe("修复登录");

    // 8b. Generic section-heading stopwords (CN/EN): skip standalone, strip prefixes, fallback when all stopwords
    expect(deriveConciseDelegationTitle("## 目标\n修复登录态过期问题", 30)).toBe(
      "修复登录态过期问题",
    );
    expect(
      deriveConciseDelegationTitle(
        "目标：\n**Background**\n> Notes\n最小上下文：仅涉及 auth 刷新链路",
        40,
      ),
    ).toBe("仅涉及 auth 刷新链路");
    expect(deriveConciseDelegationTitle("目标：修复登录态过期。补充单测", 30)).toBe(
      "修复登录态过期",
    );
    expect(deriveConciseDelegationTitle("Goal - fix login timeout\nNext", 30)).toBe(
      "fix login timeout",
    );
    expect(deriveConciseDelegationTitle("Background — stale token cache", 30)).toBe(
      "stale token cache",
    );
    expect(deriveConciseDelegationTitle("目标-修复优惠券重复抵扣", 30)).toBe("修复优惠券重复抵扣");
    expect(deriveConciseDelegationTitle("task-runner 优化队列吞吐", 30)).toBe(
      "task-runner 优化队列吞吐",
    );
    expect(deriveConciseDelegationTitle("期望交付物：\n前置授权：\n## Deliverables\n", 30)).toBe(
      "期望交付物",
    );
    expect(deriveConciseDelegationTitle("## 目标\n背景：\n**Overview**", 30)).toBe("目标");
    expect(deriveConciseDelegationTitle("## 目标\n目标：背景", 30)).toBe("目标");
    expect(deriveConciseDelegationTitle("## 目标\n```ts\nconst fixed = 1;\n```", 30)).toBe(
      "const fixed = 1",
    );
    expect(isDelegationTitleStopword("目标：")).toBe(true);
    expect(isDelegationTitleStopword("  Background ")).toBe(true);
    expect(isDelegationTitleStopword("修复登录态过期")).toBe(false);

    // 9. Active reuse_caller and per_task threads preserve existing titles on follow-up
    const reuseInitial = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_reuse_keep",
      callerTitle: "Lead",
      title: "Initial Reuse Title",
      taskSummary: "Initial task",
      actorMemberId: "jerry",
      threadMode: "reuse_caller",
      paseo: mockPaseo,
    });
    expect(reuseInitial.title).toBe("Initial Reuse Title");
    const reuseFollowup = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_reuse_keep",
      callerTitle: "Lead",
      title: "Should Not Overwrite Active Reuse",
      taskSummary: "Follow-up task",
      actorMemberId: "jerry",
      threadMode: "reuse_caller",
      paseo: mockPaseo,
    });
    expect(reuseFollowup.threadId).toBe(reuseInitial.threadId);
    expect(reuseFollowup.title).toBe("Initial Reuse Title");

    const perTaskInitial = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_task_keep",
      callerTitle: "Lead",
      title: "Initial Task Title",
      taskSummary: "Task body",
      actorMemberId: "jerry",
      threadMode: "per_task",
      taskId: "tsk_keep_title_1",
      paseo: mockPaseo,
    });
    expect(perTaskInitial.title).toBe("Initial Task Title");
    const perTaskFollowup = await runtime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_task_keep",
      callerTitle: "Lead",
      title: "Should Not Overwrite Active PerTask",
      taskSummary: "Follow-up",
      actorMemberId: "jerry",
      threadMode: "per_task",
      taskId: "tsk_keep_title_1",
      paseo: mockPaseo,
    });
    expect(perTaskFollowup.threadId).toBe(perTaskInitial.threadId);
    expect(perTaskFollowup.title).toBe("Initial Task Title");
  });

  it("honors explicit bot provider/model on hop 0 for manual and delegation without defaultPresetId, allows hop > 0 failover, and keeps scheduled/background on trigger presets", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const failover = new RoutingFailoverManager();
    const routingSettings = cloneDefaultHostModelRoutingSettings();
    routingSettings.presets.impl = {
      ...routingSettings.presets.impl!,
      preferredModels: ["gemini-4-hydrogen"],
    };
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => routingSettings,
      routingFailover: failover,
    });
    const routedRuntime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      modelRouter: router,
      routingFailover: failover,
      getHostId: () => "host-1",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: [], enabled: true },
      ],
    });

    const createdProviders: string[] = [];
    let failFirstExplicit = false;
    let seq = 0;
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              status: "available",
              models: [{ id: "gemini-4-hydrogen" }, { id: "gemini-4-neon" }],
              modes: [{ id: "auto", isUnattended: true }],
            },
            {
              provider: "glm-acp-agent",
              enabled: true,
              status: "available",
              models: [{ id: "glm-5.4" }],
              modes: [{ id: "default", isUnattended: true }],
            },
          ],
        }),
      },
      agents: {
        create: async (opts: { config?: { provider?: string } }) => {
          const prov = opts.config?.provider ?? "";
          createdProviders.push(prov);
          if (failFirstExplicit && prov === "glm-acp-agent/glm-5.4") {
            failFirstExplicit = false;
            throw new Error("503 service unavailable");
          }
          seq += 1;
          return { id: `ag_explicit_${seq}` };
        },
        ref: () => ({
          current: () => null,
          refresh: async () => null,
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const created = await routedRuntime.createBot(
      {
        name: "ExplicitModelBot",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
        provider: "glm-acp-agent",
        model: "glm-5.4",
      },
      mockPaseo,
    );
    const bot = created.summary.bot;
    expect(bot.routingPolicy?.defaultPresetId).toBeUndefined();

    // 1. Omitted triggerSource defaults to "manual" -> honors explicit glm-acp-agent/glm-5.4
    createdProviders.length = 0;
    await routedRuntime.createThread(
      { botId: bot.id, title: "Manual Default", actorMemberId: "jerry" },
      mockPaseo,
    );
    expect(createdProviders).toEqual(["glm-acp-agent/glm-5.4"]);

    // 2. Delegation thread -> honors explicit glm-acp-agent/glm-5.4 on hop 0
    createdProviders.length = 0;
    await routedRuntime.ensureDelegationThread({
      bot,
      callerAgentId: "ag_caller_explicit",
      taskSummary: "Explicit delegation check",
      threadMode: "new_thread",
      actorMemberId: "jerry",
      paseo: mockPaseo,
    });
    expect(createdProviders).toEqual(["glm-acp-agent/glm-5.4"]);

    // 3. hop 0 failure -> hop > 0 still fails over to impl default (gemini-4-hydrogen), not locked
    createdProviders.length = 0;
    failFirstExplicit = true;
    await routedRuntime.createThread(
      { botId: bot.id, title: "Manual Failover", actorMemberId: "jerry" },
      mockPaseo,
    );
    expect(createdProviders).toEqual(["glm-acp-agent/glm-5.4", "antigravity/gemini-4-hydrogen"]);

    // 4. scheduled / background still route via trigger-source preset (not forced explicit)
    const resolveSpy = vi.spyOn(router, "resolve");
    await routedRuntime.ensureDedicatedScheduleThread(
      bot,
      { id: "sched-explicit", name: "Nightly check" },
      mockPaseo,
    );
    await routedRuntime.ensureDedicatedEventThread(
      bot,
      {
        id: "evt-explicit",
        eventKind: "agent_completed",
        enabled: true,
        promptTemplate: "Handle event",
        threadMode: "dedicated",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as never,
      mockPaseo,
    );
    const scheduledCall = resolveSpy.mock.calls.find(
      ([args]) => args.triggerSource === "scheduled",
    );
    const backgroundCall = resolveSpy.mock.calls.find(
      ([args]) => args.triggerSource === "background",
    );
    expect(scheduledCall?.[0].explicitProvider).toBeUndefined();
    expect(backgroundCall?.[0].explicitProvider).toBeUndefined();

    // 5. Bot with explicit defaultPresetId lets preset take precedence over explicitProvider
    const presetBot = botStore.upsertBot({
      ...bot,
      id: `${bot.id}-preset`,
      routingPolicy: { defaultPresetId: "impl" },
    });
    resolveSpy.mockClear();
    createdProviders.length = 0;
    await routedRuntime.createThread(
      { botId: presetBot.id, title: "Preset Wins", actorMemberId: "jerry" },
      mockPaseo,
    );
    expect(resolveSpy.mock.calls[0]?.[0].explicitProvider).toBeUndefined();
    expect(createdProviders).toEqual(["antigravity/gemini-4-hydrogen"]);

    resolveSpy.mockRestore();
    failover.dispose();
  });

  it("syncs soft-archived threads and dedicated background workspaces to host with guards, backoff, rate limits, and idempotency", async () => {
    const ledgerDir = path.join(tmpDir, "usage-host-sync");
    fs.mkdirSync(ledgerDir, { recursive: true });
    const ledger = new UsageLedger({ dataDir: ledgerDir });
    const scopedRuntime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      usageLedger: ledger,
      getHostId: () => "host-1",
      getRosterMembers: () => [
        {
          id: "jerry",
          name: "Jerry",
          email: "jerry@acme.example",
          teams: ["core"],
          enabled: true,
        },
      ],
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        botThreadTaskAutoArchiveHours: 24,
      }),
    });

    const createdBot = (
      await scopedRuntime.createBot(
        {
          id: "sync-bot",
          name: "Sync Bot",
          templateId: "ops",
          scope: "team",
          actorMemberId: "jerry",
        },
        {
          providers: {
            snapshot: async () => ({
              entries: [
                { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
              ],
            }),
          },
          agents: {
            create: async () => ({ id: "ag_bot_primary" }),
            ref: () => ({ send: async () => {}, setTitle: async () => {} }),
          },
        } as unknown as PluginHookContext["paseo"],
      )
    ).summary.bot;
    const bot = botStore.upsertBot({
      ...createdBot,
      primaryAgentId: "ag_bot_primary",
    });
    const botDir = botStore.ensureBotDir(bot.id);
    const otherBotDir = botStore.ensureBotDir("other-bot");
    const siblingDir = `${botDir}-sibling`;
    const repoDir = path.join(tmpDir, "business-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });

    const baseTime = Date.parse("2026-12-20T12:00:00.000Z");
    const iso = (minOffset: number) => new Date(baseTime + minOffset * 60_000).toISOString();

    const addThread = (opts: {
      threadId: string;
      agentId: string;
      isPrimary?: boolean;
      pinnedAt?: string | null;
      archivedAt?: string | null;
      archivedReason?: "user" | "auto_stale" | "tasks_completed" | "paseo_archived" | null;
      kind?: "human" | "delegation" | "schedule";
      delegationSettledAt?: string | null;
      lastActivityAt?: string;
    }) => {
      memoryStore.upsertThread({
        threadId: opts.threadId,
        botId: bot.id,
        agentId: opts.agentId,
        title: opts.threadId,
        isPrimary: opts.isPrimary ?? false,
        createdByMemberId: "jerry",
        createdAt: iso(-2000),
        lastActivityAt: opts.lastActivityAt ?? iso(-1800),
        archivedAt: opts.archivedAt ?? null,
        archivedReason: opts.archivedReason ?? null,
        kind: opts.kind ?? "delegation",
        pinnedAt: opts.pinnedAt ?? null,
        delegationSettledAt: opts.delegationSettledAt ?? null,
      });
    };

    // Eligible backlog threads
    addThread({
      threadId: "thr_ok_ded",
      agentId: "ag_ok_ded",
      archivedAt: iso(-100),
      archivedReason: "auto_stale",
    });
    addThread({
      threadId: "thr_already_arch_ws",
      agentId: "ag_already_arch_ws",
      archivedAt: iso(-99),
      archivedReason: "paseo_archived",
    });
    memoryStore.markThreadHostArchivePending("thr_already_arch_ws");
    addThread({
      threadId: "thr_non_bg_ws",
      agentId: "ag_non_bg_ws",
      archivedAt: iso(-98),
      archivedReason: "auto_stale",
    });
    addThread({
      threadId: "thr_repo_ws",
      agentId: "ag_repo_ws",
      archivedAt: iso(-97),
      archivedReason: "auto_stale",
    });
    addThread({
      threadId: "thr_sibling_ws",
      agentId: "ag_sibling_ws",
      archivedAt: iso(-96),
      archivedReason: "auto_stale",
    });
    addThread({
      threadId: "thr_shared_ws",
      agentId: "ag_shared_ws",
      archivedAt: iso(-95),
      archivedReason: "auto_stale",
    });
    addThread({
      threadId: "thr_meta_mismatch_ws",
      agentId: "ag_meta_mismatch_ws",
      archivedAt: iso(-94),
      archivedReason: "auto_stale",
    });
    addThread({
      threadId: "thr_gone_404",
      agentId: "ag_gone_404",
      archivedAt: iso(-93),
      archivedReason: "auto_stale",
    });
    addThread({
      threadId: "thr_user_manual",
      agentId: "ag_user_manual",
      archivedAt: iso(-92.5),
      archivedReason: "user",
    });
    addThread({
      threadId: "thr_agent_fail",
      agentId: "ag_agent_fail",
      archivedAt: iso(-92),
      archivedReason: "auto_stale",
    });
    addThread({
      threadId: "thr_ws_fail",
      agentId: "ag_ws_fail",
      archivedAt: iso(-91),
      archivedReason: "auto_stale",
    });

    // Protected threads (MUST NEVER be archived on host)
    addThread({
      threadId: "thr_primary",
      agentId: "ag_primary",
      isPrimary: true,
      archivedAt: null,
    });
    // Directly flip bot.primaryAgentId protection test
    addThread({
      threadId: "thr_bot_primary_ptr",
      agentId: "ag_bot_primary",
      archivedAt: iso(-89),
      archivedReason: "user",
    });
    addThread({
      threadId: "thr_pinned",
      agentId: "ag_pinned",
      pinnedAt: iso(-500),
      archivedAt: iso(-88),
      archivedReason: "auto_stale",
    });
    addThread({
      threadId: "thr_running",
      agentId: "ag_running",
      archivedAt: iso(-87),
      archivedReason: "auto_stale",
    });
    addThread({
      threadId: "thr_init",
      agentId: "ag_init",
      archivedAt: iso(-86),
      archivedReason: "auto_stale",
    });
    addThread({
      threadId: "thr_perm",
      agentId: "ag_perm",
      archivedAt: iso(-85),
      archivedReason: "auto_stale",
    });
    addThread({
      threadId: "thr_open_task",
      agentId: "ag_open_task",
      archivedAt: iso(-84),
      archivedReason: "user",
    });
    memoryStore.createTask({
      title: "Still waiting task",
      status: "waiting",
      ownerBotId: bot.id,
      sourceThreadId: "thr_open_task",
      nowIso: iso(-500),
    });
    addThread({
      threadId: "thr_running_dsp",
      agentId: "ag_running_dsp",
      archivedAt: iso(-83),
      archivedReason: "auto_stale",
    });
    memoryStore.createBotDispatch({
      dispatchId: "dsp_host_sync_guard",
      sourceBotId: bot.id,
      sourceThreadId: "thr_running_dsp",
      targetAgentId: "ag_child_worker",
      workspaceId: "ws-child",
      action: "create",
      notifyOnComplete: true,
      createdAt: iso(-200),
    });

    // Newly stale delegation thread to verify end-to-end sweepStaleDelegationThreads hook
    addThread({
      threadId: "thr_new_stale",
      agentId: "ag_new_stale",
      kind: "delegation",
      delegationSettledAt: iso(-2000),
      lastActivityAt: iso(-2000),
    });

    const liveEntries: Array<Record<string, unknown>> = [
      { id: "ag_ok_ded", status: "closed", workspaceId: "ws_ok_ded", archivedAt: null },
      {
        id: "ag_already_arch_ws",
        status: "closed",
        workspaceId: "ws_already_arch",
        archivedAt: iso(-50),
      },
      { id: "ag_non_bg_ws", status: "closed", workspaceId: "ws_non_bg", archivedAt: null },
      { id: "ag_repo_ws", status: "closed", workspaceId: "ws_repo", archivedAt: null },
      { id: "ag_sibling_ws", status: "closed", workspaceId: "ws_sibling", archivedAt: null },
      { id: "ag_shared_ws", status: "closed", workspaceId: "ws_shared", archivedAt: null },
      {
        id: "ag_other_occupant",
        status: "idle",
        workspaceId: "ws_shared",
        archivedAt: null,
      },
      {
        id: "ag_meta_mismatch_ws",
        status: "closed",
        workspaceId: "ws_meta_mismatch",
        archivedAt: null,
      },
      { id: "ag_agent_fail", status: "closed", workspaceId: "ws_agent_fail", archivedAt: null },
      { id: "ag_ws_fail", status: "closed", workspaceId: "ws_ws_fail", archivedAt: null },
      { id: "ag_user_manual", status: "closed", workspaceId: "ws_user_manual", archivedAt: null },
      { id: "ag_bot_primary", status: "closed", workspaceId: "ws_bot_primary", archivedAt: null },
      { id: "ag_pinned", status: "closed", workspaceId: "ws_pinned", archivedAt: null },
      { id: "ag_running", status: "running", workspaceId: "ws_running", archivedAt: null },
      { id: "ag_init", status: "initializing", workspaceId: "ws_init", archivedAt: null },
      {
        id: "ag_perm",
        status: "idle",
        pendingPermissions: [{ id: "p1" }],
        workspaceId: "ws_perm",
        archivedAt: null,
      },
      { id: "ag_open_task", status: "closed", workspaceId: "ws_open_task", archivedAt: null },
      { id: "ag_running_dsp", status: "closed", workspaceId: "ws_running_dsp", archivedAt: null },
      { id: "ag_new_stale", status: "closed", workspaceId: "ws_new_stale", archivedAt: null },
    ];

    type WorkspaceFixture = {
      background: boolean;
      archivedAt: string | null;
      metadata?: Record<string, string>;
      workspaceDirectory?: string;
      projectRootPath?: string;
      cwd?: string;
    };
    const workspaceMeta: Record<string, WorkspaceFixture> = {
      ws_ok_ded: { background: true, workspaceDirectory: botDir, archivedAt: null },
      ws_already_arch: { background: true, projectRootPath: botDir, archivedAt: null },
      ws_non_bg: { background: false, cwd: botDir, archivedAt: null },
      ws_repo: { background: true, cwd: repoDir, archivedAt: null },
      ws_sibling: { background: true, cwd: siblingDir, archivedAt: null },
      ws_shared: { background: true, cwd: botDir, archivedAt: null },
      ws_meta_mismatch: {
        background: true,
        cwd: botDir,
        archivedAt: null,
        metadata: { "team-collab.bot-id": "other-bot" },
      },
      ws_agent_fail: { background: true, cwd: botDir, archivedAt: null },
      ws_ws_fail: { background: true, cwd: botDir, archivedAt: null },
      ws_user_manual: { background: true, cwd: botDir, archivedAt: null },
      ws_new_stale: { background: true, cwd: botDir, archivedAt: null },
    };
    void otherBotDir;

    const archivedAgents: string[] = [];
    const archivedWorkspaces: string[] = [];
    const archiveWorkspaceCalls: Array<{ workspaceId: string; options: unknown }> = [];
    const listCalls: Array<Record<string, unknown>> = [];
    let failAgentOnce = true;
    let failWorkspaceOnce = true;
    let failList = false;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const mockPaseo = {
      agents: {
        list: async (opts?: { includeArchived?: boolean }) => {
          listCalls.push((opts ?? {}) as Record<string, unknown>);
          if (failList) throw new Error("daemon offline");
          const entries = opts?.includeArchived
            ? liveEntries
            : liveEntries.filter((e) => !e.archivedAt);
          return { entries, pageInfo: { hasNextPage: false, endCursor: null } };
        },
        ref: (agentId: string) => ({
          refresh: async () => {
            if (agentId === "ag_gone_404") {
              throw new Error("Agent not found (404)");
            }
            const found = liveEntries.find((e) => e.id === agentId);
            if (!found) throw new Error("Agent not found");
            return { agent: found };
          },
          archive: async () => {
            if (agentId === "ag_agent_fail" && failAgentOnce) {
              throw new Error("temporary socket hang up");
            }
            archivedAgents.push(agentId);
            const found = liveEntries.find((e) => e.id === agentId);
            if (found) found.archivedAt = iso(0);
            // Simulate Paseo agent.archive.after hook firing synchronously
            scopedRuntime.handleManagedAgentArchived(agentId, iso(0));
            return { archivedAt: iso(0) };
          },
        }),
      },
      workspaces: {
        ref: (workspaceId: string) => ({
          refresh: async () => {
            const ws = workspaceMeta[workspaceId];
            if (!ws) throw new Error("Workspace not found");
            return { workspace: ws };
          },
          archive: async (archiveOpts?: unknown) => {
            archiveWorkspaceCalls.push({ workspaceId, options: archiveOpts });
            if (workspaceId === "ws_ws_fail" && failWorkspaceOnce) {
              return { error: "temporary lock timeout" };
            }
            archivedWorkspaces.push(workspaceId);
            const ws = workspaceMeta[workspaceId];
            if (ws) ws.archivedAt = iso(0);
            return { workspaceId, archivedAt: iso(0) };
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    try {
      // 1. agents.list failure never throws and marks nothing
      failList = true;
      const failListRes = await scopedRuntime.syncSoftArchivedThreadsToHost(mockPaseo, {
        nowMs: baseTime,
      });
      expect(failListRes.syncedThreadIds).toEqual([]);
      expect(memoryStore.getThreadHostArchivedAt("thr_ok_ded")).toBeNull();
      failList = false;

      // 2. End-to-end sweepStaleDelegationThreads prioritizes newly soft-archived thread
      const sweepRes = await scopedRuntime.sweepStaleDelegationThreads(mockPaseo, baseTime);
      expect(sweepRes.archivedThreadIds).toEqual(["thr_new_stale"]);
      // Confirm agents.list never passes includeArchived: true
      expect(listCalls.length).toBeGreaterThan(0);
      expect(listCalls.every((req) => req.includeArchived !== true)).toBe(true);

      // Confirm host_archived_at set on eligible backlog items & terminal archivedReason = paseo_archived
      expect(memoryStore.getThread("thr_new_stale")?.archivedReason).toBe("paseo_archived");
      expect(memoryStore.getThreadHostArchivedAt("thr_new_stale")).not.toBeNull();
      expect(archivedAgents).toContain("ag_new_stale");
      expect(archivedWorkspaces).toContain("ws_new_stale");

      expect(memoryStore.getThread("thr_ok_ded")?.archivedReason).toBe("paseo_archived");
      expect(memoryStore.getThreadHostArchivedAt("thr_ok_ded")).not.toBeNull();
      expect(memoryStore.getThreadHostArchivedAt("thr_already_arch_ws")).not.toBeNull();
      expect(memoryStore.getThreadHostArchivePending("thr_already_arch_ws")).toBe(false);
      expect(memoryStore.getThreadHostArchivedAt("thr_gone_404")).not.toBeNull();

      // Confirm archived_reason='user' is NEVER archived on host (even if passed as priorityThreadId)
      await scopedRuntime.syncSoftArchivedThreadsToHost(mockPaseo, {
        priorityThreadIds: ["thr_user_manual"],
        nowMs: baseTime + 1_000,
      });
      expect(archivedAgents).not.toContain("ag_user_manual");
      expect(archivedWorkspaces).not.toContain("ws_user_manual");
      expect(memoryStore.getThread("thr_user_manual")?.archivedReason).toBe("user");
      expect(memoryStore.getThreadHostArchivedAt("thr_user_manual")).toBeNull();

      // Confirm workspaceDirectory / projectRootPath archived with { force: true }
      expect(archivedWorkspaces).toContain("ws_ok_ded");
      expect(archivedWorkspaces).toContain("ws_already_arch");
      expect(archiveWorkspaceCalls.find((c) => c.workspaceId === "ws_ok_ded")?.options).toEqual({
        force: true,
      });
      expect(
        archiveWorkspaceCalls.find((c) => c.workspaceId === "ws_already_arch")?.options,
      ).toEqual({ force: true });

      // Confirm workspace safety guards: agent archived, unsafe workspaces NOT archived
      expect(archivedAgents).toContain("ag_non_bg_ws");
      expect(archivedAgents).not.toContain("ag_already_arch_ws"); // already archived on host
      expect(archivedWorkspaces).toContain("ws_already_arch"); // orphan bg workspace cleaned up
      expect(archivedWorkspaces).not.toContain("ws_non_bg");
      expect(archivedWorkspaces).not.toContain("ws_repo");
      expect(archivedWorkspaces).not.toContain("ws_sibling");
      expect(archivedWorkspaces).not.toContain("ws_shared");
      expect(archivedWorkspaces).not.toContain("ws_meta_mismatch");

      // Confirm protected threads never touched
      for (const protectedAgent of [
        "ag_primary",
        "ag_bot_primary",
        "ag_pinned",
        "ag_running",
        "ag_init",
        "ag_perm",
        "ag_open_task",
        "ag_running_dsp",
      ]) {
        expect(archivedAgents).not.toContain(protectedAgent);
      }

      // Transient failures left host_archived_at = NULL, set host_archive_pending on agent-archived item, and entered persisted backoff
      expect(memoryStore.getThreadHostArchivedAt("thr_agent_fail")).toBeNull();
      expect(memoryStore.getThreadHostArchivedAt("thr_ws_fail")).toBeNull();
      expect(memoryStore.getThreadHostArchivePending("thr_ws_fail")).toBe(true);
      expect(memoryStore.getThreadHostArchiveNextRetryAt("thr_ws_fail")).not.toBeNull();
      expect(archivedAgents).toContain("ag_ws_fail");
      expect(archivedWorkspaces).not.toContain("ws_ws_fail");

      // Even if reconcileArchivedThreads flips thr_ws_fail to paseo_archived while workspace archive is pending,
      // host_archive_pending=1 keeps it eligible for retry!
      memoryStore.markThreadArchivedByAgentId("ag_ws_fail", iso(0));
      expect(memoryStore.getThread("thr_ws_fail")?.archivedReason).toBe("paseo_archived");
      expect(memoryStore.getThreadHostArchivePending("thr_ws_fail")).toBe(true);

      // 3. Backoff skips retry within 15 minutes (> interval) even when daemon recovers
      failAgentOnce = false;
      failWorkspaceOnce = false;
      const beforeRetryAgents = archivedAgents.length;
      const backoffRes = await scopedRuntime.syncSoftArchivedThreadsToHost(mockPaseo, {
        nowMs: baseTime + 15 * 60_000,
      });
      expect(backoffRes.syncedThreadIds).toEqual([]);
      expect(archivedAgents.length).toBe(beforeRetryAgents);

      // 4. After backoff expires (20 min base -> check at 25 min), both recover; ag_ws_fail is NOT re-archived!
      const wsFailAgentCountBefore = archivedAgents.filter((id) => id === "ag_ws_fail").length;
      const retryRes = await scopedRuntime.syncSoftArchivedThreadsToHost(mockPaseo, {
        nowMs: baseTime + 25 * 60_000,
      });
      expect(new Set(retryRes.syncedThreadIds)).toEqual(new Set(["thr_agent_fail", "thr_ws_fail"]));
      expect(archivedAgents.filter((id) => id === "ag_ws_fail").length).toBe(
        wsFailAgentCountBefore,
      );
      expect(archivedWorkspaces).toContain("ws_ws_fail");

      // 5. Rate limit: maxPerTick caps synced items per call
      expect(MAX_HOST_ARCHIVE_PER_TICK).toBe(25);
      for (let i = 0; i < 4; i += 1) {
        addThread({
          threadId: `thr_cap_${i}`,
          agentId: `ag_cap_${i}`,
          archivedAt: iso(-50 + i),
          archivedReason: "auto_stale",
        });
        liveEntries.push({
          id: `ag_cap_${i}`,
          status: "closed",
          workspaceId: `ws_cap_${i}`,
          archivedAt: null,
        });
        workspaceMeta[`ws_cap_${i}`] = { background: true, cwd: botDir, archivedAt: null };
      }
      const capRes = await scopedRuntime.syncSoftArchivedThreadsToHost(mockPaseo, {
        maxPerTick: 2,
        nowMs: baseTime + 30 * 60_000,
      });
      expect(capRes.syncedThreadIds).toEqual(["thr_cap_0", "thr_cap_1"]);

      // 6. Truncated agents.list (20 pages hitting cap) must NOT mark absent agents or archive workspaces
      addThread({
        threadId: "thr_trunc_absent",
        agentId: "ag_trunc_absent",
        archivedAt: iso(-40),
        archivedReason: "auto_stale",
      });
      addThread({
        threadId: "thr_trunc_present",
        agentId: "ag_trunc_present",
        archivedAt: iso(-39),
        archivedReason: "auto_stale",
      });
      const truncPaseo = {
        agents: {
          list: async (opts?: { page?: { cursor?: string } }) => {
            const pageNum = Number(opts?.page?.cursor ?? "0");
            return {
              entries:
                pageNum === 0
                  ? [
                      {
                        id: "ag_trunc_present",
                        status: "closed",
                        workspaceId: "ws_trunc_present",
                        archivedAt: null,
                      },
                    ]
                  : [],
              pageInfo: { hasNextPage: true, endCursor: String(pageNum + 1) },
            };
          },
          ref: (agentId: string) => ({
            archive: async () => {
              archivedAgents.push(agentId);
              return { archivedAt: iso(0) };
            },
          }),
        },
        workspaces: mockPaseo.workspaces,
      } as unknown as PluginHookContext["paseo"];
      workspaceMeta.ws_trunc_present = { background: true, cwd: botDir, archivedAt: null };
      const truncRes = await scopedRuntime.syncSoftArchivedThreadsToHost(truncPaseo, {
        priorityThreadIds: ["thr_trunc_absent", "thr_trunc_present"],
        maxPerTick: 2,
        nowMs: baseTime + 35 * 60_000,
      });
      expect(truncRes.skippedThreadIds).toContain("thr_trunc_absent");
      expect(truncRes.skippedThreadIds).toContain("thr_trunc_present");
      expect(memoryStore.getThreadHostArchivedAt("thr_trunc_absent")).toBeNull();
      expect(memoryStore.getThreadHostArchivedAt("thr_trunc_present")).toBeNull();
      expect(archivedWorkspaces).not.toContain("ws_trunc_present");

      const audits = ledger
        .queryAuditEvents({ category: "workspace_lifecycle", limit: 20 })
        .events.filter((e) => e.action === "bot.thread.host_archive_synced");
      expect(audits.length).toBeGreaterThanOrEqual(1);
    } finally {
      warnSpy.mockRestore();
      ledger.close();
    }
  });

  it("enforces active child guard, unverifiable fail-closed backoff, head-of-line persistence, initializing normalization, and cursor loop protection", async () => {
    const baseTime = Date.parse("2026-12-21T12:00:00.000Z");
    const iso = (minOffset: number) => new Date(baseTime + minOffset * 60_000).toISOString();

    const makeRuntime = () =>
      new BotRuntime({
        botStore,
        memoryStore,
        secretStore,
        getHostId: () => "host-1",
        getRosterMembers: () => [
          {
            id: "jerry",
            name: "Jerry",
            email: "jerry@acme.example",
            teams: ["core"],
            enabled: true,
          },
        ],
        getPolicies: () => ({
          enforceWorktreeOnCreate: true,
          botThreadTaskAutoArchiveHours: 24,
        }),
      });

    const rt1 = makeRuntime();
    const createdBot = (
      await rt1.createBot(
        {
          id: "guard-bot",
          name: "Guard Bot",
          templateId: "ops",
          scope: "team",
          actorMemberId: "jerry",
        },
        {
          providers: {
            snapshot: async () => ({
              entries: [
                { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
              ],
            }),
          },
          agents: {
            create: async () => ({ id: "ag_guard_primary" }),
            ref: () => ({ send: async () => {}, setTitle: async () => {} }),
          },
        } as unknown as PluginHookContext["paseo"],
      )
    ).summary.bot;
    const bot = botStore.upsertBot({
      ...createdBot,
      primaryAgentId: "ag_guard_primary",
    });
    const botDir = botStore.ensureBotDir(bot.id);

    const addThread = (
      threadId: string,
      agentId: string,
      archivedMinOffset: number | null,
      archivedReason: "auto_stale" | "tasks_completed" | null = "auto_stale",
      delegationSettledMinOffset: number | null = null,
    ) => {
      memoryStore.upsertThread({
        threadId,
        botId: bot.id,
        agentId,
        title: threadId,
        isPrimary: false,
        createdByMemberId: "jerry",
        createdAt: iso(-2000),
        lastActivityAt: iso(-2000),
        archivedAt: archivedMinOffset === null ? null : iso(archivedMinOffset),
        archivedReason: archivedMinOffset === null ? null : archivedReason,
        kind: "delegation",
        delegationSettledAt:
          delegationSettledMinOffset === null ? null : iso(delegationSettledMinOffset),
      });
    };

    // Child-agent guard cases
    addThread("thr_child_run", "ag_child_run", -100);
    addThread("thr_child_init", "ag_child_init", -99);
    addThread("thr_child_idle_lbl", "ag_child_idle_lbl", -98);
    addThread("thr_child_closed_ok", "ag_child_closed_ok", -97);
    // Initializing soft+host archive case (mixed case & whitespace)
    addThread("thr_soft_init", "ag_soft_init", null, null, -2000);
    addThread("thr_host_init", "ag_host_init", -96);
    // Unverifiable branches
    addThread("thr_no_refresh", "ag_no_refresh", -95);
    addThread("thr_ws_unverified", "ag_ws_unverified", -94);

    // Head-of-line queue: 4 blocked threads older than 1 eligible tail thread
    addThread("thr_hol_0", "ag_hol_0", -200);
    addThread("thr_hol_1", "ag_hol_1", -199);
    addThread("thr_hol_tail", "ag_hol_tail", -50);

    const liveEntries: Array<Record<string, unknown>> = [
      { id: "ag_child_run", status: "closed", workspaceId: "ws_child_run", archivedAt: null },
      {
        id: "ag_sub_run",
        status: "running",
        parentAgentId: "ag_child_run",
        archivedAt: null,
      },
      { id: "ag_child_init", status: "closed", workspaceId: "ws_child_init", archivedAt: null },
      {
        id: "ag_sub_init",
        status: "initializing",
        parentAgentId: "ag_child_init",
        archivedAt: null,
      },
      {
        id: "ag_child_idle_lbl",
        status: "closed",
        workspaceId: "ws_child_idle_lbl",
        archivedAt: null,
      },
      {
        id: "ag_sub_idle",
        status: "idle",
        labels: { "paseo.parent-agent-id": "ag_child_idle_lbl" },
        archivedAt: null,
      },
      {
        id: "ag_child_closed_ok",
        status: "closed",
        workspaceId: "ws_child_closed_ok",
        archivedAt: null,
      },
      {
        id: "ag_sub_closed",
        status: "closed",
        parentAgentId: "ag_child_closed_ok",
        pendingPermissions: [],
        waitingOn: 0,
        localWaitingOn: 0,
        requiresAttention: false,
        archivedAt: null,
      },
      { id: "ag_soft_init", status: " Initializing ", archivedAt: null },
      {
        id: "ag_host_init",
        status: " Initializing ",
        workspaceId: "ws_host_init",
        archivedAt: null,
      },
      {
        id: "ag_ws_unverified",
        status: "closed",
        workspaceId: "ws_unverified",
        archivedAt: null,
      },
      { id: "ag_hol_0", status: "running", workspaceId: "ws_hol_0", archivedAt: null },
      { id: "ag_hol_1", status: "running", workspaceId: "ws_hol_1", archivedAt: null },
      { id: "ag_hol_tail", status: "closed", workspaceId: "ws_hol_tail", archivedAt: null },
    ];

    const archivedAgents: string[] = [];
    const archivedWorkspaces: string[] = [];
    let workspaceVerified = false;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const mockPaseo = {
      agents: {
        list: async () => ({
          entries: liveEntries,
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (agentId: string) => {
          if (agentId === "ag_no_refresh") {
            return { archive: async () => ({ archivedAt: iso(0) }) };
          }
          return {
            refresh: async () => {
              const found = liveEntries.find((e) => e.id === agentId);
              if (!found) throw new Error("Agent not found");
              return { agent: found };
            },
            archive: async () => {
              archivedAgents.push(agentId);
              const found = liveEntries.find((e) => e.id === agentId);
              if (found) found.archivedAt = iso(0);
              return { archivedAt: iso(0) };
            },
          };
        },
      },
      workspaces: {
        ref: (workspaceId: string) => {
          if (workspaceId === "ws_unverified" && !workspaceVerified) {
            return {};
          }
          return {
            refresh: async () => ({
              workspace: { background: true, workspaceDirectory: botDir, archivedAt: null },
            }),
            archive: async () => {
              archivedWorkspaces.push(workspaceId);
              return { workspaceId, archivedAt: iso(0) };
            },
          };
        },
      },
    } as unknown as PluginHookContext["paseo"];

    try {
      // 1. Soft archive blocks " Initializing "
      const softRes = await rt1.sweepStaleDelegationThreads(mockPaseo, baseTime);
      expect(softRes.archivedThreadIds).not.toContain("thr_soft_init");
      expect(memoryStore.getThread("thr_soft_init")?.archivedAt).toBeNull();

      // 2. Host archive sync: active children & initializing block; historical closed child does NOT block;
      //    unverifiable refresh/workspace fail closed with persisted backoff; HOL skips persist retry and do not starve tail.
      const sync1 = await rt1.syncSoftArchivedThreadsToHost(mockPaseo, {
        maxPerTick: 10,
        nowMs: baseTime,
      });
      expect(sync1.syncedThreadIds).toContain("thr_child_closed_ok");
      expect(sync1.syncedThreadIds).toContain("thr_hol_tail");
      expect(archivedWorkspaces).toContain("ws_child_closed_ok");
      expect(archivedWorkspaces).toContain("ws_hol_tail");

      for (const blocked of [
        "ag_child_run",
        "ag_child_init",
        "ag_child_idle_lbl",
        "ag_host_init",
        "ag_hol_0",
        "ag_hol_1",
      ]) {
        expect(archivedAgents).not.toContain(blocked);
      }

      // Unverifiable branches never set host_archived_at
      expect(memoryStore.getThreadHostArchivedAt("thr_no_refresh")).toBeNull();
      expect(memoryStore.getThreadHostArchivedAt("thr_ws_unverified")).toBeNull();
      expect(memoryStore.getThreadHostArchivePending("thr_ws_unverified")).toBe(true);
      expect(memoryStore.getThreadHostArchiveNextRetryAt("thr_ws_unverified")).not.toBeNull();
      expect(memoryStore.getThreadHostArchiveNextRetryAt("thr_no_refresh")).not.toBeNull();
      expect(memoryStore.getThreadHostArchiveNextRetryAt("thr_hol_0")).not.toBeNull();
      expect(memoryStore.getThreadHostArchiveNextRetryAt("thr_hol_1")).not.toBeNull();

      // 3. Fresh runtime instance respects persisted host_archive_next_retry_at (> 15m interval)
      const rt2 = makeRuntime();
      workspaceVerified = true;
      const beforeRetryWsCount = archivedWorkspaces.length;
      const sync2 = await rt2.syncSoftArchivedThreadsToHost(mockPaseo, {
        maxPerTick: 10,
        nowMs: baseTime + 15 * 60_000,
      });
      expect(sync2.syncedThreadIds).toEqual([]);
      expect(archivedWorkspaces.length).toBe(beforeRetryWsCount);

      // 4. After backoff expires (20m base -> check at 25m) and workspace API recovers, thr_ws_unverified completes cleanly (without re-archiving agent)
      const wsUnvAgentCallsBefore = archivedAgents.filter((id) => id === "ag_ws_unverified").length;
      const sync3 = await rt2.syncSoftArchivedThreadsToHost(mockPaseo, {
        maxPerTick: 10,
        nowMs: baseTime + 25 * 60_000,
      });
      expect(sync3.syncedThreadIds).toContain("thr_ws_unverified");
      expect(archivedWorkspaces).toContain("ws_unverified");
      expect(archivedAgents.filter((id) => id === "ag_ws_unverified").length).toBe(
        wsUnvAgentCallsBefore,
      );
      expect(memoryStore.getThreadHostArchivePending("thr_ws_unverified")).toBe(false);

      // 5. Cursor loop in agents.list marks snapshot incomplete and fails closed
      addThread("thr_cursor_loop", "ag_cursor_loop", -40);
      const cursorLoopPaseo = {
        agents: {
          list: async () => ({
            entries: [
              {
                id: "ag_cursor_loop",
                status: "closed",
                workspaceId: "ws_cursor_loop",
                archivedAt: null,
              },
            ],
            pageInfo: { hasNextPage: true, endCursor: "loop-cursor" },
          }),
          ref: (agentId: string) => ({
            archive: async () => {
              archivedAgents.push(agentId);
              return { archivedAt: iso(0) };
            },
          }),
        },
        workspaces: mockPaseo.workspaces,
      } as unknown as PluginHookContext["paseo"];
      const loopRes = await rt2.syncSoftArchivedThreadsToHost(cursorLoopPaseo, {
        priorityThreadIds: ["thr_cursor_loop"],
        nowMs: baseTime + 30 * 60_000,
      });
      expect(loopRes.skippedThreadIds).toContain("thr_cursor_loop");
      expect(memoryStore.getThreadHostArchivedAt("thr_cursor_loop")).toBeNull();
      expect(archivedWorkspaces).not.toContain("ws_cursor_loop");

      // 6. workspaces_api_unavailable / workspace_ref_unavailable / workspace_archive_unavailable
      //    all fail closed with backoff and never write host_archived_at.
      const unavailWsCases: Array<{
        threadId: string;
        agentId: string;
        workspaceId: string;
        offset: number;
        workspaces: unknown;
      }> = [
        {
          threadId: "thr_ws_api_missing",
          agentId: "ag_ws_api_missing",
          workspaceId: "ws_api_missing",
          offset: -39,
          workspaces: undefined,
        },
        {
          threadId: "thr_ws_ref_null",
          agentId: "ag_ws_ref_null",
          workspaceId: "ws_ref_null",
          offset: -38,
          workspaces: { ref: () => null },
        },
        {
          threadId: "thr_ws_archive_missing",
          agentId: "ag_ws_archive_missing",
          workspaceId: "ws_archive_missing",
          offset: -37,
          workspaces: {
            ref: () => ({
              refresh: async () => ({
                workspace: { background: true, workspaceDirectory: botDir, archivedAt: null },
              }),
            }),
          },
        },
      ];
      for (const c of unavailWsCases) {
        addThread(c.threadId, c.agentId, c.offset);
        const res = await rt2.syncSoftArchivedThreadsToHost(
          {
            agents: {
              list: async () => ({
                entries: [
                  {
                    id: c.agentId,
                    status: "closed",
                    workspaceId: c.workspaceId,
                    archivedAt: iso(-5),
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              }),
            },
            workspaces: c.workspaces,
          } as unknown as PluginHookContext["paseo"],
          { priorityThreadIds: [c.threadId], nowMs: baseTime + 35 * 60_000 },
        );
        expect(res.failedThreadIds).toContain(c.threadId);
        expect(memoryStore.getThreadHostArchivedAt(c.threadId)).toBeNull();
        expect(memoryStore.getThreadHostArchiveNextRetryAt(c.threadId)).not.toBeNull();
      }

      // 7. Explicit { agent: null } marks gone; explicit { workspace: null } fails closed (retry)
      addThread("thr_agent_null_envelope", "ag_agent_null_envelope", -36);
      addThread("thr_ws_null_envelope", "ag_ws_null_envelope", -35);
      const nullEnvRes = await rt2.syncSoftArchivedThreadsToHost(
        {
          agents: {
            list: async () => ({
              entries: [
                {
                  id: "ag_ws_null_envelope",
                  status: "closed",
                  workspaceId: "ws_null_envelope",
                  archivedAt: iso(-5),
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            }),
            ref: () => ({
              refresh: async () => ({ agent: null }),
            }),
          },
          workspaces: {
            ref: () => ({
              refresh: async () => ({ workspace: null }),
            }),
          },
        } as unknown as PluginHookContext["paseo"],
        {
          priorityThreadIds: ["thr_agent_null_envelope", "thr_ws_null_envelope"],
          backfillPending: false,
          nowMs: baseTime + 40 * 60_000,
        },
      );
      expect(nullEnvRes.syncedThreadIds).toContain("thr_agent_null_envelope");
      expect(memoryStore.getThreadHostArchivedAt("thr_agent_null_envelope")).not.toBeNull();
      expect(nullEnvRes.failedThreadIds).toContain("thr_ws_null_envelope");
      expect(memoryStore.getThreadHostArchivedAt("thr_ws_null_envelope")).toBeNull();
      expect(memoryStore.getThreadHostArchiveNextRetryAt("thr_ws_null_envelope")).not.toBeNull();

      // 8. backfillPending: false syncs only priorityThreadIds and does not touch backlog
      addThread("thr_no_backfill_prio", "ag_no_backfill_prio", -34);
      addThread("thr_no_backfill_backlog", "ag_no_backfill_backlog", -33);
      const noBackfillRes = await rt2.syncSoftArchivedThreadsToHost(
        {
          agents: {
            list: async () => ({
              entries: [
                { id: "ag_no_backfill_prio", status: "closed", archivedAt: iso(-5) },
                { id: "ag_no_backfill_backlog", status: "closed", archivedAt: iso(-5) },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            }),
          },
        } as unknown as PluginHookContext["paseo"],
        {
          priorityThreadIds: ["thr_no_backfill_prio"],
          backfillPending: false,
          nowMs: baseTime + 45 * 60_000,
        },
      );
      expect(noBackfillRes.syncedThreadIds).toEqual(["thr_no_backfill_prio"]);
      expect(memoryStore.getThreadHostArchivedAt("thr_no_backfill_backlog")).toBeNull();

      // 9. activeRunThreadIds / activeRunAgentIds guard blocks host archive
      addThread("thr_active_run_thr", "ag_active_run_thr", -32);
      addThread("thr_active_run_ag", "ag_active_run_ag", -31);
      const rtInternals = rt2 as unknown as {
        activeRunThreadIds: Set<string>;
        activeRunAgentIds: Set<string>;
      };
      rtInternals.activeRunThreadIds.add("thr_active_run_thr");
      rtInternals.activeRunAgentIds.add("ag_active_run_ag");
      try {
        const activeRunRes = await rt2.syncSoftArchivedThreadsToHost(
          {
            agents: {
              list: async () => ({
                entries: [
                  { id: "ag_active_run_thr", status: "closed", archivedAt: null },
                  { id: "ag_active_run_ag", status: "closed", archivedAt: null },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              }),
              ref: (agentId: string) => ({
                archive: async () => {
                  archivedAgents.push(agentId);
                  return { archivedAt: iso(0) };
                },
              }),
            },
          } as unknown as PluginHookContext["paseo"],
          {
            priorityThreadIds: ["thr_active_run_thr", "thr_active_run_ag"],
            backfillPending: false,
            nowMs: baseTime + 50 * 60_000,
          },
        );
        expect(activeRunRes.skippedThreadIds).toEqual(
          expect.arrayContaining(["thr_active_run_thr", "thr_active_run_ag"]),
        );
        expect(archivedAgents).not.toContain("ag_active_run_thr");
        expect(archivedAgents).not.toContain("ag_active_run_ag");
        expect(memoryStore.getThreadHostArchivedAt("thr_active_run_thr")).toBeNull();
        expect(memoryStore.getThreadHostArchivedAt("thr_active_run_ag")).toBeNull();
      } finally {
        rtInternals.activeRunThreadIds.delete("thr_active_run_thr");
        rtInternals.activeRunAgentIds.delete("ag_active_run_ag");
      }

      // 10. DB-persisted active schedule/event run blocks host archive even when in-memory sets are empty
      addThread("thr_db_active_run", "ag_db_active_run", -30);
      const dbRunNowMs = baseTime + 55 * 60_000;
      memoryStore.recordTriggerRun(
        {
          runId: "run_host_archive_guard",
          botId: bot.id,
          source: "event",
          triggerId: "trg_host_archive_guard",
          status: "queued",
          summary: "Active run blocks host archive",
          threadId: "thr_db_active_run",
          createdAt: new Date(dbRunNowMs - 5 * 60_000).toISOString(),
        },
        {
          threadId: "thr_db_active_run",
          threadTitle: "Auto · thr_db_active_run",
          agentId: "ag_db_active_run",
          delivery: "dedicated",
          settlementStatus: "queued",
          settledAt: null,
        },
      );
      const dbActiveRunRes = await rt2.syncSoftArchivedThreadsToHost(
        {
          agents: {
            list: async () => ({
              entries: [{ id: "ag_db_active_run", status: "closed", archivedAt: null }],
              pageInfo: { hasNextPage: false, endCursor: null },
            }),
            ref: (agentId: string) => ({
              archive: async () => {
                archivedAgents.push(agentId);
                return { archivedAt: iso(0) };
              },
            }),
          },
        } as unknown as PluginHookContext["paseo"],
        {
          priorityThreadIds: ["thr_db_active_run"],
          backfillPending: false,
          nowMs: dbRunNowMs,
        },
      );
      expect(dbActiveRunRes.skippedThreadIds).toContain("thr_db_active_run");
      expect(archivedAgents).not.toContain("ag_db_active_run");
      expect(memoryStore.getThreadHostArchivedAt("thr_db_active_run")).toBeNull();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("BotRuntime reconcileArchivedThreads throttled background mode", () => {
  let tmpDir: string;
  let secretStore: SecretStore;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-reconcile-bg-"));
    secretStore = new SecretStore({ dataDir: tmpDir });
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
  });

  afterEach(() => {
    vi.useRealTimers();
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedBotWithThreads(botId: string, threadCount: number, prefix = botId) {
    botStore.upsertBot(
      makeBotDefinition({
        id: botId,
        name: `Bot ${botId}`,
        scope: "personal",
        ownerMemberId: "jerry",
        primaryAgentId: `${prefix}_ag_0`,
      }),
    );
    const createdAt = "2026-12-20T00:00:00.000Z";
    for (let i = 0; i < threadCount; i += 1) {
      memoryStore.upsertThread({
        threadId: `${prefix}_thr_${i}`,
        botId,
        agentId: `${prefix}_ag_${i}`,
        title: `Thread ${i}`,
        titleSource: "user",
        isPrimary: i === 0,
        createdByMemberId: "jerry",
        createdAt,
        lastActivityAt: createdAt,
      });
    }
  }

  it("keeps default sync mode blocking until missing threads finish refreshing", async () => {
    seedBotWithThreads("sync-bot", 2);
    let refreshResolved = false;
    const syncBrainChanges: string[] = [];
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      hostSnapshotService: new HostSnapshotService({ ttlMs: 2_000 }),
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
      onBrainStateChanged: (botId) => {
        syncBrainChanges.push(botId);
      },
    });
    const mockPaseo = {
      agents: {
        list: async () => ({
          entries: [],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: (agentId: string) => ({
          refresh: async () => {
            await Promise.resolve();
            refreshResolved = true;
            return {
              agent:
                agentId === "sync-bot_ag_0"
                  ? { archivedAt: "2026-12-28T01:00:00.000Z" }
                  : { archivedAt: null },
            };
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    try {
      await runtime.reconcileArchivedThreads("sync-bot", mockPaseo);
      expect(refreshResolved).toBe(true);
      expect(memoryStore.getThread("sync-bot_thr_0")?.archivedReason).toBe("paseo_archived");
      expect(memoryStore.getThread("sync-bot_thr_1")?.archivedAt).toBeNull();
      expect(syncBrainChanges).toEqual(["sync-bot"]);
    } finally {
      runtime.dispose();
    }
  });

  it("coalesces 6-bot fan-out to 1 agents.list, avoids sync blocking refresh, and enforces batch/concurrency/cooldown", async () => {
    const botIds = ["bot-1", "bot-2", "bot-3", "bot-4", "bot-5", "bot-6"];
    for (const botId of botIds) {
      seedBotWithThreads(botId, 10);
    }

    let listCalls = 0;
    const brainChanges: string[] = [];
    let inFlightRefreshes = 0;
    let maxInFlightRefreshes = 0;
    const refreshCallsByBot = new Map<string, string[]>();
    const pendingRefreshResolvers = new Map<
      string,
      (val: { agent: { archivedAt?: string | null } | null }) => void
    >();

    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      hostSnapshotService: new HostSnapshotService({ ttlMs: 2_000 }),
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
      onBrainStateChanged: (botId) => {
        brainChanges.push(botId);
      },
    });

    const mockPaseo = {
      agents: {
        list: async () => {
          listCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return {
            entries: [
              // Listed with archivedAt -> must be archived synchronously even in throttled_background mode
              { id: "bot-1_ag_0", status: "closed", archivedAt: "2026-12-28T05:00:00.000Z" },
            ],
            pageInfo: { hasMore: false, nextCursor: null },
          };
        },
        ref: (agentId: string) => ({
          refresh: async () => {
            const botId = agentId.split("_ag_")[0]!;
            const list = refreshCallsByBot.get(botId) ?? [];
            list.push(agentId);
            refreshCallsByBot.set(botId, list);
            inFlightRefreshes += 1;
            maxInFlightRefreshes = Math.max(maxInFlightRefreshes, inFlightRefreshes);
            try {
              return await new Promise<{ agent: { archivedAt?: string | null } | null }>(
                (resolve) => {
                  pendingRefreshResolvers.set(agentId, resolve);
                },
              );
            } finally {
              inFlightRefreshes -= 1;
            }
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    try {
      const baseNow = 100_000;
      await Promise.all(
        botIds.map((botId) =>
          runtime.reconcileArchivedThreads(botId, mockPaseo, {
            mode: "throttled_background",
            nowMs: baseNow,
          }),
        ),
      );

      // Single shared agents.list across all 6 bots
      expect(listCalls).toBe(1);
      // Listed archived thread archived synchronously
      expect(memoryStore.getThread("bot-1_thr_0")?.archivedReason).toBe("paseo_archived");
      // Background probes started, none blocked the caller promise
      expect(pendingRefreshResolvers.size).toBeGreaterThan(0);

      // Wait briefly for initial workers to kick in; confirm <= 3 concurrent per bot (wait: 6 bots run independently)
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(maxInFlightRefreshes).toBeLessThanOrEqual(6 * 3);

      // Calling again past cooldown while first batch is still in flight must hit single-flight
      await runtime.reconcileArchivedThreads("bot-2", mockPaseo, {
        mode: "throttled_background",
        nowMs: baseNow + 60_000,
      });
      expect(refreshCallsByBot.get("bot-2")?.length ?? 0).toBeLessThanOrEqual(3);

      // Drain all refresh promises: bot-1 probes return deleted (flip state), bot-2..6 return alive (no flip)
      let safety = 0;
      while (pendingRefreshResolvers.size > 0 && safety < 200) {
        safety += 1;
        for (const [agentId, resolve] of Array.from(pendingRefreshResolvers.entries())) {
          pendingRefreshResolvers.delete(agentId);
          if (agentId.startsWith("bot-1_")) {
            resolve({ agent: null });
          } else {
            resolve({ agent: { archivedAt: null } });
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      // Each bot probes at most 5 threads per batch
      for (const botId of botIds) {
        expect(refreshCallsByBot.get(botId)?.length ?? 0).toBeLessThanOrEqual(5);
      }
      expect(refreshCallsByBot.get("bot-1")?.length).toBe(5);
      expect(refreshCallsByBot.get("bot-2")?.length).toBe(5);

      // Only bot-1 flipped state (once synchronously via listed archivedAt, once via background probe)
      expect(brainChanges).toEqual(["bot-1", "bot-1"]);

      // Within 30s cooldown: calling bot-2 again triggers 0 additional probes
      await runtime.reconcileArchivedThreads("bot-2", mockPaseo, {
        mode: "throttled_background",
        nowMs: baseNow + 10_000,
      });
      expect(refreshCallsByBot.get("bot-2")?.length).toBe(5);

      // After 30s cooldown: calling bot-2 triggers the next batch (capped at <= 5)
      await runtime.reconcileArchivedThreads("bot-2", mockPaseo, {
        mode: "throttled_background",
        nowMs: baseNow + 30_001,
      });
      let safety2 = 0;
      while (pendingRefreshResolvers.size > 0 && safety2 < 50) {
        safety2 += 1;
        for (const [agentId, resolve] of Array.from(pendingRefreshResolvers.entries())) {
          pendingRefreshResolvers.delete(agentId);
          resolve({ agent: { archivedAt: null } });
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(refreshCallsByBot.get("bot-2")?.length).toBe(10);
      expect(brainChanges).toEqual(["bot-1", "bot-1"]);
    } finally {
      runtime.dispose();
    }
  });

  it("enforces per-bot concurrency <= 3, 3s per-probe timeout, and fails closed on incomplete snapshots", async () => {
    vi.useFakeTimers();
    seedBotWithThreads("timeout-bot", 6);
    seedBotWithThreads("incomplete-bot", 3);

    let inFlight = 0;
    let peakInFlight = 0;
    let timeoutBotRefreshes = 0;
    let incompleteBotRefreshes = 0;
    const brainChanges: string[] = [];

    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      hostSnapshotService: new HostSnapshotService({ ttlMs: 0 }),
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
      onBrainStateChanged: (botId) => brainChanges.push(botId),
    });

    const completePaseo = {
      agents: {
        list: async () => ({
          entries: [],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: () => ({
          refresh: () => {
            timeoutBotRefreshes += 1;
            inFlight += 1;
            peakInFlight = Math.max(peakInFlight, inFlight);
            return new Promise<never>(() => {
              // Never resolves; must hit 3s timeout cleanly
            });
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const incompletePaseo = {
      agents: {
        list: async () => ({
          entries: [],
          pageInfo: { hasMore: true, nextCursor: "loop-cursor" },
        }),
        ref: () => ({
          refresh: async () => {
            incompleteBotRefreshes += 1;
            return { agent: null };
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    try {
      // Incomplete snapshot (cursor cycle on second page): fail-closed
      let pageCall = 0;
      const cyclicPaseo = {
        agents: {
          list: async () => {
            pageCall += 1;
            if (pageCall === 1) {
              return { entries: [], pageInfo: { hasMore: true, nextCursor: "c1" } };
            }
            return { entries: [], pageInfo: { hasMore: true, nextCursor: "c1" } };
          },
          ref: incompletePaseo.agents.ref,
        },
      } as unknown as PluginHookContext["paseo"];

      await runtime.reconcileArchivedThreads("incomplete-bot", cyclicPaseo, {
        mode: "throttled_background",
        nowMs: 1_000,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(incompleteBotRefreshes).toBe(0);
      expect(memoryStore.getThread("incomplete-bot_thr_0")?.archivedAt).toBeNull();

      // Hung probes: concurrency capped at 3, batch capped at 5, each times out at 3s
      await runtime.reconcileArchivedThreads("timeout-bot", completePaseo, {
        mode: "throttled_background",
        nowMs: 2_000,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(peakInFlight).toBe(3);
      expect(timeoutBotRefreshes).toBe(3);

      // Advance past first 3s timeout -> remaining 2 threads start (total 5)
      await vi.advanceTimersByTimeAsync(3_000);
      expect(timeoutBotRefreshes).toBe(5);
      // Advance past second 3s timeout -> batch completes without flipping state or leaking timers
      await vi.advanceTimersByTimeAsync(3_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(brainChanges).toEqual([]);
      expect(memoryStore.getThread("timeout-bot_thr_0")?.archivedAt).toBeNull();
    } finally {
      runtime.dispose();
    }
  });

  it("fails closed on sendMessage when explicit threadId is missing, cross-bot, or soft-archived with reopenSoftArchived=false", async () => {
    const sentMessages: Array<{ agentId: string; text: string }> = [];
    const targetBot = makeBotDefinition({
      id: "strict-bot",
      name: "Strict Bot",
      scope: "personal",
      ownerMemberId: "jerry",
      primaryAgentId: "ag_strict_primary",
    });
    const otherBot = makeBotDefinition({
      id: "other-bot",
      name: "Other Bot",
      scope: "personal",
      ownerMemberId: "jerry",
      primaryAgentId: "ag_other_primary",
    });
    botStore.upsertBot(targetBot);
    botStore.upsertBot(otherBot);

    const now = "2026-12-31T08:00:00.000Z";
    memoryStore.upsertThread({
      threadId: "thr_strict_primary",
      botId: targetBot.id,
      agentId: "ag_strict_primary",
      title: "Primary",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: now,
      lastActivityAt: now,
    });
    memoryStore.upsertThread({
      threadId: "thr_strict_human",
      botId: targetBot.id,
      agentId: "ag_strict_human",
      title: "Latest Human",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: now,
      lastActivityAt: "2026-12-31T09:00:00.000Z",
    });
    memoryStore.upsertThread({
      threadId: "thr_strict_archived",
      botId: targetBot.id,
      agentId: "ag_strict_archived",
      title: "Archived",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: now,
      lastActivityAt: now,
      archivedAt: now,
      archivedReason: "user",
    });
    memoryStore.upsertThread({
      threadId: "thr_strict_rollover",
      botId: targetBot.id,
      agentId: "ag_strict_rollover",
      title: "Rollover Archived",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: now,
      lastActivityAt: now,
      archivedAt: now,
      archivedReason: "rollover" as never,
    });
    memoryStore.upsertThread({
      threadId: "thr_other_bot",
      botId: otherBot.id,
      agentId: "ag_other_primary",
      title: "Other Bot Thread",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: now,
      lastActivityAt: now,
    });

    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      hostSnapshotService: new HostSnapshotService({ ttlMs: 0 }),
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
    });
    const mockPaseo = {
      agents: {
        ref: (agentId: string) => ({
          send: async (text: string) => {
            sentMessages.push({ agentId, text });
          },
          refresh: async () => ({ agent: { archivedAt: null } }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    try {
      await expect(
        runtime.sendMessage(
          {
            botId: targetBot.id,
            threadId: "thr_does_not_exist",
            actorMemberId: "jerry",
            text: "Should fail closed (missing)",
          },
          mockPaseo,
        ),
      ).rejects.toThrow(/refusing to fall back/i);

      await expect(
        runtime.sendMessage(
          {
            botId: targetBot.id,
            threadId: "thr_other_bot",
            actorMemberId: "jerry",
            text: "Should fail closed (cross-bot)",
          },
          mockPaseo,
        ),
      ).rejects.toThrow(/refusing to fall back/i);

      await expect(
        runtime.sendMessage(
          {
            botId: targetBot.id,
            threadId: "thr_strict_archived",
            actorMemberId: "jerry",
            text: "Should fail closed (archived, no reopen)",
            reopenSoftArchived: false,
          },
          mockPaseo,
        ),
      ).rejects.toThrow(/refusing to fall back/i);

      await expect(
        runtime.sendMessage(
          {
            botId: targetBot.id,
            threadId: "thr_strict_rollover",
            actorMemberId: "jerry",
            text: "Should fail closed (rollover reason not reopenable)",
            reopenSoftArchived: true,
          },
          mockPaseo,
        ),
      ).rejects.toThrow(/refusing to fall back/i);

      expect(sentMessages).toEqual([]);

      // Concurrent reopen TOCTOU: another request reopens the thread while reopenThreadIfSoftArchived skips it
      const origReopen = runtime.reopenThreadIfSoftArchived.bind(runtime);
      runtime.reopenThreadIfSoftArchived = async () => {
        memoryStore.setThreadArchived("thr_strict_archived", false);
        return {
          reopenedThreadIds: [],
          reopenedBotIds: [],
          paseoArchivedThreadIds: [],
        };
      };
      try {
        const reopenedRes = await runtime.sendMessage(
          {
            botId: targetBot.id,
            threadId: "thr_strict_archived",
            actorMemberId: "jerry",
            text: "Should succeed after concurrent reopen",
            reopenSoftArchived: true,
          },
          mockPaseo,
        );
        expect(reopenedRes.threadId).toBe("thr_strict_archived");
        expect(sentMessages).toEqual([
          { agentId: "ag_strict_archived", text: "Should succeed after concurrent reopen" },
        ]);
      } finally {
        runtime.reopenThreadIfSoftArchived = origReopen;
      }
    } finally {
      runtime.dispose();
    }
  });
});
