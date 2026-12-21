import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { describe, expect, it } from "vitest";
import contributeServer from "../index.server.js";
import {
  CLIENT_NOTIFICATION_FILTER_GET_RPC,
  CLIENT_NOTIFICATION_FILTER_SET_RPC,
  ClientNotificationFilterSchema,
  DEFAULT_CLIENT_NOTIFICATION_FILTER,
  teamCollabNotificationFilterGetRpc,
  teamCollabNotificationFilterSetRpc,
} from "../shared/contracts.js";

describe("team-collab notification filter contracts & server fallback", () => {
  it("validates reserved RPC names and normalizes filter schemas", () => {
    expect(teamCollabNotificationFilterGetRpc.name).toBe(CLIENT_NOTIFICATION_FILTER_GET_RPC);
    expect(teamCollabNotificationFilterSetRpc.name).toBe(CLIENT_NOTIFICATION_FILTER_SET_RPC);

    const parsed = ClientNotificationFilterSchema.parse({
      mode: "selected",
      ownerIds: [" jerry "],
    });
    expect(parsed).toEqual({
      mode: "selected",
      ownerIds: ["jerry"],
      includeUnclaimed: false,
      includeSystemBot: false,
      events: {
        agentFinished: true,
        agentPermission: true,
        agentError: true,
        terminal: true,
        plugin: true,
      },
    });
  });

  it("registers graceful unsupported fallbacks when connected to older daemons", async () => {
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const mockServer: PluginServerContext = {
      registerSettings: (() => ({
        read: async () => ({
          status: "ready" as const,
          revision: "r1",
          values: {
            members: [],
            enforceWorktreeOnCreate: true,
            blockUnclaimedGitCommitPush: true,
            allowSharedLocalCheckoutCommit: false,
            retentionDays: 90,
          },
        }),
        subscribe: () => () => {},
      })) as unknown as PluginServerContext["registerSettings"],
      handle(contract, handler) {
        handlers.set(contract.name, handler as (input: unknown, ctx: unknown) => Promise<unknown>);
      },
      addHook: () => () => {},
      on: () => () => {},
      before: () => () => {},
      registerProvider: () => () => {},
      registerUsageSource: () => () => {},
      registerWorktreeManager: () => () => {},
      registerTunnelProvider: () => () => {},
      notifications: {
        send: async () => ({ status: "sent", notificationId: "n1" }),
      },
    };

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-notif-filter-"));
    const cleanup = contributeServer(mockServer, {
      dataDir: tmpDir,
      paseoHome: tmpDir,
      hostDiscovery: { homeDir: tmpDir, hostTeaConfigPaths: [] },
    });
    try {
      const getHandler = handlers.get(CLIENT_NOTIFICATION_FILTER_GET_RPC);
      const setHandler = handlers.get(CLIENT_NOTIFICATION_FILTER_SET_RPC);
      expect(getHandler).toBeTypeOf("function");
      expect(setHandler).toBeTypeOf("function");

      await expect(getHandler!({}, {})).resolves.toEqual({
        supported: false,
        clientId: null,
        filter: DEFAULT_CLIENT_NOTIFICATION_FILTER,
      });
      await expect(setHandler!({ mode: "selected", ownerIds: ["jerry"] }, {})).resolves.toEqual({
        supported: false,
        clientId: null,
        filter: DEFAULT_CLIENT_NOTIFICATION_FILTER,
      });
    } finally {
      if (typeof cleanup === "function") {
        await cleanup();
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
