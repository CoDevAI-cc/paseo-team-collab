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
    handle(contract, _handler) {
      if ("output" in contract) {
        registeredRpcs.set(contract.name, contract);
      }
    },
    addHook() {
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
});
