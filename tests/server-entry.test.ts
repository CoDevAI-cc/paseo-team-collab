// @vitest-environment node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginCleanup, PluginRpcContract, SettingsDefinition } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import {
  TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY,
  TEAM_COLLAB_ATTACHED_BOTS_META_KEY,
} from "../shared/bots.js";
import { captureReadonlyBaseline, clearReadonlyViolationDedup } from "../server/dispatch-guards.js";
import { UsageLedger } from "../server/usage-ledger.js";
import * as Contracts from "../shared/contracts.js";
import {
  appearanceSettings,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  groupsSettings,
  sidebarDevicePreferencesSettings,
  TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
  TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY,
  TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY,
  TEAM_COLLAB_INTERNAL_META_KEY,
  TEAM_COLLAB_INTERNAL_NAMING_VALUE,
  TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE,
  TEAM_COLLAB_MODE_GUARD_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  TEAM_COLLAB_ROUTING_META_KEY,
  TEAM_COLLAB_TASK_ID_META_KEY,
  teamCollabBotsTaskGetRpc,
  teamCollabBotsTasksEventsSubscription,
  teamCollabBotsTasksListRpc,
  teamCollabBotsTopologyRpc,
  teamCollabModelRoutingPoolInspectRpc,
  teamCollabModelRoutingPreviewRpc,
  teamCollabSettings,
} from "../shared/contracts.js";
import * as Settings from "../shared/settings.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const RPC_NAME_PATTERN = /^[a-z][a-z0-9._-]*$/;

function isSettingsDefinition(value: unknown): value is SettingsDefinition {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    (candidate.scope === "host" || candidate.scope === "device") &&
    typeof candidate.version === "number" &&
    typeof candidate.schema === "object" &&
    candidate.schema !== null
  );
}

function isRpcContract(value: unknown): value is PluginRpcContract {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.name === "string" &&
    typeof candidate.input === "object" &&
    candidate.input !== null &&
    typeof candidate.output === "object" &&
    candidate.output !== null
  );
}

function isSubscriptionContract(value: unknown): value is { name: string } {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.name === "string" &&
    typeof candidate.input === "object" &&
    candidate.input !== null &&
    typeof candidate.event === "object" &&
    candidate.event !== null &&
    !("output" in candidate)
  );
}

function createMockServer() {
  const registeredSettings: SettingsDefinition[] = [];
  const registeredRpcs = new Map<string, PluginRpcContract>();
  const registeredRpcHandlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const registeredSubscriptionHandlers = new Map<
    string,
    (input: unknown, ctx: { push: (event: unknown) => void; signal: AbortSignal }) => unknown
  >();
  const registeredHooks = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();
  const settingsSubscribers = new Map<
    string,
    Array<(state: { status: "ready"; revision: string; values: Record<string, unknown> }) => void>
  >();
  const pendingReads: Promise<unknown>[] = [];

  const server: PluginServerContext = {
    registerSettings(definition) {
      registeredSettings.push(definition);
      return {
        read: () => {
          const p = Promise.resolve({
            status: "ready" as const,
            revision: "rev_1",
            values: definition.schema.parse(DEFAULT_TEAM_COLLAB_SETTINGS),
          });
          pendingReads.push(p);
          return p;
        },
        subscribe: (cb) => {
          const list = settingsSubscribers.get(definition.id) ?? [];
          list.push(
            cb as (state: {
              status: "ready";
              revision: string;
              values: Record<string, unknown>;
            }) => void,
          );
          settingsSubscribers.set(definition.id, list);
          return () => {};
        },
      };
    },
    handle(contract, handler) {
      if ("output" in contract) {
        registeredRpcs.set(contract.name, contract);
        registeredRpcHandlers.set(
          contract.name,
          handler as (input: unknown, ctx: unknown) => unknown,
        );
      } else {
        registeredSubscriptionHandlers.set(
          contract.name,
          handler as (
            input: unknown,
            ctx: { push: (event: unknown) => void; signal: AbortSignal },
          ) => unknown,
        );
      }
    },
    addHook(name, handler) {
      const list = registeredHooks.get(name) ?? [];
      list.push(handler as (payload: unknown, ctx: unknown) => unknown);
      registeredHooks.set(name, list);
      return () => {};
    },
    on() {
      return () => {};
    },
    before() {
      return () => {};
    },
    registerProvider() {},
    registerUsageSource() {},
    registerWorktreeManager() {
      return () => {};
    },
    registerTunnelProvider() {
      return () => {};
    },
    notifications: {
      send: async () => ({ status: "deduplicated" }),
    },
  };

  return {
    server,
    registeredSettings,
    registeredRpcs,
    registeredRpcHandlers,
    registeredSubscriptionHandlers,
    registeredHooks,
    settingsSubscribers,
    flushInitialReads: async () => {
      await Promise.allSettled(pendingReads);
      await new Promise((resolve) => setTimeout(resolve, 25));
    },
  };
}

