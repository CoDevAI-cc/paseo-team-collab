// @vitest-environment node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import * as BotContracts from "../shared/bot-contracts.js";
import * as Contracts from "../shared/contracts.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_MIGRATED_TO_META_KEY,
  teamCollabBotsDecisionConfirmRpc,
  teamCollabBotsDecisionOverrideRpc,
  teamCollabBotsDelegationFooterEventsSubscription,
  teamCollabBotsDelegationFooterStateRpc,
  teamCollabBotsEvolutionBatchDecideRpc,
  teamCollabBotsEvolutionListHistoryRpc,
  teamCollabBotsEvolutionRollbackRpc,
  teamCollabBotsKnowledgeMoveRpc,
  teamCollabBotsListRpc,
  teamCollabBotsProgressReportReadRpc,
  teamCollabBotsTaskDecisionsListRpc,
  teamCollabBotsTasksEventsSubscription,
  teamCollabBotsTriggerRunRpc,
  teamCollabWorkspacesAgentCancelRpc,
  teamCollabHandoffCrossHostUnlockRpc,
  teamCollabModelRoutingPoolInspectRpc,
  teamCollabModelRoutingPreviewRpc,
  teamCollabNamingStatusRpc,
  teamCollabRosterStatusRpc,
  teamCollabSoundEventsSubscription,
  teamCollabWorkspaceAssignRpc,
} from "../shared/contracts.js";
import { PASEO_DAEMON_PERMISSIONS } from "../shared/rpc-permissions.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

interface ContractLike {
  name: string;
  input: object;
  output?: object;
  event?: object;
  permissions?: unknown;
}

function isContractLike(value: unknown): value is ContractLike {
  if (!value || typeof value !== "object") {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.name === "string" &&
    typeof rec.input === "object" &&
    rec.input !== null &&
    ((typeof rec.output === "object" && rec.output !== null) ||
      (typeof rec.event === "object" && rec.event !== null))
  );
}

