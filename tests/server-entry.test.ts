// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginCleanup, PluginRpcContract, SettingsDefinition } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import contribute from "../index.server.js";
import * as Contracts from "../shared/contracts.js";
import {
  appearanceSettings,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  groupsSettings,
  sidebarDevicePreferencesSettings,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_INTERNAL_META_KEY,
  TEAM_COLLAB_INTERNAL_NAMING_VALUE,
  TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE,
  TEAM_COLLAB_OWNER_META_KEY,
  TEAM_COLLAB_TASK_ID_META_KEY,
  teamCollabSettings,
} from "../shared/contracts.js";
import * as Settings from "../shared/settings.js";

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

function createMockServer() {
  const registeredSettings: SettingsDefinition[] = [];
  const registeredRpcs = new Map<string, PluginRpcContract>();
  const registeredRpcHandlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const registeredHooks = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();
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
        subscribe: () => () => {},
      };
    },
    handle(contract, handler) {
      if ("output" in contract) {
        registeredRpcs.set(contract.name, contract);
        registeredRpcHandlers.set(
          contract.name,
          handler as (input: unknown, ctx: unknown) => unknown,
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
    registeredHooks,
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
});