describe("index.server.ts entry point", () => {
  let tmpDir: string;
  let teardown: PluginCleanup | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-server-entry-"));
    teardown = undefined;
  });

  afterEach(async () => {
    if (typeof teardown === "function") {
      await teardown();
      teardown = undefined;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("registers all host-scoped settings, excludes device-scoped settings, registers every exported RPC with valid names, and tears down cleanly", async () => {
    const mock = createMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });

    // Collect every defineSettings definition exported from shared/
    const sharedSettingsById = new Map<string, SettingsDefinition>();
    for (const exported of [...Object.values(Settings), ...Object.values(Contracts)]) {
      if (isSettingsDefinition(exported)) {
        sharedSettingsById.set(exported.id, exported);
      }
    }

    const hostSettings = [...sharedSettingsById.values()].filter((s) => s.scope === "host");
    const deviceSettings = [...sharedSettingsById.values()].filter((s) => s.scope === "device");

    expect(hostSettings.map((s) => s.id)).toContain(teamCollabSettings.id);
    expect(hostSettings.map((s) => s.id)).toContain(groupsSettings.id);
    expect(hostSettings.map((s) => s.id)).toContain(appearanceSettings.id);
    expect(deviceSettings.map((s) => s.id)).toContain(sidebarDevicePreferencesSettings.id);

    const registeredSettingsIds = mock.registeredSettings.map((s) => s.id);
    for (const hostDef of hostSettings) {
      expect(registeredSettingsIds).toContain(hostDef.id);
    }
    for (const deviceDef of deviceSettings) {
      expect(registeredSettingsIds).not.toContain(deviceDef.id);
    }

    // Collect every *Rpc contract exported from shared/contracts.ts
    const exportedRpcs = Object.entries(Contracts)
      .filter(([exportName, value]) => exportName.endsWith("Rpc") && isRpcContract(value))
      .map(([, value]) => value as PluginRpcContract);

    expect(exportedRpcs.length).toBeGreaterThan(0);

    for (const rpc of exportedRpcs) {
      expect(rpc.name).toMatch(RPC_NAME_PATTERN);
      expect(mock.registeredRpcs.has(rpc.name)).toBe(true);
    }

    for (const registeredName of mock.registeredRpcs.keys()) {
      expect(registeredName).toMatch(RPC_NAME_PATTERN);
    }

    expect(mock.registeredRpcs.size).toBe(exportedRpcs.length);

    // Collect every *Subscription contract exported from shared/contracts.ts (re-exporting shared/bot-contracts.ts)
    const exportedSubscriptions = Object.entries(Contracts)
      .filter(
        ([exportName, value]) =>
          exportName.endsWith("Subscription") && isSubscriptionContract(value),
      )
      .map(([, value]) => value as { name: string });

    expect(exportedSubscriptions.length).toBeGreaterThan(0);

    for (const sub of exportedSubscriptions) {
      expect(sub.name).toMatch(RPC_NAME_PATTERN);
      expect(mock.registeredSubscriptionHandlers.has(sub.name)).toBe(true);
    }

    for (const registeredSubName of mock.registeredSubscriptionHandlers.keys()) {
      expect(registeredSubName).toMatch(RPC_NAME_PATTERN);
    }

    expect(mock.registeredSubscriptionHandlers.size).toBe(exportedSubscriptions.length);

    // Wait for background initialSettingsReady before teardown & temp dir cleanup
    await mock.flushInitialReads();

    expect(typeof teardown).toBe("function");
    await teardown?.();
    teardown = undefined;
  });

  it("bridges validated team-collab.task-id labels to metadata in agent.create.before without weakening internal skips or dropping upstream fields", async () => {
    const mock = createMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();

    const beforeHook = mock.registeredHooks.get("agent.create.before")?.[0];
    expect(beforeHook).toBeTypeOf("function");

    const baseConfig = { provider: "codex/gpt-5", cwd: tmpDir };
    const ctxEmpty = { paseo: {} };

    // 1. Background agent bridges exact label key while preserving existing metadata and config
    const bgRes = (await beforeHook!(
      {
        request: {
          config: baseConfig,
          workspaceId: "ws-bg-1",
          background: true,
          metadata: { existing: "yes" },
          labels: { [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_bg_1" },
        },
      },
      ctxEmpty,
    )) as { config?: unknown; metadata?: Record<string, unknown> } | undefined;
    expect(bgRes?.config).toEqual(baseConfig);
    expect(bgRes?.metadata).toEqual({
      existing: "yes",
      [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_bg_1",
    });

    // 2. Background agent bridges quoted label key
    const bgQuoted = (await beforeHook!(
      {
        request: {
          config: baseConfig,
          workspaceId: "ws-bg-2",
          background: true,
          metadata: {},
          labels: { '"team-collab.task-id"': "tsk_bg_quoted" },
        },
      },
      ctxEmpty,
    )) as { metadata?: Record<string, unknown> } | undefined;
    expect(bgQuoted?.metadata?.[TEAM_COLLAB_TASK_ID_META_KEY]).toBe("tsk_bg_quoted");

    // 3. Background agent with matching metadata already set -> no-op
    const bgAlready = await beforeHook!(
      {
        request: {
          config: baseConfig,
          workspaceId: "ws-bg-3",
          background: true,
          metadata: { [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_already" },
          labels: { [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_already" },
        },
      },
      ctxEmpty,
    );
    expect(bgAlready).toBeUndefined();

    // 4. Background agent with invalid non-ID label -> no-op
    const bgInvalid = await beforeHook!(
      {
        request: {
          config: baseConfig,
          workspaceId: "ws-bg-4",
          background: true,
          metadata: {},
          labels: { [TEAM_COLLAB_TASK_ID_META_KEY]: "bad id!" },
        },
      },
      ctxEmpty,
    );
    expect(bgInvalid).toBeUndefined();

    // 5. Internal / optimizer / managed bot / naming-internal skip bridging even when label is present
    const skippedCases = [
      { internal: true, metadata: {}, labels: { [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_skip_1" } },
      {
        metadata: {},
        labels: {
          [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE,
          [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_skip_2",
        },
      },
      {
        metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "conductor-1" },
        labels: { [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_skip_3" },
      },
      {
        metadata: {},
        labels: {
          [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_NAMING_VALUE,
          [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_skip_4",
        },
      },
    ];
    for (const reqCase of skippedCases) {
      const skipped = await beforeHook!(
        {
          request: {
            config: baseConfig,
            workspaceId: "ws-skip",
            ...reqCase,
          },
        },
        ctxEmpty,
      );
      expect(skipped).toBeUndefined();
    }

    // 6. Foreground agent with no upstream modification still bridges task-id metadata
    const fgNoUpstream = (await beforeHook!(
      {
        request: {
          config: baseConfig,
          workspaceId: "ws-fg-1",
          background: false,
          metadata: { note: "keep" },
          labels: { [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_fg_1" },
        },
      },
      ctxEmpty,
    )) as { config?: unknown; metadata?: Record<string, unknown> } | undefined;
    expect(fgNoUpstream?.config).toEqual(baseConfig);
    expect(fgNoUpstream?.metadata).toEqual({
      note: "keep",
      [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_fg_1",
    });

    // 7. Foreground agent merges bridged task-id with upstream attributionGuard owner metadata
    const inheritedOwner = {
      id: "alice",
      name: "Alice",
      email: "alice@acme.example",
      kind: "member",
      assignedAt: "2026-12-18T00:00:00.000Z",
    };
    const fgMerged = (await beforeHook!(
      {
        request: {
          config: baseConfig,
          workspaceId: "ws-fg-owner",
          metadata: { keep: "true" },
          labels: { [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_fg_2" },
        },
      },
      {
        paseo: {
          workspaces: {
            ref: () => ({
              refresh: async () => ({
                id: "ws-fg-owner",
                metadata: { [TEAM_COLLAB_OWNER_META_KEY]: inheritedOwner },
              }),
              current: () => ({
                id: "ws-fg-owner",
                metadata: { [TEAM_COLLAB_OWNER_META_KEY]: inheritedOwner },
              }),
            }),
          },
        },
      },
    )) as { config?: unknown; metadata?: Record<string, unknown> } | undefined;
    expect(fgMerged?.config).toEqual(baseConfig);
    expect(fgMerged?.metadata).toMatchObject({
      keep: "true",
      [TEAM_COLLAB_OWNER_META_KEY]: inheritedOwner,
      [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_fg_2",
    });
  });

  it("keeps background child agents with agentId tracked through agent.create.before -> agent.create.after -> agent.turn.after", async () => {
    const seedStore = new BotStore({ dataDir: tmpDir });
    seedStore.upsertBot(
      makeBotDefinition({
        id: "conductor-bg-e2e",
        name: "BG E2E Bot",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
        primaryAgentId: "ag_parent_bg_e2e",
      }),
    );
    const seedMemory = new BotMemoryStore(seedStore);
    seedMemory.upsertThread({
      threadId: "thr_bg_e2e",
      botId: "conductor-bg-e2e",
      agentId: "ag_parent_bg_e2e",
      title: "Main",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-18T00:00:00.000Z",
      lastActivityAt: "2026-12-18T00:00:00.000Z",
    });
    const seededTask = seedMemory.createTask({
      title: "Seeded BG E2E task",
      status: "pending",
      ownerBotId: "conductor-bg-e2e",
      requesterKind: "member",
      requesterId: "alice",
      autoCreated: false,
    });
    seedMemory.close();

    const mock = createMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();

    const subHandler = mock.registeredSubscriptionHandlers.get(
      teamCollabBotsTasksEventsSubscription.name,
    );
    expect(subHandler).toBeTypeOf("function");
    const pushedEvents: Array<{ taskId?: string | null; eventKind?: string }> = [];
    const ac = new AbortController();
    subHandler!(
      { botId: "conductor-bg-e2e" },
      {
        push: (ev) => {
          pushedEvents.push(ev as { taskId?: string | null; eventKind?: string });
        },
        signal: ac.signal,
      },
    );

    const beforeHook = mock.registeredHooks.get("agent.create.before")?.[0];
    const afterHook = mock.registeredHooks.get("agent.create.after")?.[0];
    const turnAfterHook = mock.registeredHooks.get("agent.turn.after")?.[0];
    expect(beforeHook).toBeTypeOf("function");
    expect(afterHook).toBeTypeOf("function");
    expect(turnAfterHook).toBeTypeOf("function");
    const getTaskHandler = mock.registeredRpcHandlers.get(teamCollabBotsTaskGetRpc.name)!;
    const listTasksHandler = mock.registeredRpcHandlers.get(teamCollabBotsTasksListRpc.name)!;

    const baseConfig = { provider: "codex/gpt-5", cwd: tmpDir };
    const ctxEmpty = { paseo: {} };

    // Step 1: agent.create.before with agentId + background: true bridges task-id without marking agent internal
    const beforeRes = (await beforeHook!(
      {
        request: {
          agentId: "ag_bg_e2e_child",
          config: baseConfig,
          workspaceId: "ws-e2e",
          background: true,
          metadata: {},
          labels: { [TEAM_COLLAB_TASK_ID_META_KEY]: seededTask.taskId },
        },
      },
      ctxEmpty,
    )) as { metadata?: Record<string, unknown> } | undefined;
    expect(beforeRes?.metadata?.[TEAM_COLLAB_TASK_ID_META_KEY]).toBe(seededTask.taskId);

    // Step 2: agent.create.after binds existing task without creating a duplicate
    await afterHook!(
      {
        agent: {
          id: "ag_bg_e2e_child",
          title: "BG Worker",
          workspaceId: "ws-e2e",
          parentAgentId: "ag_parent_bg_e2e",
          provider: "codex/gpt-5",
          cwd: tmpDir,
          background: true,
          metadata: beforeRes?.metadata ?? {},
        },
      },
      ctxEmpty,
    );

    const detail = (await getTaskHandler(
      { actorMemberId: "alice", taskId: seededTask.taskId },
      ctxEmpty,
    )) as {
      found: boolean;
      detail: {
        task: {
          status: string;
          links: Array<{ kind: string; targetId: string }>;
        };
      } | null;
    };
    expect(detail.found).toBe(true);
    expect(detail.detail?.task.status).toBe("in_progress");
    expect(
      detail.detail?.task.links.some((l) => l.kind === "agent" && l.targetId === "ag_bg_e2e_child"),
    ).toBe(true);

    const listed = (await listTasksHandler(
      { actorMemberId: "alice", botId: "conductor-bg-e2e" },
      ctxEmpty,
    )) as { tasks: Array<{ taskId: string }> };
    expect(listed.tasks).toHaveLength(1);

    // Step 3: agent.turn.after is NOT short-circuited by namingManager.isInternalAgent
    pushedEvents.length = 0;
    await turnAfterHook!(
      {
        agent: {
          id: "ag_bg_e2e_child",
          title: "BG Worker",
          workspaceId: "ws-e2e",
          parentAgentId: "ag_parent_bg_e2e",
          provider: "codex/gpt-5",
          cwd: tmpDir,
          background: true,
          metadata: beforeRes?.metadata ?? {},
        },
        turnId: "turn_bg_1",
        outcome: { kind: "completed" },
      },
      ctxEmpty,
    );
    expect(pushedEvents).toContainEqual(
      expect.objectContaining({ taskId: seededTask.taskId, eventKind: "updated" }),
    );
    ac.abort();
  });

  it("reopens soft-archived bot threads on non-automated agent.turn.before while leaving paseo_archived closed", async () => {
    const seedStore = new BotStore({ dataDir: tmpDir });
    seedStore.upsertBot(
      makeBotDefinition({
        id: "turn-reopen-bot",
        name: "Turn Reopen Bot",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
        primaryAgentId: "ag_turn_pri",
      }),
    );
    const seedMemory = new BotMemoryStore(seedStore);
    const ts = "2026-12-18T00:00:00.000Z";
    seedMemory.upsertThread({
      threadId: "thr_turn_pri",
      botId: "turn-reopen-bot",
      agentId: "ag_turn_pri",
      title: "Primary",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    seedMemory.upsertThread({
      threadId: "thr_turn_completed",
      botId: "turn-reopen-bot",
      agentId: "ag_turn_completed",
      title: "Completed Thread",
      isPrimary: false,
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
      archivedAt: ts,
      archivedReason: "tasks_completed",
    });
    seedMemory.upsertThread({
      threadId: "thr_turn_dead",
      botId: "turn-reopen-bot",
      agentId: "ag_turn_dead",
      title: "Dead Thread",
      isPrimary: false,
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
      archivedAt: ts,
      archivedReason: "paseo_archived",
    });
    seedMemory.close();

    const mock = createMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();

    const turnBeforeHook = mock.registeredHooks.get("agent.turn.before")?.[0];
    expect(turnBeforeHook).toBeTypeOf("function");

    await turnBeforeHook!(
      {
        agent: {
          id: "ag_turn_completed",
          title: "Completed Thread",
          workspaceId: null,
          parentAgentId: null,
          provider: "codex/gpt-5",
          cwd: tmpDir,
          background: false,
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "turn-reopen-bot" },
        },
        turnId: "turn_reopen_1",
      },
      { paseo: {} },
    );
    await turnBeforeHook!(
      {
        agent: {
          id: "ag_turn_dead",
          title: "Dead Thread",
          workspaceId: null,
          parentAgentId: null,
          provider: "codex/gpt-5",
          cwd: tmpDir,
          background: false,
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "turn-reopen-bot" },
        },
        turnId: "turn_dead_1",
      },
      { paseo: {} },
    );

    const verifyStore = new BotStore({ dataDir: tmpDir });
    const verifyMemory = new BotMemoryStore(verifyStore);
    expect(verifyMemory.getThread("thr_turn_completed")?.archivedAt).toBeNull();
    expect(verifyMemory.getThread("thr_turn_dead")?.archivedReason).toBe("paseo_archived");
    verifyMemory.close();
  });

  it("L3: records policy.update audit diff when botThreadTaskAutoArchiveHours changes", async () => {
    const mock = createMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();

    const subs = mock.settingsSubscribers.get(teamCollabSettings.id) ?? [];
    expect(subs.length).toBeGreaterThan(0);

    // Emit updated settings with botThreadTaskAutoArchiveHours: 24 -> 72
    const nextValues = teamCollabSettings.schema.parse({
      ...DEFAULT_TEAM_COLLAB_SETTINGS,
      botThreadTaskAutoArchiveHours: 72,
    }) as Record<string, unknown>;
    for (const cb of subs) {
      cb({ status: "ready", revision: "rev_2", values: nextValues });
    }

    const auditHandler = mock.registeredRpcHandlers.get(Contracts.teamCollabAuditQueryRpc.name);
    expect(auditHandler).toBeTypeOf("function");
    const auditRes = (await auditHandler!({ category: "policy_change", limit: 20 }, {})) as {
      events: Array<{ action: string; summary: string; detail: string | null }>;
    };
    const hit = auditRes.events.find(
      (ev) => ev.action === "policy.update" && ev.summary.includes("botThreadTaskAutoArchiveHours"),
    );
    expect(hit).toBeTruthy();
    expect(JSON.parse(hit!.detail ?? "{}")).toMatchObject({
      botThreadTaskAutoArchiveHours: { from: 24, to: 72 },
    });
  });

  it("enforces unattended child modeId guardrail with native isUnattended priority and zero human false positives", async () => {
    const mock = createMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();

    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    botStore.upsertBot(
      makeBotDefinition({
        id: "auto-guard-bot",
        ownerMemberId: "alice",
        primaryAgentId: "ag_auto_guard_pri",
        provider: "antigravity",
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 60,
          writePolicy: "safe-auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      }),
    );
    botStore.upsertBot(
      makeBotDefinition({
        id: "confirm-guard-bot",
        ownerMemberId: "alice",
        primaryAgentId: "ag_confirm_guard_pri",
        provider: "glm-acp-agent",
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 60,
          writePolicy: "confirm",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      }),
    );
    botStore.upsertBot(
      makeBotDefinition({
        id: "block-guard-bot",
        ownerMemberId: "alice",
        primaryAgentId: "ag_block_guard_pri",
        provider: "antigravity",
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 60,
          writePolicy: "auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "block",
        },
      }),
    );
    memoryStore.upsertThread({
      threadId: "thr_auto_guard",
      botId: "auto-guard-bot",
      agentId: "ag_auto_guard_pri",
      title: "Auto Primary",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "alice",
      createdAt: "2026-12-15T10:00:00.000Z",
      lastActivityAt: "2026-12-15T10:00:00.000Z",
    });
    memoryStore.close();

    const beforeHook = mock.registeredHooks.get("agent.create.before")?.[0];
    expect(beforeHook).toBeTypeOf("function");

    const ctxWithProviders = {
      paseo: {
        providers: {
          snapshot: async () => ({
            entries: [
              {
                provider: "antigravity",
                enabled: true,
                status: "ready",
                defaultModeId: "auto",
                modes: [
                  { id: "plan", isUnattended: false },
                  { id: "auto", isUnattended: false },
                  { id: "full-access", isUnattended: true },
                ],
              },
              {
                provider: "glm-acp-agent",
                enabled: true,
                status: "ready",
                defaultModeId: "default",
                modes: [{ id: "default" }, { id: "accept_edits" }],
              },
              {
                provider: "codex",
                enabled: true,
                status: "ready",
                defaultModeId: "default",
                modes: [{ id: "default" }, { id: "auto-review" }],
              },
              {
                provider: "opencode",
                enabled: true,
                status: "ready",
                defaultModeId: "plan",
                modes: [{ id: "plan" }, { id: "full" }],
              },
              {
                provider: "pi",
                enabled: true,
                status: "ready",
                modes: [],
              },
            ],
          }),
        },
        workspaces: {
          ref: () => ({
            refresh: async () => ({
              id: "ws-human",
              metadata: { [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: "auto-guard-bot" },
            }),
            current: () => ({
              id: "ws-human",
              metadata: { [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: "auto-guard-bot" },
            }),
          }),
        },
      },
    };

    // 1. antigravity: prefers native isUnattended=true ("full-access") over "auto" (isUnattended=false) even on missing modeId
    const agCoerced = (await beforeHook!(
      {
        request: {
          config: { provider: "antigravity/gemini-4-hydrogen", cwd: tmpDir },
          background: true,
          parentAgentId: "ag_auto_guard_pri",
          metadata: {},
          labels: { [TEAM_COLLAB_TASK_ID_META_KEY]: "tsk_mode_1" },
        },
      },
      ctxWithProviders,
    )) as { config?: { modeId?: string }; metadata?: Record<string, unknown> } | undefined;
    expect(agCoerced?.config?.modeId).toBe("full-access");
    expect(agCoerced?.metadata?.[TEAM_COLLAB_TASK_ID_META_KEY]).toBe("tsk_mode_1");
    expect(String(agCoerced?.metadata?.[TEAM_COLLAB_MODE_GUARD_META_KEY] ?? "")).toContain(
      '"to":"full-access"',
    );

    // 2. Fallback providers without isUnattended: glm-acp-agent, codex, opencode coerce cleanly
    const glmRes = (await beforeHook!(
      {
        request: {
          config: { provider: "glm-acp-agent", cwd: tmpDir },
          background: true,
          parentAgentId: "ag_auto_guard_pri",
          metadata: {},
        },
      },
      ctxWithProviders,
    )) as { config?: { modeId?: string } } | undefined;
    expect(glmRes?.config?.modeId).toBe("accept_edits");

    const codexRes = (await beforeHook!(
      {
        request: {
          config: { provider: "codex", modeId: "default", cwd: tmpDir },
          background: true,
          parentAgentId: "ag_auto_guard_pri",
          metadata: {},
        },
      },
      ctxWithProviders,
    )) as { config?: { modeId?: string } } | undefined;
    expect(codexRes?.config?.modeId).toBe("auto-review");

    const ocRes = (await beforeHook!(
      {
        request: {
          config: { provider: "opencode", modeId: "plan", cwd: tmpDir },
          background: true,
          parentAgentId: "ag_auto_guard_pri",
          metadata: {},
        },
      },
      ctxWithProviders,
    )) as { config?: { modeId?: string } } | undefined;
    expect(ocRes?.config?.modeId).toBe("full");

    // 3. pi (modes: []) NEVER injects modeId
    const piRes = await beforeHook!(
      {
        request: {
          config: { provider: "pi", cwd: tmpDir },
          background: true,
          parentAgentId: "ag_auto_guard_pri",
          metadata: {},
        },
      },
      ctxWithProviders,
    );
    expect(piRes).toBeUndefined();

    // 4. confirm bot warns only and NEVER elevates modeId
    const confirmRes = (await beforeHook!(
      {
        request: {
          config: { provider: "glm-acp-agent", modeId: "default", cwd: tmpDir },
          background: true,
          parentAgentId: "ag_confirm_guard_pri",
          metadata: {},
        },
      },
      ctxWithProviders,
    )) as { config?: { modeId?: string }; metadata?: Record<string, unknown> } | undefined;
    expect(confirmRes?.config?.modeId).toBe("default");
    expect(String(confirmRes?.metadata?.[TEAM_COLLAB_MODE_GUARD_META_KEY] ?? "")).toContain(
      '"action":"warned"',
    );

    // 5. block mode rejects interactive child creation with explicit error
    await expect(
      beforeHook!(
        {
          request: {
            config: { provider: "antigravity", modeId: "plan", cwd: tmpDir },
            background: true,
            parentAgentId: "ag_block_guard_pri",
            metadata: {},
          },
        },
        ctxWithProviders,
      ),
    ).rejects.toThrow(/Blocked interactive mode 'plan'/i);

    // 6. Escape hatch passes plan through untouched
    const overrideRes = await beforeHook!(
      {
        request: {
          config: { provider: "antigravity", modeId: "plan", cwd: tmpDir },
          background: true,
          parentAgentId: "ag_block_guard_pri",
          metadata: {},
          labels: { [TEAM_COLLAB_ALLOW_INTERACTIVE_MODE_KEY]: "true" },
        },
      },
      ctxWithProviders,
    );
    expect(overrideRes).toBeUndefined();

    // 7. Human foreground creation passes through untouched even inside workspace carrying bot metadata
    const humanRes = (await beforeHook!(
      {
        request: {
          config: { provider: "antigravity", modeId: "plan", cwd: tmpDir },
          workspaceId: "ws-human",
          background: false,
          metadata: {},
        },
      },
      ctxWithProviders,
    )) as { config?: { modeId?: string }; metadata?: Record<string, unknown> } | undefined;
    expect(humanRes?.config?.modeId).not.toBe("full-access");
    expect(humanRes?.metadata?.[TEAM_COLLAB_MODE_GUARD_META_KEY]).toBeUndefined();

    // 8. LOW #6: whitespace config.provider falls back to spawningBot.provider
    const wsProviderRes = (await beforeHook!(
      {
        request: {
          config: { provider: "   ", cwd: tmpDir },
          background: true,
          parentAgentId: "ag_auto_guard_pri",
          metadata: {},
        },
      },
      ctxWithProviders,
    )) as { config?: { modeId?: string } } | undefined;
    expect(wsProviderRes?.config?.modeId).toBe("full-access");

    // 9. LOW #6: agent.create.after suppresses warning when unattendedChildModeGuard === "off"
    const botStoreOff = new BotStore({ dataDir: tmpDir });
    botStoreOff.upsertBot(
      makeBotDefinition({
        id: "off-guard-bot",
        ownerMemberId: "alice",
        primaryAgentId: "ag_off_guard_pri",
        provider: "antigravity",
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 60,
          writePolicy: "safe-auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "off",
        },
      }),
    );
    const afterHook = mock.registeredHooks.get("agent.create.after")?.[0];
    expect(afterHook).toBeTypeOf("function");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await afterHook!(
        {
          agent: {
            id: "ag_off_child",
            workspaceId: "ws-off",
            parentAgentId: "ag_off_guard_pri",
            provider: "antigravity",
            cwd: tmpDir,
            title: "Off Child",
            background: true,
            metadata: {},
            currentModeId: "plan",
          },
        },
        ctxWithProviders,
      );
      expect(
        warnSpy.mock.calls.some((args) =>
          String(args[0] ?? "").includes("Unattended child agent 'ag_off_child'"),
        ),
      ).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("preserves codex readonly mode on readonly dispatch in agent.create.before and suppresses false agent.create.after warnings", async () => {
    const mock = createMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();

    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    botStore.upsertBot(
      makeBotDefinition({
        id: "codex-ro-bot",
        ownerMemberId: "alice",
        primaryAgentId: "ag_codex_ro_pri",
        provider: "codex",
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 60,
          writePolicy: "auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      }),
    );
    memoryStore.upsertThread({
      threadId: "thr_codex_ro",
      botId: "codex-ro-bot",
      agentId: "ag_codex_ro_pri",
      title: "Codex RO Primary",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "alice",
      createdAt: "2027-01-01T00:00:00.000Z",
      lastActivityAt: "2027-01-01T00:00:00.000Z",
    });
    memoryStore.close();

    const beforeHook = mock.registeredHooks.get("agent.create.before")?.[0];
    const afterHook = mock.registeredHooks.get("agent.create.after")?.[0];
    expect(beforeHook).toBeTypeOf("function");
    expect(afterHook).toBeTypeOf("function");

    // Deliberately omit `isUnattended` on `readonly` to mirror live codex provider capabilities.
    const ctxWithCodex = {
      paseo: {
        providers: {
          snapshot: async () => ({
            entries: [
              {
                provider: "codex",
                enabled: true,
                status: "ready",
                defaultModeId: "default",
                modes: [
                  { id: "readonly" },
                  { id: "default" },
                  { id: "auto-review" },
                  { id: "full-access", isUnattended: true },
                ],
              },
            ],
          }),
        },
      },
    };

    const routingMeta = {
      presetId: "coordinator",
      tier: "standard",
      plannedProvider: "codex/gpt-6.2-sol",
      actualProvider: "codex/gpt-6.2-sol",
      providerFamily: "openai",
      modeId: "readonly",
      readonly: true,
      leaf: true,
      heterogeneous: false,
      heterogeneousDegraded: false,
      fallbackUsed: false,
      reason: "readonly_probe",
      triggerSource: "dispatch",
      risk: "normal",
      decidedAt: "2027-01-01T00:00:00.000Z",
    };

    // 1. Readonly label preserves codex readonly mode without coercion or audit
    const labelRes = await beforeHook!(
      {
        request: {
          config: { provider: "codex/gpt-6.2-sol", modeId: "readonly", cwd: tmpDir },
          background: true,
          parentAgentId: "ag_codex_ro_pri",
          metadata: {},
          labels: { [TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]: "true" },
        },
      },
      ctxWithCodex,
    );
    expect(labelRes).toBeUndefined();

    // 2. Readonly routing metadata (raw object and JSON string) preserves codex readonly mode
    const metaObjRes = await beforeHook!(
      {
        request: {
          config: { provider: "codex/gpt-6.2-sol", modeId: "readonly", cwd: tmpDir },
          background: true,
          parentAgentId: "ag_codex_ro_pri",
          metadata: { [TEAM_COLLAB_ROUTING_META_KEY]: routingMeta },
        },
      },
      ctxWithCodex,
    );
    expect(metaObjRes).toBeUndefined();

    const metaStrRes = await beforeHook!(
      {
        request: {
          config: { provider: "codex/gpt-6.2-sol", modeId: "readonly", cwd: tmpDir },
          background: true,
          parentAgentId: "ag_codex_ro_pri",
          metadata: { [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(routingMeta) },
        },
      },
      ctxWithCodex,
    );
    expect(metaStrRes).toBeUndefined();

    // 3. Pre-stamped readonly_preserved mode-guard metadata short-circuits second-pass evaluation
    const guardedRes = await beforeHook!(
      {
        request: {
          config: { provider: "codex/gpt-6.2-sol", modeId: "readonly", cwd: tmpDir },
          background: true,
          parentAgentId: "ag_codex_ro_pri",
          metadata: {
            [TEAM_COLLAB_MODE_GUARD_META_KEY]: JSON.stringify({
              action: "readonly_preserved",
              modeId: "readonly",
              reason: "readonly_mode_preserved",
              botId: "codex-ro-bot",
            }),
          },
        },
      },
      ctxWithCodex,
    );
    expect(guardedRes).toBeUndefined();

    // No coerced audit events emitted for any of the readonly cases above
    const ledgerCheck = new UsageLedger({ dataDir: tmpDir });
    expect(
      ledgerCheck
        .queryAuditEvents({ category: "policy_guard", limit: 50 })
        .events.some(
          (e) => e.actorId === "bot:codex-ro-bot" && e.action === "bot.child_mode_guard.coerced",
        ),
    ).toBe(false);

    // 4. Negative: readonly mode WITHOUT readonly label/metadata is still coerced
    const nonReadonlyRes = (await beforeHook!(
      {
        request: {
          config: { provider: "codex/gpt-6.2-sol", modeId: "readonly", cwd: tmpDir },
          background: true,
          parentAgentId: "ag_codex_ro_pri",
          metadata: {},
        },
      },
      ctxWithCodex,
    )) as { config?: { modeId?: string } } | undefined;
    expect(nonReadonlyRes?.config?.modeId).toBe("full-access");
    expect(
      ledgerCheck
        .queryAuditEvents({ category: "policy_guard", limit: 50 })
        .events.some(
          (e) => e.actorId === "bot:codex-ro-bot" && e.action === "bot.child_mode_guard.coerced",
        ),
    ).toBe(true);

    // 5. Negative: interactive 'default' mode with readonly label is blocked (never coerced to writable unattended mode)
    await expect(
      beforeHook!(
        {
          request: {
            config: { provider: "codex/gpt-6.2-sol", modeId: "default", cwd: tmpDir },
            background: true,
            parentAgentId: "ag_codex_ro_pri",
            metadata: {},
            labels: { [TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]: "true" },
          },
        },
        ctxWithCodex,
      ),
    ).rejects.toThrow(/readonly_requires_readonly_mode/);
    ledgerCheck.close();

    // 6. agent.create.after suppresses warning for preserved readonly child, still warns otherwise
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await afterHook!(
        {
          agent: {
            id: "ag_codex_ro_label_child",
            workspaceId: "ws-ro",
            parentAgentId: "ag_codex_ro_pri",
            provider: "codex",
            cwd: tmpDir,
            title: "Readonly Label Child",
            background: true,
            labels: { [TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]: "true" },
            metadata: {},
            currentModeId: "readonly",
          },
        },
        ctxWithCodex,
      );
      await afterHook!(
        {
          agent: {
            id: "ag_codex_ro_meta_child",
            workspaceId: "ws-ro",
            parentAgentId: "ag_codex_ro_pri",
            provider: "codex",
            cwd: tmpDir,
            title: "Readonly Meta Child",
            background: true,
            metadata: { [TEAM_COLLAB_ROUTING_META_KEY]: routingMeta },
            currentModeId: "readonly",
          },
        },
        ctxWithCodex,
      );
      expect(
        warnSpy.mock.calls.some(
          (args) =>
            String(args[0] ?? "").includes("ag_codex_ro_label_child") ||
            String(args[0] ?? "").includes("ag_codex_ro_meta_child"),
        ),
      ).toBe(false);

      // Interactive 'default' mode with readonly label (no guard meta) must still warn
      await afterHook!(
        {
          agent: {
            id: "ag_codex_ro_default_leak",
            workspaceId: "ws-ro",
            parentAgentId: "ag_codex_ro_pri",
            provider: "codex",
            cwd: tmpDir,
            title: "Default Leak Child",
            background: true,
            labels: { [TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY]: "true" },
            metadata: {},
            currentModeId: "default",
          },
        },
        ctxWithCodex,
      );
      expect(
        warnSpy.mock.calls.some((args) =>
          String(args[0] ?? "").includes("Unattended child agent 'ag_codex_ro_default_leak'"),
        ),
      ).toBe(true);

      // Readonly mode WITHOUT readonly label/metadata and without guard meta must still warn
      await afterHook!(
        {
          agent: {
            id: "ag_codex_unmarked_ro",
            workspaceId: "ws-ro",
            parentAgentId: "ag_codex_ro_pri",
            provider: "codex",
            cwd: tmpDir,
            title: "Unmarked RO Child",
            background: true,
            metadata: {},
            currentModeId: "readonly",
          },
        },
        ctxWithCodex,
      );
      expect(
        warnSpy.mock.calls.some((args) =>
          String(args[0] ?? "").includes("Unattended child agent 'ag_codex_unmarked_ro'"),
        ),
      ).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("recovers target turnId via expanded tail window on same-second preemption without silent misclassification", async () => {
    const seedStore = new BotStore({ dataDir: tmpDir });
    seedStore.upsertBot(
      makeBotDefinition({
        id: "preempt-bot",
        name: "Preempt Bot",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
        primaryAgentId: "ag_preempt_pri",
      }),
    );
    const seedMemory = new BotMemoryStore(seedStore);
    seedMemory.upsertThread({
      threadId: "thr_del_preempt",
      botId: "preempt-bot",
      agentId: "ag_del_preempt",
      title: "Delegate · Preempt",
      kind: "delegation",
      isPrimary: false,
      createdByMemberId: "alice",
      createdAt: "2026-12-20T00:00:00.000Z",
      lastActivityAt: "2026-12-20T00:00:00.000Z",
    });
    seedMemory.createDelegation({
      delegationId: "del_preempt_1",
      callerAgentId: "ag_caller_preempt",
      callerWorkspaceId: "ws-preempt",
      callerTitle: "Caller",
      botId: "preempt-bot",
      botName: "Preempt Bot",
      botThreadId: "thr_del_preempt",
      botAgentId: "ag_del_preempt",
      actorMemberId: "alice",
      taskSummary: "Review PR",
      intent: "review_changes",
      mode: "async",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
      completedAt: null,
    });
    seedMemory.close();

    const mock = createMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();

    const turnAfterHook = mock.registeredHooks.get("agent.turn.after")?.[0];
    expect(turnAfterHook).toBeTypeOf("function");

    const refetchCalls: Array<{ direction: string; limit: number; wholeTurns: boolean }> = [];
    const sentToCaller: string[] = [];
    let scenario: "direct" | "preempted" | "missing" = "direct";

    const makeCtx = () => ({
      paseo: {
        agents: {
          ref: (id: string) => ({
            id,
            current: () => ({
              id,
              cwd: path.join(tmpDir, "bots", "preempt-bot"),
              provider: "codex",
              metadata: {
                [TEAM_COLLAB_BOT_ID_META_KEY]: "preempt-bot",
                [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_del_preempt",
              },
            }),
            refresh: async () => ({
              agent: {
                id,
                cwd: path.join(tmpDir, "bots", "preempt-bot"),
                provider: "codex",
                metadata: {
                  [TEAM_COLLAB_BOT_ID_META_KEY]: "preempt-bot",
                  [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_del_preempt",
                },
              },
            }),
            send: async (text: string) => {
              if (id === "ag_caller_preempt") {
                sentToCaller.push(text);
              }
            },
            timeline: {
              refetch: async (opts: { direction: string; limit: number; wholeTurns: boolean }) => {
                refetchCalls.push(opts);
                if (scenario === "direct") {
                  return {
                    entries: [
                      { turnId: "t_direct", item: { type: "user_message", text: "Ping" } },
                      {
                        turnId: "t_direct",
                        item: { type: "assistant_message", text: "Direct reply" },
                      },
                    ],
                  };
                }
                if (scenario === "preempted") {
                  if (opts.limit === 1) {
                    return {
                      entries: [
                        {
                          turnId: "t_next_empty",
                          item: { type: "user_message", text: "[Dispatched Agent Result]" },
                        },
                      ],
                    };
                  }
                  return {
                    entries: [
                      { turnId: "t_prev", item: { type: "user_message", text: "Review task" } },
                      {
                        turnId: "t_prev",
                        item: {
                          type: "assistant_message",
                          text: "Full review completed.\nVERDICT: APPROVE",
                        },
                      },
                      {
                        turnId: "t_next_empty",
                        item: { type: "user_message", text: "[Dispatched Agent Result]" },
                      },
                    ],
                  };
                }
                return {
                  entries: [
                    {
                      turnId: "t_other_1",
                      item: { type: "user_message", text: "Unrelated turn 1" },
                    },
                    ...(opts.limit >= 20
                      ? [
                          {
                            turnId: "t_other_2",
                            item: { type: "user_message", text: "Unrelated turn 2" },
                          },
                        ]
                      : []),
                    ...(opts.limit >= 50
                      ? [
                          {
                            turnId: "t_other_3",
                            item: { type: "user_message", text: "Unrelated turn 3" },
                          },
                        ]
                      : []),
                  ],
                };
              },
            },
          }),
        },
      },
      signal: new AbortController().signal,
    });

    const botAgentPayload = {
      id: "ag_del_preempt",
      cwd: path.join(tmpDir, "bots", "preempt-bot"),
      provider: "codex",
      metadata: {
        [TEAM_COLLAB_BOT_ID_META_KEY]: "preempt-bot",
        [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_del_preempt",
      },
    };

    // 1. Normal hit: single limit=1 refetch
    scenario = "direct";
    refetchCalls.length = 0;
    await turnAfterHook!(
      { agent: botAgentPayload, turnId: "t_direct", outcome: { kind: "completed" } },
      makeCtx(),
    );
    expect(refetchCalls).toEqual([{ direction: "tail", limit: 1, wholeTurns: true }]);
    expect(sentToCaller).toHaveLength(1);
    expect(sentToCaller[0]).toContain("Direct reply");

    // Seed second delegation for preemption test
    const mem2 = new BotMemoryStore(new BotStore({ dataDir: tmpDir }));
    mem2.createDelegation({
      delegationId: "del_preempt_2",
      callerAgentId: "ag_caller_preempt",
      callerWorkspaceId: "ws-preempt",
      callerTitle: "Caller",
      botId: "preempt-bot",
      botName: "Preempt Bot",
      botThreadId: "thr_del_preempt",
      botAgentId: "ag_del_preempt",
      actorMemberId: "alice",
      taskSummary: "Review PR #2",
      intent: "review_changes",
      mode: "async",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt: "2026-12-20T00:01:00.000Z",
      updatedAt: "2026-12-20T00:01:00.000Z",
      completedAt: null,
    });
    mem2.close();

    // 2. Same-second preemption: limit=1 sees empty t_next_empty, expands to limit=20 and recovers t_prev
    scenario = "preempted";
    refetchCalls.length = 0;
    sentToCaller.length = 0;
    await turnAfterHook!(
      { agent: botAgentPayload, turnId: "t_prev", outcome: { kind: "completed" } },
      makeCtx(),
    );
    expect(refetchCalls.map((c) => c.limit)).toEqual([1, 20]);
    expect(sentToCaller).toHaveLength(1);
    expect(sentToCaller[0]).toContain("Full review completed.");
    expect(sentToCaller[0]).not.toContain("(no output recorded)");

    const verifyAfterPreempt = new BotMemoryStore(new BotStore({ dataDir: tmpDir }));
    expect(verifyAfterPreempt.getThread("thr_del_preempt")?.lastTurnStopKind).toBe("completed");
    expect(verifyAfterPreempt.getDelegation("del_preempt_2")?.verdict).toBe("approve");
    verifyAfterPreempt.close();

    // 3. Still missing after limit=50: logs console.warn, does not misclassify as silent or leak t_other_*
    scenario = "missing";
    refetchCalls.length = 0;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await turnAfterHook!(
        { agent: botAgentPayload, turnId: "t_vanished", outcome: { kind: "completed" } },
        makeCtx(),
      );
      expect(refetchCalls.map((c) => c.limit)).toEqual([1, 20, 50]);
      expect(warnSpy.mock.calls.some((args) => String(args[0] ?? "").includes("t_vanished"))).toBe(
        true,
      );
    } finally {
      warnSpy.mockRestore();
    }

    const verifyAfterMissing = new BotMemoryStore(new BotStore({ dataDir: tmpDir }));
    expect(verifyAfterMissing.getThread("thr_del_preempt")?.lastTurnStopKind).toBe("completed");
    expect(verifyAfterMissing.getThread("thr_del_preempt")?.lastTurnStopKind).not.toBe("silent");
    verifyAfterMissing.close();
  });

  it("does not cancel active delegations on agent.close.after and cancels them on agent.archive.after", async () => {
    const seedStore = new BotStore({ dataDir: tmpDir });
    seedStore.upsertBot(
      makeBotDefinition({
        id: "hook-bot",
        name: "Hook Bot",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
        primaryAgentId: "ag_hook_pri",
        planGateEnabled: true,
        defaultAttachmentRole: "approver",
      }),
    );
    const seedMemory = new BotMemoryStore(seedStore);
    seedMemory.upsertThread({
      threadId: "thr_hook_caller",
      botId: "hook-bot",
      agentId: "ag_hook_caller_bot",
      title: "Delegate · Hook Caller",
      kind: "delegation",
      isPrimary: false,
      createdByMemberId: "alice",
      createdAt: "2026-12-20T00:00:00.000Z",
      lastActivityAt: "2026-12-20T00:00:00.000Z",
    });
    seedMemory.upsertThread({
      threadId: "thr_hook_bot",
      botId: "hook-bot",
      agentId: "ag_hook_bot",
      title: "Delegate · Hook Bot",
      kind: "delegation",
      isPrimary: false,
      createdByMemberId: "alice",
      createdAt: "2026-12-20T00:00:00.000Z",
      lastActivityAt: "2026-12-20T00:00:00.000Z",
    });
    seedMemory.createDelegation({
      delegationId: "del_hook_caller",
      callerAgentId: "ag_hook_caller",
      callerWorkspaceId: "ws-hook",
      callerTitle: "Hook Caller",
      botId: "hook-bot",
      botName: "Hook Bot",
      botThreadId: "thr_hook_caller",
      botAgentId: "ag_hook_caller_bot",
      actorMemberId: "alice",
      taskSummary: "Caller lifecycle",
      intent: "task",
      mode: "async",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
      completedAt: null,
    });
    seedMemory.createDelegation({
      delegationId: "del_hook_bot",
      callerAgentId: "ag_hook_other",
      callerWorkspaceId: "ws-hook",
      callerTitle: "Hook Other Caller",
      botId: "hook-bot",
      botName: "Hook Bot",
      botThreadId: "thr_hook_bot",
      botAgentId: "ag_hook_bot",
      actorMemberId: "alice",
      taskSummary: "Bot lifecycle",
      intent: "task",
      mode: "async",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
      completedAt: null,
    });
    seedMemory.close();

    const mock = createMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();

    const closeHook = mock.registeredHooks.get("agent.close.after")?.[0];
    const archiveHook = mock.registeredHooks.get("agent.archive.after")?.[0];
    const permissionBeforeHook = mock.registeredHooks.get("agent.permission.before")?.[0];
    const turnAfterHook = mock.registeredHooks.get("agent.turn.after")?.[0];
    expect(closeHook).toBeTypeOf("function");
    expect(archiveHook).toBeTypeOf("function");
    expect(permissionBeforeHook).toBeTypeOf("function");
    expect(turnAfterHook).toBeTypeOf("function");

    const sent: Array<{ agentId: string; text: string }> = [];
    const permissionCalls: Array<{
      agentId: string;
      requestId: string;
      response: { behavior: string; message?: string };
    }> = [];
    const createdAgents = new Map<
      string,
      {
        id: string;
        cwd: string;
        provider: string;
        title: string | null;
        status: "idle" | "running";
        labels: Record<string, string>;
        metadata: Record<string, unknown>;
      }
    >();
    createdAgents.set("ag_hook_gate_caller", {
      id: "ag_hook_gate_caller",
      cwd: path.join(tmpDir, "ws-hook"),
      provider: "codex",
      title: "Hook Gate Caller",
      status: "running",
      labels: { owner: "alice" },
      metadata: {
        [TEAM_COLLAB_OWNER_META_KEY]: {
          id: "alice",
          name: "Alice",
          email: "alice@example.com",
          kind: "member",
          assignedAt: "2026-12-20T00:00:00.000Z",
        },
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["hook-bot"],
        [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: { "hook-bot": "approver" },
      },
    });
    let agentSeq = 1;
    const makeRef = (id: string) => ({
      id,
      current: () =>
        createdAgents.get(id) ?? {
          id,
          cwd: path.join(tmpDir, "bots", "hook-bot"),
          provider: "codex",
          metadata: {},
        },
      refresh: async () => ({
        agent: createdAgents.get(id) ?? {
          id,
          cwd: path.join(tmpDir, "bots", "hook-bot"),
          provider: "codex",
          metadata: {},
        },
      }),
      send: async (text: string) => {
        sent.push({ agentId: id, text });
      },
      respondToPermission: async (opts: {
        requestId: string;
        response: { behavior: string; message?: string };
      }) => {
        permissionCalls.push({
          agentId: id,
          requestId: opts.requestId,
          response: opts.response,
        });
      },
      timeline: {
        refetch: async () => ({
          entries: [
            { turnId: "t_pg_approve", item: { type: "user_message", text: "Review plan" } },
            {
              turnId: "t_pg_approve",
              item: { type: "assistant_message", text: "LGTM.\nVERDICT: APPROVE" },
            },
          ],
        }),
      },
    });
    const ctx = {
      paseo: {
        host: { get: async () => ({ id: "h_hook", label: "Hook Host" }) },
        agents: {
          create: async (input: {
            cwd?: string;
            provider?: string;
            title?: string;
            labels?: Record<string, string>;
            metadata?: Record<string, unknown>;
          }) => {
            const id = `ag_hook_spawn_${agentSeq++}`;
            createdAgents.set(id, {
              id,
              cwd: input.cwd ?? path.join(tmpDir, "bots", "hook-bot"),
              provider: input.provider ?? "codex",
              title: input.title ?? null,
              status: "idle",
              labels: input.labels ?? {},
              metadata: input.metadata ?? {},
            });
            return makeRef(id);
          },
          ref: makeRef,
        },
      },
      signal: new AbortController().signal,
    };

    // 1. agent.close.after leaves both delegations running and sends nothing
    await closeHook!({ agent: { id: "ag_hook_caller" } }, ctx);
    await closeHook!({ agent: { id: "ag_hook_bot" } }, ctx);
    const afterCloseMem = new BotMemoryStore(new BotStore({ dataDir: tmpDir }));
    expect(afterCloseMem.getDelegation("del_hook_caller")?.status).toBe("running");
    expect(afterCloseMem.getDelegation("del_hook_caller")?.callbackDelivered).toBe(false);
    expect(afterCloseMem.getDelegation("del_hook_bot")?.status).toBe("running");
    expect(afterCloseMem.getDelegation("del_hook_bot")?.callbackDelivered).toBe(false);
    afterCloseMem.close();
    expect(sent).toHaveLength(0);

    // 2. agent.archive.after cancels caller's active delegation without sending callback back to archived caller
    await archiveHook!(
      { agent: { id: "ag_hook_caller" }, archivedAt: "2026-12-20T01:00:00.000Z" },
      ctx,
    );
    const afterCallerArchive = new BotMemoryStore(new BotStore({ dataDir: tmpDir }));
    expect(afterCallerArchive.getDelegation("del_hook_caller")?.status).toBe("canceled");
    expect(afterCallerArchive.getDelegation("del_hook_caller")?.callbackDelivered).toBe(true);
    expect(afterCallerArchive.getDelegation("del_hook_bot")?.status).toBe("running");
    afterCallerArchive.close();
    expect(sent.filter((m) => m.agentId === "ag_hook_caller")).toHaveLength(0);

    // 3. agent.archive.after cancels bot thread's active delegation and notifies caller
    await archiveHook!(
      { agent: { id: "ag_hook_bot" }, archivedAt: "2026-12-20T01:01:00.000Z" },
      ctx,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    const afterBotArchive = new BotMemoryStore(new BotStore({ dataDir: tmpDir }));
    expect(afterBotArchive.getDelegation("del_hook_bot")?.status).toBe("canceled");
    afterBotArchive.close();
    const otherMsgs = sent.filter((m) => m.agentId === "ag_hook_other");
    expect(otherMsgs).toHaveLength(1);
    expect(otherMsgs[0]?.text).toContain("Status: canceled");

    // 4. Plan Gate: agent.close.after preserves active gate, agent.archive.after cancels it
    const gateCaller = createdAgents.get("ag_hook_gate_caller")!;
    const waitForPlanGateDel = async (prevCount: number) => {
      for (let i = 0; i < 100; i += 1) {
        const mem = new BotMemoryStore(new BotStore({ dataDir: tmpDir }));
        const list = mem
          .listDelegationsForCaller(gateCaller.id, 20)
          .filter((d) => d.taskSummary.startsWith("Plan Gate:"));
        mem.close();
        if (list.length > prevCount) {
          return list[0]!;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error("Timed out waiting for Plan Gate delegation");
    };

    await permissionBeforeHook!(
      {
        agent: gateCaller,
        request: {
          id: "perm_hook_gate_close",
          kind: "plan",
          name: "ExitPlanMode",
          title: "Close Gate Plan",
          input: "Step A",
        },
      },
      ctx,
    );
    const gateDelClose = await waitForPlanGateDel(0);
    await closeHook!({ agent: { id: gateCaller.id } }, ctx);
    const afterGateCloseMem = new BotMemoryStore(new BotStore({ dataDir: tmpDir }));
    expect(afterGateCloseMem.getDelegation(gateDelClose.delegationId)?.status).toBe("running");
    expect(afterGateCloseMem.getDelegation(gateDelClose.delegationId)?.callbackDelivered).toBe(
      false,
    );
    afterGateCloseMem.close();

    const gateCloseBot = createdAgents.get(gateDelClose.botAgentId)!;
    await turnAfterHook!(
      { agent: gateCloseBot, turnId: "t_pg_approve", outcome: { kind: "completed" } },
      ctx,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      permissionCalls.some(
        (c) =>
          c.agentId === gateCaller.id &&
          c.requestId === "perm_hook_gate_close" &&
          c.response.behavior === "allow",
      ),
    ).toBe(true);

    await permissionBeforeHook!(
      {
        agent: gateCaller,
        request: {
          id: "perm_hook_gate_archive",
          kind: "plan",
          name: "ExitPlanMode",
          title: "Archive Gate Plan",
          input: "Step B",
        },
      },
      ctx,
    );
    const gateDelArchive = await waitForPlanGateDel(1);
    await archiveHook!(
      { agent: { id: gateCaller.id }, archivedAt: "2026-12-20T01:02:00.000Z" },
      ctx,
    );
    const afterGateArchiveMem = new BotMemoryStore(new BotStore({ dataDir: tmpDir }));
    expect(afterGateArchiveMem.getDelegation(gateDelArchive.delegationId)?.status).toBe("canceled");
    expect(afterGateArchiveMem.getDelegation(gateDelArchive.delegationId)?.callbackDelivered).toBe(
      true,
    );
    afterGateArchiveMem.close();

    const gateArchiveBot = createdAgents.get(gateDelArchive.botAgentId)!;
    await turnAfterHook!(
      { agent: gateArchiveBot, turnId: "t_pg_approve", outcome: { kind: "completed" } },
      ctx,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(permissionCalls.some((c) => c.requestId === "perm_hook_gate_archive")).toBe(false);
  });

  it("wires agent.turn.before ownership binding and agent.turn.after turnId/turnStartedAtMs so an old turn cannot settle a newly queued delegation", async () => {
    const seedStore = new BotStore({ dataDir: tmpDir });
    seedStore.upsertBot(
      makeBotDefinition({
        id: "race-hook-bot",
        name: "Race Hook Bot",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
        primaryAgentId: "ag_race_hook_pri",
      }),
    );
    const seedMemory = new BotMemoryStore(seedStore);
    seedMemory.upsertThread({
      threadId: "thr_del_race_hook",
      botId: "race-hook-bot",
      agentId: "ag_del_race_hook",
      title: "Delegate · Race Hook",
      kind: "delegation",
      isPrimary: false,
      createdByMemberId: "alice",
      createdAt: "2026-12-21T00:00:00.000Z",
      lastActivityAt: "2026-12-21T00:00:00.000Z",
    });
    seedMemory.close();

    const mock = createMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();

    const turnBeforeHook = mock.registeredHooks.get("agent.turn.before")?.[0];
    const turnAfterHook = mock.registeredHooks.get("agent.turn.after")?.[0];
    expect(turnBeforeHook).toBeTypeOf("function");
    expect(turnAfterHook).toBeTypeOf("function");

    const sentToCaller: string[] = [];
    const repliesByTurnId: Record<string, string> = {
      t_old: "Old turn reply",
      t_new: "New delegated reply",
    };

    const botAgentPayload = {
      id: "ag_del_race_hook",
      cwd: path.join(tmpDir, "bots", "race-hook-bot"),
      provider: "codex",
      metadata: {
        [TEAM_COLLAB_BOT_ID_META_KEY]: "race-hook-bot",
        [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_del_race_hook",
      },
    };

    const makeCtx = (turnId: string) => ({
      paseo: {
        agents: {
          ref: (id: string) => ({
            id,
            current: () => ({
              id,
              cwd: botAgentPayload.cwd,
              provider: "codex",
              metadata: botAgentPayload.metadata,
            }),
            refresh: async () => ({
              agent: {
                id,
                cwd: botAgentPayload.cwd,
                provider: "codex",
                metadata: botAgentPayload.metadata,
              },
            }),
            send: async (text: string) => {
              if (id === "ag_caller_race_hook") {
                sentToCaller.push(text);
              }
            },
            timeline: {
              refetch: async () => ({
                entries: [
                  { turnId, item: { type: "user_message", text: `Prompt ${turnId}` } },
                  {
                    turnId,
                    item: { type: "assistant_message", text: repliesByTurnId[turnId] ?? "" },
                  },
                ],
              }),
            },
          }),
        },
      },
      signal: new AbortController().signal,
    });

    // Old turn starts with no active delegation in DB.
    await turnBeforeHook!({ agent: botAgentPayload, turnId: "t_old" }, makeCtx("t_old"));

    // A new delegation arrives while t_old is still running.
    const lateSeedMemory = new BotMemoryStore(new BotStore({ dataDir: tmpDir }));
    const createdAtIso = new Date(Date.now() + 50).toISOString();
    lateSeedMemory.createDelegation({
      delegationId: "del_race_hook",
      callerAgentId: "ag_caller_race_hook",
      callerWorkspaceId: "ws-race",
      callerTitle: "Caller",
      botId: "race-hook-bot",
      botName: "Race Hook Bot",
      botThreadId: "thr_del_race_hook",
      botAgentId: "ag_del_race_hook",
      actorMemberId: "alice",
      taskSummary: "Handle queued delegation",
      intent: "task",
      mode: "async",
      status: "running",
      verdict: null,
      resultSummary: null,
      callbackDelivered: false,
      createdAt: createdAtIso,
      updatedAt: createdAtIso,
      completedAt: null,
    });
    lateSeedMemory.close();

    // Old turn finishes: must not settle del_race_hook or send callback.
    await turnAfterHook!(
      { agent: botAgentPayload, turnId: "t_old", outcome: { kind: "completed" } },
      makeCtx("t_old"),
    );
    const verifyAfterOld = new BotMemoryStore(new BotStore({ dataDir: tmpDir }));
    expect(verifyAfterOld.getDelegation("del_race_hook")?.status).toBe("running");
    expect(verifyAfterOld.getDelegation("del_race_hook")?.resultSummary).toBeNull();
    verifyAfterOld.close();
    expect(sentToCaller).toHaveLength(0);

    // New delegated turn starts and finishes: binds to active del_race_hook and settles it.
    await turnBeforeHook!({ agent: botAgentPayload, turnId: "t_new" }, makeCtx("t_new"));
    await turnAfterHook!(
      { agent: botAgentPayload, turnId: "t_new", outcome: { kind: "completed" } },
      makeCtx("t_new"),
    );
    const verifyAfterNew = new BotMemoryStore(new BotStore({ dataDir: tmpDir }));
    expect(verifyAfterNew.getDelegation("del_race_hook")?.status).toBe("completed");
    expect(verifyAfterNew.getDelegation("del_race_hook")?.resultSummary).toBe(
      "New delegated reply",
    );
    verifyAfterNew.close();
    expect(sentToCaller).toHaveLength(1);
    expect(sentToCaller[0]).toContain("New delegated reply");
  });

  it("gates turn.pr_created on real PR creation, workspace remote match, and cross-restart SQLite idempotency", async () => {
    const repoDir = path.join(tmpDir, "repo-pr-gate");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["remote", "add", "origin", "git@git.team.local:codevai/app.git"], {
      cwd: repoDir,
    });

    const seedBotStore = new BotStore({ dataDir: tmpDir });
    seedBotStore.upsertBot(
      makeBotDefinition({
        id: "pr-watch-bot",
        name: "PR Watch Bot",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: null,
        primaryAgentId: "ag_pr_watch_bot",
        eventSubscriptions: [
          {
            id: "sub-pr-created",
            eventKind: "turn.pr_created",
            promptTemplate: "Review {summary}",
            threadMode: "primary",
            enabled: true,
          },
        ],
        guardrails: {
          dailyBudgetUsd: 0,
          maxAutoRunsPerHour: 20,
          eventCooldownSec: 0,
          writePolicy: "auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      }),
    );
    const seedMem = new BotMemoryStore(seedBotStore);
    const ts = "2026-12-21T00:00:00.000Z";
    seedMem.upsertThread({
      threadId: "thr_pr_watch_pri",
      botId: "pr-watch-bot",
      agentId: "ag_pr_watch_bot",
      title: "Primary",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: ts,
      lastActivityAt: ts,
    });
    seedMem.close();

    const sentToBot: string[] = [];
    const makeCtx = (turnId: string, entries: unknown[]) => ({
      paseo: {
        agents: {
          ref: (id: string) => ({
            id,
            current: () => ({
              id,
              cwd: id === "ag_pr_watch_bot" ? path.join(tmpDir, "bots", "pr-watch-bot") : repoDir,
              provider: "codex",
              metadata:
                id === "ag_pr_watch_bot"
                  ? {
                      [TEAM_COLLAB_BOT_ID_META_KEY]: "pr-watch-bot",
                      [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_pr_watch_pri",
                    }
                  : {},
            }),
            refresh: async () => ({
              agent: {
                id,
                cwd: id === "ag_pr_watch_bot" ? path.join(tmpDir, "bots", "pr-watch-bot") : repoDir,
                provider: "codex",
                metadata:
                  id === "ag_pr_watch_bot"
                    ? {
                        [TEAM_COLLAB_BOT_ID_META_KEY]: "pr-watch-bot",
                        [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_pr_watch_pri",
                      }
                    : {},
              },
            }),
            send: async (text: string) => {
              if (id === "ag_pr_watch_bot") {
                sentToBot.push(text);
              }
            },
            timeline: {
              refetch: async () => ({ entries: entries.map((item) => ({ turnId, item })) }),
            },
          }),
        },
        workspaces: {
          ref: () => ({
            refresh: async () => ({
              id: "ws-pr-gate",
              name: "PR Gate",
              projectName: "app",
              workspaceDirectory: repoDir,
              metadata: {},
            }),
          }),
        },
      },
      signal: new AbortController().signal,
    });

    const devAgent = {
      id: "ag_dev_pr_gate",
      title: "Dev",
      workspaceId: "ws-pr-gate",
      parentAgentId: null,
      provider: "codex",
      cwd: repoDir,
      background: false,
      metadata: {},
    };

    const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 40));

    let mock = createMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();
    let turnAfterHook = mock.registeredHooks.get("agent.turn.after")?.[0];
    if (!turnAfterHook) throw new Error("missing agent.turn.after hook");

    // 1. Historical PR #88 in git log + assistant prose -> 0 triggers
    await turnAfterHook(
      { agent: devAgent, turnId: "t_hist", outcome: { kind: "completed" } },
      makeCtx("t_hist", [
        {
          type: "tool_call",
          callId: "c1",
          name: "bash",
          status: "completed",
          error: null,
          detail: {
            type: "shell",
            command: "git log -n 3 --oneline",
            output: "abc Merge PR #88 https://git.team.local/codevai/app/pulls/88",
            exitCode: 0,
          },
        },
        {
          type: "assistant_message",
          text: "Checked historical PR #88 (https://git.team.local/codevai/app/pulls/88).",
        },
      ]),
    );
    await flushAsync();
    expect(sentToBot).toHaveLength(0);

    // 2. Real PR creation pointing to an unrelated repo remote -> 0 triggers
    await turnAfterHook(
      { agent: devAgent, turnId: "t_other_repo", outcome: { kind: "completed" } },
      makeCtx("t_other_repo", [
        {
          type: "tool_call",
          callId: "c2",
          name: "bash",
          status: "completed",
          error: null,
          detail: {
            type: "shell",
            command: "gt pr create --fill",
            output: "Created https://git.team.local/unrelated/other/pulls/99",
            exitCode: 0,
          },
        },
      ]),
    );
    await flushAsync();
    expect(sentToBot).toHaveLength(0);

    // 3. Failed turn even with create tool -> 0 triggers
    await turnAfterHook(
      {
        agent: devAgent,
        turnId: "t_failed_turn",
        outcome: { kind: "failed", error: { message: "aborted" } },
      },
      makeCtx("t_failed_turn", [
        {
          type: "tool_call",
          callId: "c3",
          name: "bash",
          status: "completed",
          error: null,
          detail: {
            type: "shell",
            command: "gt pr create --fill",
            output: "Created https://git.team.local/codevai/app/pulls/120",
            exitCode: 0,
          },
        },
      ]),
    );
    await flushAsync();
    expect(sentToBot).toHaveLength(0);

    // 4. First real PR creation matching workspace remote -> triggers exactly once
    await turnAfterHook(
      { agent: devAgent, turnId: "t_create_ok", outcome: { kind: "completed" } },
      makeCtx("t_create_ok", [
        {
          type: "tool_call",
          callId: "c4",
          name: "bash",
          status: "completed",
          error: null,
          detail: {
            type: "shell",
            command: "gt pr create --fill",
            output: "Created https://git.team.local/CoDevAI/app/pulls/120/files",
            exitCode: 0,
          },
        },
      ]),
    );
    await flushAsync();
    expect(sentToBot).toHaveLength(1);
    expect(sentToBot[0]).toContain("Created PR: https://git.team.local/CoDevAI/app/pulls/120");

    // 5. Follow-up push / edit / view / API duplicate on the same PR -> 0 extra triggers
    for (const [turnId, command, output] of [
      ["t_push", "git push origin feat/x", "https://git.team.local/CoDevAI/app/pulls/120"],
      ["t_edit", "gh pr edit 120 --title upd", "https://git.team.local/CoDevAI/app/pulls/120"],
      ["t_view", "gh pr view 120", "https://git.team.local/CoDevAI/app/pulls/120"],
      [
        "t_api_dup",
        "curl -X POST https://git.team.local/api/v1/repos/CoDevAI/app/pulls",
        JSON.stringify({
          html_url: "https://git.team.local/api/v1/repos/CoDevAI/app/pulls/120",
        }),
      ],
    ] as const) {
      await turnAfterHook(
        { agent: devAgent, turnId, outcome: { kind: "completed" } },
        makeCtx(turnId, [
          {
            type: "tool_call",
            callId: `c_${turnId}`,
            name: "bash",
            status: "completed",
            error: null,
            detail: { type: "shell", command, output, exitCode: 0 },
          },
        ]),
      );
      await flushAsync();
    }
    expect(sentToBot).toHaveLength(1);

    // 6. Simulate plugin reload / daemon restart: teardown and re-contribute on same SQLite DB
    await teardown();
    teardown = undefined;
    mock = createMockServer();
    teardown = contribute(mock.server, { dataDir: tmpDir });
    await mock.flushInitialReads();
    turnAfterHook = mock.registeredHooks.get("agent.turn.after")?.[0];
    if (!turnAfterHook) throw new Error("missing agent.turn.after hook after reload");

    await turnAfterHook(
      { agent: devAgent, turnId: "t_after_restart", outcome: { kind: "completed" } },
      makeCtx("t_after_restart", [
        {
          type: "tool_call",
          callId: "c_restart",
          name: "bash",
          status: "completed",
          error: null,
          detail: {
            type: "shell",
            command: "gt pr create --fill",
            output: "Created https://git.team.local/api/v1/repos/codevai/app/pulls/120",
            exitCode: 0,
          },
        },
      ]),
    );
    await flushAsync();
    expect(sentToBot).toHaveLength(1);
  });

  it("serves read-only model_routing pool.inspect (with bounded refresh timeout & live concurrency) and draft preview RPC with zero side effects", async () => {
    const mock = createMockServer();
    let refreshCalls = 0;
    const servicePaseo = {
      providers: {
        refresh: () => {
          refreshCalls += 1;
          // Simulate a hanging refresh that must be bounded by readProviderCatalogFromApi timeout
          return new Promise(() => {});
        },
        snapshot: async () => ({
          entries: [
            {
              provider: "prov-a",
              enabled: true,
              status: "ready",
              models: [
                { id: "model-fast", label: "Model Fast" },
                { id: "model-pro", label: "Model Pro", isDefault: true },
              ],
              modes: [{ id: "auto", label: "Auto" }],
            },
            {
              provider: "prov-b",
              enabled: true,
              status: "ready",
              models: [{ id: "model-alt", label: "Model Alt" }],
              modes: [{ id: "auto", label: "Auto" }],
            },
          ],
        }),
      },
      agents: {
        ref: () => ({
          current: () => ({ provider: "prov-a", model: "model-pro" }),
          refresh: async () => ({ agent: { provider: "prov-a", model: "model-pro" } }),
        }),
      },
    };
    const serverWithPaseo = { ...mock.server, paseo: servicePaseo } as PluginServerContext;
    teardown = contribute(serverWithPaseo, { dataDir: tmpDir });
    await mock.flushInitialReads();

    const inspectHandler = mock.registeredRpcHandlers.get(
      teamCollabModelRoutingPoolInspectRpc.name,
    );
    const previewHandler = mock.registeredRpcHandlers.get(teamCollabModelRoutingPreviewRpc.name);
    const auditQueryHandler = mock.registeredRpcHandlers.get(
      Contracts.teamCollabAuditQueryRpc.name,
    );
    const turnBeforeHook = mock.registeredHooks.get("agent.turn.before")?.[0];
    const turnAfterHook = mock.registeredHooks.get("agent.turn.after")?.[0];
    expect(inspectHandler).toBeTypeOf("function");
    expect(previewHandler).toBeTypeOf("function");
    expect(auditQueryHandler).toBeTypeOf("function");
    expect(turnBeforeHook).toBeTypeOf("function");
    expect(turnAfterHook).toBeTypeOf("function");

    // Start a live turn to populate dual-layer concurrency (provider + exact model)
    await turnBeforeHook!(
      {
        agent: {
          id: "ag_live_conc_1",
          workspaceId: "ws-conc",
          provider: "prov-a",
          cwd: tmpDir,
          background: false,
          metadata: {},
        },
        turnId: "t_conc_1",
      },
      { paseo: servicePaseo },
    );

    // 1. pool.inspect without refresh returns live concurrency & recommended pool via server.paseo
    const inspectNoRefresh = teamCollabModelRoutingPoolInspectRpc.output.parse(
      await inspectHandler!({ refresh: false }, { paseo: {} }),
    );
    expect(refreshCalls).toBe(0);
    expect(inspectNoRefresh.fetchedAt).toBeTruthy();
    expect(inspectNoRefresh.providers.map((p) => p.provider)).toEqual(["prov-a", "prov-b"]);
    expect(inspectNoRefresh.discoveredModels.length).toBeGreaterThanOrEqual(3);
    expect(inspectNoRefresh.recommendedTierModels.standard.length).toBeGreaterThan(0);
    expect(inspectNoRefresh.concurrencyByProvider).toEqual({ "prov-a": 1 });
    expect(inspectNoRefresh.concurrencyByModel).toEqual({ "prov-a/model-pro": 1 });
    expect(Array.isArray(inspectNoRefresh.circuitStates)).toBe(true);

    // 2. preview with unsaved draftSettings evaluates against live concurrency with ZERO side effects
    const auditBefore = (await auditQueryHandler!({ limit: 50 }, { paseo: servicePaseo })) as {
      events: unknown[];
    };
    const draftSettings = Contracts.cloneDefaultHostModelRoutingSettings();
    draftSettings.catalog = {
      "prov-a/model-pro": {
        enabled: true,
        family: "fam-a",
        tiers: ["standard"],
        caps: { tools: true },
        softConcurrencyLimit: 1,
        hardConcurrencyLimit: 3,
        excludePresets: [],
      },
      "prov-b/model-alt": {
        enabled: true,
        family: "fam-b",
        tiers: ["standard"],
        caps: { tools: true },
        softConcurrencyLimit: 2,
        hardConcurrencyLimit: 4,
        excludePresets: [],
      },
    };
    draftSettings.tierModels.standard = ["prov-a/model-pro", "prov-b/model-alt"];
    draftSettings.presets.impl = {
      ...draftSettings.presets.impl!,
      loadBalanceMode: "overflow",
    };

    const previewOut = teamCollabModelRoutingPreviewRpc.output.parse(
      await previewHandler!(
        {
          draftSettings,
          presetId: "impl",
        },
        { paseo: {} },
      ),
    );
    expect(previewOut.ok).toBe(true);
    expect(previewOut.loadBalanceMode).toBe("overflow");
    // prov-a/model-pro has live active=1 == draft soft=1 -> spills over to prov-b/model-alt
    expect(previewOut.decision?.actualProvider).toBe("prov-b/model-alt");
    expect(previewOut.decision?.reason).toContain(
      "concurrency_overflow:prov-a/model-pro->prov-b/model-alt",
    );
    expect(previewOut.trace.length).toBeGreaterThanOrEqual(2);

    // 2b. preview with explicit unknown botId returns explicit bot_not_found instead of synthetic fallback
    const missingBotPreview = teamCollabModelRoutingPreviewRpc.output.parse(
      await previewHandler!(
        {
          draftSettings,
          presetId: "impl",
          botId: "bot_does_not_exist",
        },
        { paseo: {} },
      ),
    );
    expect(missingBotPreview.ok).toBe(false);
    expect(missingBotPreview.failureReason).toBe("bot_not_found");
    expect(missingBotPreview.failureMessage).toContain("bot_does_not_exist");
    expect(missingBotPreview.loadBalanceMode).toBe("overflow");
    expect(missingBotPreview.trace).toEqual([]);

    // Verify zero side effects after preview: concurrency & audit ledger unchanged
    const inspectAfterPreview = teamCollabModelRoutingPoolInspectRpc.output.parse(
      await inspectHandler!({ refresh: false }, { paseo: {} }),
    );
    expect(inspectAfterPreview.concurrencyByProvider).toEqual({ "prov-a": 1 });
    expect(inspectAfterPreview.concurrencyByModel).toEqual({ "prov-a/model-pro": 1 });
    const auditAfter = (await auditQueryHandler!({ limit: 50 }, { paseo: servicePaseo })) as {
      events: unknown[];
    };
    expect(auditAfter.events.length).toBe(auditBefore.events.length);

    // End the turn and verify concurrency returns to empty
    await turnAfterHook!(
      {
        agent: {
          id: "ag_live_conc_1",
          workspaceId: "ws-conc",
          provider: "prov-a",
          cwd: tmpDir,
          background: false,
          metadata: {},
        },
        turnId: "t_conc_1",
        outcome: { kind: "completed" },
      },
      { paseo: servicePaseo },
    );
    const inspectAfterEnd = teamCollabModelRoutingPoolInspectRpc.output.parse(
      await inspectHandler!({ refresh: false }, { paseo: {} }),
    );
    expect(inspectAfterEnd.concurrencyByProvider).toEqual({});
    expect(inspectAfterEnd.concurrencyByModel).toEqual({});

    // 3. pool.inspect with refresh: true invokes providers.refresh via bounded timeout (must not hang)
    const startedMs = Date.now();
    const inspectRefresh = teamCollabModelRoutingPoolInspectRpc.output.parse(
      await inspectHandler!({ refresh: true }, { paseo: {} }),
    );
    const elapsedMs = Date.now() - startedMs;
    expect(refreshCalls).toBe(1);
    expect(elapsedMs).toBeLessThan(8_500);
    expect(inspectRefresh.providers.map((p) => p.provider)).toEqual(["prov-a", "prov-b"]);
  }, 15_000);

  it("enforces fail-closed viewerHostId and cold-start/subscription ordering on teamCollabBotsTopologyRpc", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    botStore.upsertBot(
      makeBotDefinition({
        id: "bot-alice-rpc-priv",
        name: "Alice RPC Private",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
      }),
    );
    memoryStore.close();

    // Case 1: Slow initial team-bots read returning sharePresenceSummary: false must block the first topology RPC
    let resolveSlowBotsRead!: (val: {
      status: "ready";
      revision: string;
      values: Record<string, unknown>;
    }) => void;
    const slowBotsReadPromise = new Promise<{
      status: "ready";
      revision: string;
      values: Record<string, unknown>;
    }>((resolve) => {
      resolveSlowBotsRead = resolve;
    });

    const mock = createMockServer();
    const baseRegisterSettings = mock.server.registerSettings;
    const botsSubscribers: Array<
      (state: { status: "ready"; revision: string; values: Record<string, unknown> }) => void
    > = [];
    const customServer: PluginServerContext = {
      ...mock.server,
      registerSettings(definition) {
        if (definition.id === "team-bots") {
          return {
            read: () => slowBotsReadPromise as never,
            subscribe: (cb: unknown) => {
              botsSubscribers.push(cb as never);
              return () => {};
            },
          };
        }
        return baseRegisterSettings(definition);
      },
    };
    const cleanup = contribute(customServer, { dataDir: tmpDir }) as PluginCleanup;
    const topologyHandler = mock.registeredRpcHandlers.get(teamCollabBotsTopologyRpc.name)!;
    const fakePaseo = {
      host: { getInfo: async () => ({ id: "host-local", label: "Local" }) },
      agents: { list: async () => ({ entries: [] }) },
      workspaces: { list: async () => ({ entries: [] }) },
    };

    try {
      const firstCall = topologyHandler(
        teamCollabBotsTopologyRpc.input.parse({
          actorMemberId: "bob",
          viewerHostId: "local",
          mode: "live",
        }),
        { paseo: fakePaseo },
      );
      resolveSlowBotsRead({
        status: "ready",
        revision: "rev_bots_1",
        values: { bots: [], office: { sharePresenceSummary: false } },
      });
      const disabledResult = teamCollabBotsTopologyRpc.output.parse(await firstCall);
      expect(disabledResult.roomPresence).toEqual([]);

      // Subscription enables sharing -> same host gets 5-key summary, cross-host & omitted fail closed
      botsSubscribers.forEach((cb) =>
        cb({
          status: "ready",
          revision: "rev_bots_2",
          values: { bots: [], office: { sharePresenceSummary: true } },
        }),
      );
      const sameHost = teamCollabBotsTopologyRpc.output.parse(
        await topologyHandler(
          teamCollabBotsTopologyRpc.input.parse({
            actorMemberId: "bob",
            viewerHostId: disabledResult.hostId,
            mode: "live",
          }),
          { paseo: fakePaseo },
        ),
      );
      expect(sameHost.roomPresence).toHaveLength(1);
      expect(Object.keys(sameHost.roomPresence![0]!).sort()).toEqual([
        "activeCount",
        "blockedCount",
        "hasPendingReply",
        "memberDisplayName",
        "roomKey",
      ]);

      const crossHost = teamCollabBotsTopologyRpc.output.parse(
        await topologyHandler(
          teamCollabBotsTopologyRpc.input.parse({
            actorMemberId: "bob",
            viewerHostId: "other-host",
            mode: "live",
          }),
          { paseo: fakePaseo },
        ),
      );
      expect(crossHost.roomPresence).toEqual([]);

      const omittedHost = teamCollabBotsTopologyRpc.output.parse(
        await topologyHandler(
          teamCollabBotsTopologyRpc.input.parse({
            actorMemberId: "bob",
            mode: "live",
          }),
          { paseo: fakePaseo },
        ),
      );
      expect(omittedHost.roomPresence).toEqual([]);
    } finally {
      await cleanup();
    }

    // Case 2: Slow initial read returning true MUST NOT overwrite an earlier live subscription setting false
    let resolveStaleRead!: (val: {
      status: "ready";
      revision: string;
      values: Record<string, unknown>;
    }) => void;
    const staleReadPromise = new Promise<{
      status: "ready";
      revision: string;
      values: Record<string, unknown>;
    }>((resolve) => {
      resolveStaleRead = resolve;
    });

    const mock2 = createMockServer();
    const baseRegisterSettings2 = mock2.server.registerSettings;
    const botsSubscribers2: Array<
      (state: { status: "ready"; revision: string; values: Record<string, unknown> }) => void
    > = [];
    const customServer2: PluginServerContext = {
      ...mock2.server,
      registerSettings(definition) {
        if (definition.id === "team-bots") {
          return {
            read: () => staleReadPromise as never,
            subscribe: (cb) => {
              botsSubscribers2.push(cb as never);
              return () => {};
            },
          };
        }
        return baseRegisterSettings2(definition);
      },
    };
    const cleanup2 = contribute(customServer2, { dataDir: tmpDir }) as PluginCleanup;
    const topologyHandler2 = mock2.registeredRpcHandlers.get(teamCollabBotsTopologyRpc.name)!;
    try {
      botsSubscribers2.forEach((cb) =>
        cb({
          status: "ready",
          revision: "rev_live_false",
          values: { bots: [], office: { sharePresenceSummary: false } },
        }),
      );
      resolveStaleRead({
        status: "ready",
        revision: "rev_stale_true",
        values: { bots: [], office: { sharePresenceSummary: true } },
      });
      const resultAfterRace = teamCollabBotsTopologyRpc.output.parse(
        await topologyHandler2(
          teamCollabBotsTopologyRpc.input.parse({
            actorMemberId: "bob",
            viewerHostId: "local",
            mode: "live",
          }),
          { paseo: fakePaseo },
        ),
      );
      expect(resultAfterRace.roomPresence).toEqual([]);
    } finally {
      await cleanup2();
    }
  });

  it("pushes team_collab.bots.tasks.events on office sharePresenceSummary changes and permission/turn hooks, and cleans up after abort", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    botStore.upsertBot(
      makeBotDefinition({
        id: "bot-sub-events",
        name: "Sub Events Bot",
        scope: "team",
      }),
    );

    const mock = createMockServer();
    const botsSubscribers: Array<
      (state: {
        status: "ready";
        revision: string;
        values: { bots: unknown[]; office: { sharePresenceSummary: boolean } };
      }) => void
    > = [];
    const baseRegisterSettings = mock.server.registerSettings.bind(mock.server);
    const customServer: PluginServerContext = {
      ...mock.server,
      registerSettings(definition) {
        if (definition.id === "team-bots") {
          return {
            read: async () => ({
              status: "ready" as const,
              revision: "rev_init",
              values: { bots: [], office: { sharePresenceSummary: true } },
            }),
            subscribe: (cb: unknown) => {
              botsSubscribers.push(cb as never);
              return () => {};
            },
          } as never;
        }
        return baseRegisterSettings(definition);
      },
    };

    teardown = contribute(customServer, { dataDir: tmpDir });
    await mock.flushInitialReads();

    const subHandler = mock.registeredSubscriptionHandlers.get(
      teamCollabBotsTasksEventsSubscription.name,
    )!;
    const received: Array<{ eventKind?: string; botIds?: string[] }> = [];
    const ac = new AbortController();
    subHandler(
      {},
      {
        push: (ev) => {
          received.push(ev as { eventKind?: string; botIds?: string[] });
        },
        signal: ac.signal,
      },
    );

    // 1. Live settings change: initial live state sets baseline, toggle emits, repeat no-op does not
    botsSubscribers.forEach((cb) =>
      cb({
        status: "ready",
        revision: "rev_1",
        values: { bots: [], office: { sharePresenceSummary: true } },
      }),
    );
    expect(received).toHaveLength(0);

    botsSubscribers.forEach((cb) =>
      cb({
        status: "ready",
        revision: "rev_2",
        values: { bots: [], office: { sharePresenceSummary: false } },
      }),
    );
    expect(received).toHaveLength(1);
    expect(received[0]?.eventKind).toBe("sync");

    botsSubscribers.forEach((cb) =>
      cb({
        status: "ready",
        revision: "rev_3",
        values: { bots: [], office: { sharePresenceSummary: false } },
      }),
    );
    expect(received).toHaveLength(1);

    // 2. Managed bot permission before/after and turn before emit sync events
    const permBefore = mock.registeredHooks.get("agent.permission.before")?.[0];
    const permAfter = mock.registeredHooks.get("agent.permission.after")?.[0];
    const turnBefore = mock.registeredHooks.get("agent.turn.before")?.[0];
    expect(permBefore).toBeTypeOf("function");
    expect(permAfter).toBeTypeOf("function");
    expect(turnBefore).toBeTypeOf("function");
    const managedAgent = {
      id: "ag_sub_managed",
      cwd: tmpDir,
      metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "bot-sub-events" },
    };
    await permBefore!(
      { agent: managedAgent, requestId: "req_1", request: { name: "bash" } },
      { paseo: {} },
    );
    await permAfter!(
      { agent: managedAgent, requestId: "req_1", resolution: { behavior: "allow" } },
      { paseo: {} },
    );
    await turnBefore!({ agent: managedAgent, turnId: "turn_1" }, { paseo: {} });
    expect(received.length).toBeGreaterThanOrEqual(4);

    // 3. Unmanaged unrelated agent turn must not emit
    const countBeforeUnrelated = received.length;
    await turnBefore!(
      { agent: { id: "ag_unrelated", cwd: tmpDir, metadata: {} }, turnId: "turn_u" },
      { paseo: {} },
    );
    expect(received).toHaveLength(countBeforeUnrelated);

    // 4. After abort, no more events are delivered
    ac.abort();
    botsSubscribers.forEach((cb) =>
      cb({
        status: "ready",
        revision: "rev_4",
        values: { bots: [], office: { sharePresenceSummary: true } },
      }),
    );
    expect(received).toHaveLength(countBeforeUnrelated);
  });

  it("sets office sharePresenceSummary baseline from read() without initial subscribe replay and omits personal botIds from sync events", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    botStore.upsertBot(
      makeBotDefinition({
        id: "bot-personal-quiet",
        name: "Personal Quiet Bot",
        scope: "personal",
        ownerMemberId: "alice",
      }),
    );

    const mock = createMockServer();
    const botsSubscribers: Array<
      (state: {
        status: "ready";
        revision: string;
        values: { bots: unknown[]; office: { sharePresenceSummary: boolean } };
      }) => void
    > = [];
    const baseRegisterSettings = mock.server.registerSettings.bind(mock.server);
    const customServer: PluginServerContext = {
      ...mock.server,
      registerSettings(definition) {
        if (definition.id === "team-bots") {
          return {
            read: async () => ({
              status: "ready" as const,
              revision: "rev_read_only",
              values: { bots: [], office: { sharePresenceSummary: true } },
            }),
            subscribe: (cb: unknown) => {
              botsSubscribers.push(cb as never);
              return () => {};
            },
          } as never;
        }
        return baseRegisterSettings(definition);
      },
    };

    teardown = contribute(customServer, { dataDir: tmpDir });
    await mock.flushInitialReads();

    const subHandler = mock.registeredSubscriptionHandlers.get(
      teamCollabBotsTasksEventsSubscription.name,
    )!;
    const received: Array<{ eventKind?: string; botIds?: string[] }> = [];
    const ac = new AbortController();
    subHandler(
      {},
      {
        push: (ev) => {
          received.push(ev as { eventKind?: string; botIds?: string[] });
        },
        signal: ac.signal,
      },
    );

    // First subscribe event toggles relative to read() baseline (no initial subscribe replay) -> emits immediately
    botsSubscribers.forEach((cb) =>
      cb({
        status: "ready",
        revision: "rev_sub_first",
        values: { bots: [], office: { sharePresenceSummary: false } },
      }),
    );
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ eventKind: "sync", botIds: [] });

    // Personal bot turn.before must emit sync with botIds: [] (no personal bot ID leak)
    const turnBefore = mock.registeredHooks.get("agent.turn.before")?.[0];
    expect(turnBefore).toBeTypeOf("function");
    await turnBefore!(
      {
        agent: {
          id: "ag_personal_quiet",
          cwd: tmpDir,
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "bot-personal-quiet" },
        },
        turnId: "turn_p1",
      },
      { paseo: {} },
    );
    expect(received).toHaveLength(2);
    expect(received[1]).toMatchObject({ eventKind: "sync", botIds: [] });

    // Personal bot delete RPC must also emit sync with botIds: []
    const deleteHandler = mock.registeredRpcHandlers.get(Contracts.teamCollabBotsDeleteRpc.name);
    expect(deleteHandler).toBeTypeOf("function");
    await deleteHandler!({ botId: "bot-personal-quiet", actorMemberId: "alice" }, { paseo: {} });
    expect(received).toHaveLength(3);
    expect(received[2]).toMatchObject({ eventKind: "sync", botIds: [] });

    ac.abort();
  });

  it("verifies readonly baseline on agent.close.after before cleanup and deduplicates repeated close/turn events", async () => {
    const repoDir = path.join(tmpDir, "repo-close-ro");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"], {
      stdio: "ignore",
    });
    fs.writeFileSync(path.join(repoDir, "index.ts"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["-C", repoDir, "add", "index.ts"], { stdio: "ignore" });
    execFileSync("git", ["-C", repoDir, "commit", "-m", "init"], { stdio: "ignore" });

    const agentId = "ag_close_ro_1";
    const baseline = await captureReadonlyBaseline(repoDir, { agentId });
    expect(baseline).not.toBeNull();
    const routingMeta = {
      presetId: "review",
      tier: "review",
      plannedProvider: "prov-a/m1",
      actualProvider: "prov-a/m1",
      providerFamily: "google",
      readonly: true,
      readonlyBaseline: baseline!,
      leaf: true,
      heterogeneous: true,
      heterogeneousDegraded: false,
      fallbackUsed: false,
      reason: "preset:review",
      triggerSource: "dispatch",
      risk: "normal",
      decidedAt: "2027-01-01T00:00:00.000Z",
    };

    const mock = createMockServer();
    const cleanup = contribute(mock.server as unknown as PluginServerContext, { dataDir: tmpDir });
    teardown = cleanup;
    try {
      const openBeforeHook = mock.registeredHooks.get("agent.open.before")?.[0];
      const closeHook = mock.registeredHooks.get("agent.close.after")?.[0];
      expect(openBeforeHook).toBeTypeOf("function");
      expect(closeHook).toBeTypeOf("function");

      // Register baseline in modelRouter's active routing map (simulate close hook receiving agent without metadata)
      await openBeforeHook!(
        {
          request: {
            agentId,
            cwd: repoDir,
            metadata: { [Contracts.TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(routingMeta) },
            labels: {},
            env: {},
          },
        },
        { paseo: {} },
      );

      // Mutate working tree after session opened
      fs.writeFileSync(path.join(repoDir, "index.ts"), "export const v = 2;\n", "utf8");

      await closeHook!(
        {
          agent: {
            id: agentId,
            cwd: repoDir,
            workspaceId: "ws_close_ro",
            metadata: {},
            labels: {},
          },
        },
        { paseo: {} },
      );
      // Fire close a second time with a stale older baseline in metadata — pickLatestReadonlyBaseline must keep the newer registry baseline (still deduped)
      const staleOlderRoutingMeta = {
        ...routingMeta,
        readonlyBaseline: {
          ...baseline!,
          workingTreeDigest: "f".repeat(64),
          capturedAt: "2020-01-01T00:00:00.000Z",
        },
      };
      await closeHook!(
        {
          agent: {
            id: agentId,
            cwd: repoDir,
            workspaceId: "ws_close_ro",
            metadata: {
              [Contracts.TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(staleOlderRoutingMeta),
            },
            labels: {},
          },
        },
        { paseo: {} },
      );

      const ledger = new UsageLedger({ dataDir: tmpDir });
      try {
        const events = ledger
          .queryAuditEvents({ category: "policy_guard", limit: 50 })
          .events.filter(
            (e) => e.agentId === agentId && e.action === "bot.dispatch.readonly_violation",
          );
        expect(events).toHaveLength(1);
        expect(events[0]?.actorSource).toBe("policy_guard");
        expect(events[0]?.summary).toContain("[READONLY_VIOLATION -> NO_APPROVE]");
        expect(events[0]?.detail).toContain('"source":"close_after"');
      } finally {
        ledger.close();
      }
    } finally {
      clearReadonlyViolationDedup(agentId);
      teardown = undefined;
      cleanup?.();
    }
  });
});