function createCompatMockServer(extras?: {
  paseo?: unknown;
  registerAccessAuthenticator?: unknown;
}) {
  const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
  const hookHandlers = new Map<
    string,
    Array<(payload: unknown, ctx: unknown) => Promise<unknown>>
  >();
  const pendingReads: Promise<unknown>[] = [];

  const baseServer: PluginServerContext = {
    registerSettings(definition) {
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
      rpcHandlers.set(contract.name, async (input, ctx) =>
        (handler as (i: unknown, c: unknown) => unknown)(input, ctx),
      );
    },
    addHook(name, handler) {
      const list = hookHandlers.get(name) ?? [];
      list.push(async (payload, ctx) =>
        (handler as (p: unknown, c: unknown) => unknown)(payload, ctx),
      );
      hookHandlers.set(name, list);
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

  const server = {
    ...baseServer,
    ...(extras?.paseo !== undefined ? { paseo: extras.paseo } : {}),
    ...(extras?.registerAccessAuthenticator !== undefined
      ? { registerAccessAuthenticator: extras.registerAccessAuthenticator }
      : {}),
  } as PluginServerContext;

  return {
    server,
    rpcHandlers,
    hookHandlers,
    flushInitialReads: async () => {
      await Promise.allSettled(pendingReads);
      await new Promise((resolve) => setTimeout(resolve, 25));
    },
  };
}

function initTempGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test Dev"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "# test\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
}

describe("Paseo 0.22.1 & 0.22.2 compatibility", () => {
  let tmpDir: string;
  let teardown: PluginCleanup | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-0222-compat-"));
    teardown = undefined;
  });

  afterEach(async () => {
    if (typeof teardown === "function") {
      await teardown();
      teardown = undefined;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("annotates all 104 RPC and subscription contracts with valid PASEO_DAEMON_PERMISSIONS", () => {
    const allowed = new Set<string>(PASEO_DAEMON_PERMISSIONS);
    expect(PASEO_DAEMON_PERMISSIONS).toHaveLength(9);

    const botKeys = new Set(Object.keys(BotContracts));
    const botContracts = Object.entries(BotContracts)
      .filter(
        ([key, value]) =>
          (key.endsWith("Rpc") || key.endsWith("Subscription")) && isContractLike(value),
      )
      .map(([key, value]) => ({ key, contract: value as ContractLike }));

    const coreContracts = Object.entries(Contracts)
      .filter(
        ([key, value]) =>
          !botKeys.has(key) &&
          (key.endsWith("Rpc") || key.endsWith("Subscription")) &&
          isContractLike(value),
      )
      .map(([key, value]) => ({ key, contract: value as ContractLike }));

    const botRpcs = botContracts.filter((c) => "output" in c.contract);
    const botSubs = botContracts.filter((c) => "event" in c.contract);
    const coreRpcs = coreContracts.filter((c) => "output" in c.contract);
    const coreSubs = coreContracts.filter((c) => "event" in c.contract);

    expect(coreRpcs).toHaveLength(47);
    expect(coreSubs).toHaveLength(1);
    expect(botRpcs).toHaveLength(77);
    expect(botSubs).toHaveLength(2);

    const allContracts = [...coreContracts, ...botContracts];
    const seenNames = new Set<string>();
    for (const { key, contract } of allContracts) {
      expect(seenNames.has(contract.name), `Duplicate contract name: ${contract.name}`).toBe(false);
      seenNames.add(contract.name);

      expect(Array.isArray(contract.permissions), `${key} missing permissions array`).toBe(true);
      const perms = contract.permissions as unknown[];
      expect(perms.length, `${key} has empty permissions`).toBeGreaterThan(0);
      for (const perm of perms) {
        expect(typeof perm, `${key} permission must be string`).toBe("string");
        expect(allowed.has(perm as string), `${key} has invalid permission ${String(perm)}`).toBe(
          true,
        );
      }
    }
    expect(seenNames.size).toBe(127);

    expect(teamCollabModelRoutingPoolInspectRpc.permissions).toEqual(["daemon.read"]);
    expect(teamCollabModelRoutingPreviewRpc.permissions).toEqual(["daemon.read"]);

    expect(teamCollabRosterStatusRpc.permissions).toEqual(["daemon.read", "workspace.read"]);
    expect(teamCollabHandoffCrossHostUnlockRpc.permissions).toEqual(["workspace.manage"]);
    expect(teamCollabBotsTriggerRunRpc.permissions).toEqual(["automation.manage", "daemon.manage"]);
    expect(teamCollabWorkspacesAgentCancelRpc.permissions).toEqual([
      "workspace.write",
      "hub.execute",
    ]);
    expect(teamCollabSoundEventsSubscription.permissions).toEqual(["workspace.read"]);
    expect(teamCollabBotsTasksEventsSubscription.permissions).toEqual(["workspace.read"]);
    expect(teamCollabBotsDelegationFooterStateRpc.permissions).toEqual(["workspace.read"]);
    expect(teamCollabBotsDelegationFooterEventsSubscription.permissions).toEqual([
      "workspace.read",
    ]);
    expect(teamCollabBotsTaskDecisionsListRpc.permissions).toEqual(["workspace.read"]);
    expect(teamCollabBotsDecisionConfirmRpc.permissions).toEqual(["workspace.write"]);
    expect(teamCollabBotsDecisionOverrideRpc.permissions).toEqual(["workspace.write"]);
    expect(teamCollabBotsProgressReportReadRpc.permissions).toEqual(["workspace.read"]);
    expect(teamCollabBotsKnowledgeMoveRpc.permissions).toEqual(["daemon.manage"]);
    expect(teamCollabBotsEvolutionBatchDecideRpc.permissions).toEqual(["daemon.manage"]);
    expect(teamCollabBotsEvolutionListHistoryRpc.permissions).toEqual(["workspace.read"]);
    expect(teamCollabBotsEvolutionRollbackRpc.permissions).toEqual(["daemon.manage"]);
  });

  it("keeps server.paseo pinned when short-lived ctx.paseo arrives on Paseo 0.22.2, and still captures ctx.paseo on 0.22.1", async () => {
    const seedBotAndDelegation = (dir: string, suffix: string) => {
      const store = new BotStore({ dataDir: dir });
      store.upsertBot(
        makeBotDefinition({
          id: `compat-bot-${suffix}`,
          name: "Compat Bot",
          scope: "personal",
          ownerMemberId: "alice",
          teamSlug: null,
          primaryAgentId: `ag_pri_${suffix}`,
        }),
      );
      const mem = new BotMemoryStore(store);
      mem.upsertThread({
        threadId: `thr_${suffix}`,
        botId: `compat-bot-${suffix}`,
        agentId: `ag_bot_${suffix}`,
        title: "Compat Thread",
        isPrimary: false,
        createdByMemberId: "alice",
        createdAt: "2026-12-22T00:00:00.000Z",
        lastActivityAt: "2026-12-22T00:00:00.000Z",
      });
      mem.createDelegation({
        delegationId: `del_${suffix}`,
        callerAgentId: `ag_caller_${suffix}`,
        callerWorkspaceId: "ws_compat",
        callerTitle: "Caller",
        botId: `compat-bot-${suffix}`,
        botName: "Compat Bot",
        botThreadId: `thr_${suffix}`,
        botAgentId: `ag_bot_${suffix}`,
        actorMemberId: "alice",
        taskSummary: "Check lifecycle paseo",
        intent: "task",
        mode: "async",
        status: "running",
        verdict: null,
        resultSummary: null,
        callbackDelivered: false,
        createdAt: "2026-12-22T00:00:00.000Z",
        updatedAt: "2026-12-22T00:00:00.000Z",
        completedAt: null,
      });
      mem.close();
    };

    const makeMockPaseo = () => {
      const sent: Array<{ agentId: string; text: string }> = [];
      const hostsList = vi.fn(async () => ({
        self: { serverId: "h_test", label: "Test Host" },
        hosts: [],
      }));
      const providersSnapshot = vi.fn(async () => ({ entries: [] }));
      const agentsList = vi.fn(async () => ({
        entries: [],
        pageInfo: { hasMore: false, nextCursor: null },
      }));
      const agentsRef = vi.fn((id: string) => ({
        id,
        current: () => null,
        refresh: async () => null,
        send: async (text: string) => {
          sent.push({ agentId: id, text });
        },
      }));
      return {
        api: {
          hosts: { list: hostsList },
          providers: { snapshot: providersSnapshot },
          agents: { list: agentsList, ref: agentsRef },
        },
        sent,
        hostsList,
        providersSnapshot,
        agentsList,
        agentsRef,
      };
    };

    // Paseo 0.22.2: server.paseo must not be overwritten by short-lived ctx.paseo
    const dir0222 = path.join(tmpDir, "v0222");
    fs.mkdirSync(dir0222, { recursive: true });
    seedBotAndDelegation(dir0222, "0222");
    const servicePaseo = makeMockPaseo();
    const shortLivedPaseo = makeMockPaseo();
    const mock0222 = createCompatMockServer({
      paseo: servicePaseo.api,
      registerAccessAuthenticator: vi.fn(),
    });
    teardown = contribute(mock0222.server, { dataDir: dir0222 });
    await mock0222.flushInitialReads();

    const botsList0222 = mock0222.rpcHandlers.get(teamCollabBotsListRpc.name)!;
    const namingStatus0222 = mock0222.rpcHandlers.get(teamCollabNamingStatusRpc.name)!;
    const archiveHook0222 = mock0222.hookHandlers.get("agent.archive.after")![0]!;

    await botsList0222({ actorMemberId: "alice" }, { paseo: shortLivedPaseo.api });
    await namingStatus0222({}, { paseo: shortLivedPaseo.api });
    expect(servicePaseo.hostsList).toHaveBeenCalled();
    expect(servicePaseo.providersSnapshot).toHaveBeenCalled();
    expect(shortLivedPaseo.hostsList).not.toHaveBeenCalled();
    expect(shortLivedPaseo.providersSnapshot).not.toHaveBeenCalled();

    await archiveHook0222(
      { agent: { id: "ag_bot_0222" }, archivedAt: "2026-12-22T01:00:00.000Z" },
      { paseo: undefined },
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(servicePaseo.sent.some((m) => m.agentId === "ag_caller_0222")).toBe(true);
    expect(shortLivedPaseo.agentsRef).not.toHaveBeenCalled();

    await teardown();
    teardown = undefined;

    // Paseo 0.22.1: without server.paseo, capturePaseo still stores ctx.paseo as latestPaseo
    const dir0221 = path.join(tmpDir, "v0221");
    fs.mkdirSync(dir0221, { recursive: true });
    seedBotAndDelegation(dir0221, "0221");
    const ctxPaseo0221 = makeMockPaseo();
    const mock0221 = createCompatMockServer();
    teardown = contribute(mock0221.server, { dataDir: dir0221 });
    await mock0221.flushInitialReads();

    const botsList0221 = mock0221.rpcHandlers.get(teamCollabBotsListRpc.name)!;
    const archiveHook0221 = mock0221.hookHandlers.get("agent.archive.after")![0]!;
    await botsList0221({ actorMemberId: "alice" }, { paseo: ctxPaseo0221.api });
    await archiveHook0221(
      { agent: { id: "ag_bot_0221" }, archivedAt: "2026-12-22T01:00:00.000Z" },
      { paseo: undefined },
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(ctxPaseo0221.sent.some((m) => m.agentId === "ag_caller_0221")).toBe(true);
  });

  it("supports dual-mode agent.permission.before (0.22.1 respondToPermission vs 0.22.2 non-blocking deny decision <= 400 chars)", async () => {
    const repoDir = path.join(tmpDir, "repo");
    initTempGitRepo(repoDir);

    const makePermissionPaseo = (metadata: Record<string, unknown>, hangRefresh: boolean) => {
      const respondToPermission = vi.fn(async () => {});
      const wsSnap = {
        id: "ws_perm",
        projectId: "proj_1",
        projectDisplayName: "Compat",
        projectRootPath: repoDir,
        workspaceDirectory: repoDir,
        workspaceKind: "worktree",
        name: "Perm WS",
        archivingAt: null,
        labels: [],
        metadata,
      };
      return {
        api: {
          hosts: { list: async () => ({ self: { serverId: "h_perm", label: "Perm" }, hosts: [] }) },
          workspaces: {
            list: async () => ({
              entries: [wsSnap],
              pageInfo: { hasMore: false, nextCursor: null },
            }),
            ref: () => ({
              current: () => wsSnap,
              refresh: () => (hangRefresh ? new Promise(() => {}) : Promise.resolve(wsSnap)),
            }),
          },
          agents: {
            ref: (id: string) => ({
              id,
              current: () => ({
                id,
                workspaceId: "ws_perm",
                cwd: repoDir,
                title: "Dev",
                metadata: {},
              }),
              refresh: () =>
                hangRefresh
                  ? new Promise(() => {})
                  : Promise.resolve({
                      agent: {
                        id,
                        workspaceId: "ws_perm",
                        cwd: repoDir,
                        title: "Dev",
                        metadata: {},
                      },
                    }),
              respondToPermission,
            }),
          },
        },
        respondToPermission,
      };
    };

    const baseAgent = {
      id: "ag_perm_1",
      workspaceId: "ws_perm",
      parentAgentId: null,
      provider: "claude",
      cwd: repoDir,
      title: "Dev",
      background: false,
      metadata: {},
    };

    // 0.22.1: calls respondToPermission and returns undefined
    const paseo0221 = makePermissionPaseo({}, false);
    const mock0221 = createCompatMockServer();
    teardown = contribute(mock0221.server, { dataDir: path.join(tmpDir, "perm-0221") });
    await mock0221.flushInitialReads();
    const hook0221 = mock0221.hookHandlers.get("agent.permission.before")![0]!;

    const res0221 = await hook0221(
      {
        agent: baseAgent,
        request: {
          id: "req_0221",
          kind: "tool",
          name: "Bash",
          detail: { type: "shell", command: 'git commit -m "blocked"' },
        },
      },
      { paseo: paseo0221.api },
    );
    expect(res0221).toBeUndefined();
    expect(paseo0221.respondToPermission).toHaveBeenCalledTimes(1);
    expect(paseo0221.respondToPermission).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "req_0221",
        response: expect.objectContaining({ behavior: "deny" }),
      }),
    );

    await teardown();
    teardown = undefined;

    // 0.22.2: returns blocking { type: "deny", message } promptly even when refresh() never resolves
    const paseo0222Unclaimed = makePermissionPaseo({}, true);
    const mock0222 = createCompatMockServer({
      paseo: paseo0222Unclaimed.api,
      registerAccessAuthenticator: vi.fn(),
    });
    teardown = contribute(mock0222.server, { dataDir: path.join(tmpDir, "perm-0222") });
    await mock0222.flushInitialReads();
    const hook0222 = mock0222.hookHandlers.get("agent.permission.before")![0]!;

    const t0 = Date.now();
    const resUnclaimed = (await hook0222(
      {
        agent: baseAgent,
        request: {
          id: "req_0222_unclaimed",
          kind: "tool",
          name: "Bash",
          detail: { type: "shell", command: 'git commit -m "blocked"' },
        },
      },
      { paseo: paseo0222Unclaimed.api },
    )) as { type: string; message: string } | undefined;
    expect(Date.now() - t0).toBeLessThan(200);
    expect(paseo0222Unclaimed.respondToPermission).not.toHaveBeenCalled();
    expect(resUnclaimed?.type).toBe("deny");
    expect(typeof resUnclaimed?.message).toBe("string");
    expect(resUnclaimed!.message.length).toBeGreaterThan(0);
    expect(resUnclaimed!.message.length).toBeLessThanOrEqual(400);

    // Non-git-write returns undefined immediately while refresh() hangs forever
    const t1 = Date.now();
    const resAllowed = await hook0222(
      {
        agent: baseAgent,
        request: {
          id: "req_0222_allowed",
          kind: "tool",
          name: "Bash",
          detail: { type: "shell", command: "npm test" },
        },
      },
      { paseo: paseo0222Unclaimed.api },
    );
    expect(Date.now() - t1).toBeLessThan(200);
    expect(resAllowed).toBeUndefined();
    expect(paseo0222Unclaimed.respondToPermission).not.toHaveBeenCalled();

    await teardown();
    teardown = undefined;

    // 0.22.2 migrated workspace with oversized targetHostLabel clamps deny message to <= 400 chars
    const longLabel = "H".repeat(500);
    const paseo0222Migrated = makePermissionPaseo(
      {
        [TEAM_COLLAB_MIGRATED_TO_META_KEY]: {
          transferId: "tr_1",
          lineageId: "lin_1",
          targetHostId: "host_b",
          targetHostLabel: longLabel,
          targetWorkspaceId: "ws_b",
          targetBranch: "feat/compat",
          targetCommitSha: "abc1234",
          migratedAt: "2026-12-22T00:00:00.000Z",
        },
      },
      true,
    );
    const mock0222Mig = createCompatMockServer({
      paseo: paseo0222Migrated.api,
      registerAccessAuthenticator: vi.fn(),
    });
    teardown = contribute(mock0222Mig.server, { dataDir: path.join(tmpDir, "perm-0222-mig") });
    await mock0222Mig.flushInitialReads();
    const hook0222Mig = mock0222Mig.hookHandlers.get("agent.permission.before")![0]!;

    const resMigrated = (await hook0222Mig(
      {
        agent: baseAgent,
        request: {
          id: "req_0222_mig",
          kind: "tool",
          name: "Bash",
          detail: { type: "shell", command: 'git commit -m "blocked"' },
        },
      },
      { paseo: paseo0222Migrated.api },
    )) as { type: string; message: string } | undefined;
    expect(paseo0222Migrated.respondToPermission).not.toHaveBeenCalled();
    expect(resMigrated?.type).toBe("deny");
    expect(resMigrated!.message).toContain("已迁出至主机「HHH");
    expect(resMigrated!.message.length).toBe(400);
  });

  it("routes workspace.assign.request and workspace RPC handlers through server.paseo on Paseo 0.22.2", async () => {
    const dir = path.join(tmpDir, "ws-assign-0222");
    fs.mkdirSync(dir, { recursive: true });
    const makeWorkspacePaseo = (metadata: Record<string, unknown>) => {
      const state = { metadata: { ...metadata } };
      const refCalls: string[] = [];
      const setMetadata = vi.fn(async (patch: Record<string, unknown>) => {
        Object.assign(state.metadata, patch);
      });
      const setLabel = vi.fn(async () => ({ labels: [] }));
      const workspacesRef = vi.fn((id: string) => {
        refCalls.push(id);
        return {
          id,
          current: () => ({
            id,
            workspaceDirectory: dir,
            projectRootPath: dir,
            labels: [],
            metadata: state.metadata,
          }),
          refresh: async () => ({
            id,
            workspaceDirectory: dir,
            projectRootPath: dir,
            labels: [],
            metadata: state.metadata,
          }),
          setMetadata,
          setLabel,
        };
      });
      return {
        api: {
          hosts: {
            list: vi.fn(async () => ({
              self: { serverId: "h_ws", label: "WS Host" },
              hosts: [],
            })),
          },
          providers: { snapshot: vi.fn(async () => ({ entries: [] })) },
          workspaces: {
            list: vi.fn(async () => ({
              entries: [],
              pageInfo: { hasMore: false, nextCursor: null },
            })),
            ref: workspacesRef,
          },
          agents: {
            list: vi.fn(async () => ({
              entries: [],
              pageInfo: { hasMore: false, nextCursor: null },
            })),
            ref: vi.fn((id: string) => ({
              id,
              current: () => null,
              refresh: async () => null,
            })),
          },
        },
        workspacesRef,
        setMetadata,
        refCalls,
      };
    };

    const servicePaseo = makeWorkspacePaseo({});
    const shortLivedPaseo = makeWorkspacePaseo({});
    const mock = createCompatMockServer({
      paseo: servicePaseo.api,
      registerAccessAuthenticator: vi.fn(),
    });
    teardown = contribute(mock.server, { dataDir: dir });
    await mock.flushInitialReads();

    const assignHandler = mock.rpcHandlers.get(teamCollabWorkspaceAssignRpc.name)!;
    const result = await assignHandler(
      { workspaceId: "ws_assign_target", memberId: null },
      { paseo: shortLivedPaseo.api },
    );

    expect(result).toMatchObject({ workspaceId: "ws_assign_target", owner: null });
    expect(servicePaseo.workspacesRef).toHaveBeenCalledWith("ws_assign_target");
    expect(servicePaseo.setMetadata).toHaveBeenCalled();
    expect(shortLivedPaseo.workspacesRef).not.toHaveBeenCalled();
    expect(shortLivedPaseo.setMetadata).not.toHaveBeenCalled();
  });
});
