// @vitest-environment node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { BotGraphService } from "../server/bot-graph-service.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import { BoundedIdempotencyCache } from "../server/command-center-writes.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  checkWorkspaceEditAuthorization,
  executeWorkspaceAgentCancel,
  type WorkspaceAgentCancelPaseoLike,
} from "../server/workspace-agent-cancel.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  SYSTEM_BOT_MEMBER_ID,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  teamCollabWorkspacesAgentCancelRpc,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function initGitRepo(dir: string, dirty = false): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "# demo\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  if (dirty) {
    fs.writeFileSync(path.join(dir, "uncommitted.ts"), "export const x = 1;\n");
  }
}

function makeOwnerMeta(id = "alice", name = "Alice") {
  return {
    [TEAM_COLLAB_OWNER_META_KEY]: {
      id,
      name,
      email: `${id}@example.com`,
      kind: "member" as const,
      assignedAt: "2027-01-01T00:00:00.000Z",
    },
  };
}

function makePaseoStub(options: {
  agent?: Record<string, unknown> | null;
  ws?: Record<string, unknown> | null;
  selfServerId?: string;
  hosts?: Array<{ serverId: string; status: string }>;
  remoteClient?: WorkspaceAgentCancelPaseoLike | null;
  remoteClientThrow?: boolean;
  cancelFn?: () => Promise<unknown>;
  stopFn?: () => Promise<unknown>;
  deleteFn?: () => Promise<unknown>;
  archiveFn?: () => Promise<unknown>;
}) {
  const cancelSpy = vi.fn(options.cancelFn ?? (async () => ({ ok: true })));
  const stopSpy = vi.fn(options.stopFn ?? (async () => ({ ok: true })));
  const deleteSpy = vi.fn(options.deleteFn ?? (async () => ({ ok: true })));
  const archiveSpy = vi.fn(options.archiveFn ?? (async () => ({ ok: true })));
  const clientSpy = vi.fn(async () => {
    if (options.remoteClientThrow) throw new Error("connect ECONNREFUSED");
    return options.remoteClient ?? null;
  });

  const api: WorkspaceAgentCancelPaseoLike = {
    hosts: {
      list: async () => ({
        self: { serverId: options.selfServerId ?? "host-local" },
        hosts: options.hosts ?? [],
      }),
      client: clientSpy,
    },
    agents: {
      ref: () =>
        ({
          refresh: async () => (options.agent ? { agent: options.agent } : null),
          current: () => options.agent ?? null,
          cancel: cancelSpy,
          stop: stopSpy,
          delete: deleteSpy,
          archive: archiveSpy,
        }) as unknown as NonNullable<
          ReturnType<NonNullable<NonNullable<WorkspaceAgentCancelPaseoLike["agents"]>["ref"]>>
        >,
    },
    workspaces: {
      ref: () => ({
        refresh: async () => options.ws ?? null,
        current: () => options.ws ?? null,
      }),
    },
  };

  return { api, cancelSpy, stopSpy, deleteSpy, archiveSpy, clientSpy };
}

describe("PR-E3 workspace agent cancel backend", () => {
  let tmpDir: string;
  let repoDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let usageLedger: UsageLedger;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-e3-cancel-backend-"));
    repoDir = path.join(tmpDir, "repo");
    initGitRepo(repoDir, false);
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({ dataDir: tmpDir });
  });

  afterEach(() => {
    usageLedger.close();
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("fails closed when request-scoped context.paseo is missing and records high-risk audit event", async () => {
    const res = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-1",
        agentId: "ag-1",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-missing-ctx",
        confirmDirty: false,
      },
      null,
      { botStore, usageLedger, getSelfHostId: () => "host-local" },
    );

    expect(res.ok).toBe(false);
    expect(res.code).toBe("permission_denied");

    const audits = usageLedger.queryAuditEvents({ category: "agent", limit: 10 }).events;
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      category: "agent",
      action: "workspace.agent_cancel",
      riskLevel: "high",
      actorId: "alice",
      workspaceId: "ws-1",
      agentId: "ag-1",
    });
  });

  it("index.server.ts RPC handler uses ctx.paseo ONLY and never falls back to server.paseo", async () => {
    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const pendingReads: Promise<unknown>[] = [];
    const serverCancelSpy = vi.fn(async () => {});
    const serverPaseo = {
      hosts: {
        list: async () => ({ self: { serverId: "host-local" }, hosts: [] }),
      },
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: {
              id: "ag-server",
              workspaceId: "ws-server",
              status: "running",
              activeTurn: { id: "turn-1" },
            },
          }),
          current: () => null,
          cancel: serverCancelSpy,
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({
            id: "ws-server",
            workspaceDirectory: repoDir,
            metadata: makeOwnerMeta("alice"),
          }),
          current: () => null,
        }),
      },
    };
    const mockServer = {
      paseo: serverPaseo,
      registerSettings(definition: { schema: { parse: (v: unknown) => unknown } }) {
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
      handle(contract: { name: string }, handler: (i: unknown, c: unknown) => unknown) {
        handlers.set(contract.name, async (i, c) => handler(i, c));
      },
      addHook: () => () => {},
      on: () => () => {},
      before: () => () => {},
      registerProvider() {},
      registerUsageSource() {},
      registerWorktreeManager: () => () => {},
      registerTunnelProvider: () => () => {},
      notifications: { send: async () => ({ status: "deduplicated" }) },
    } as unknown as PluginServerContext;

    const teardown: PluginCleanup | undefined = contribute(mockServer, {
      dataDir: path.join(tmpDir, "entry"),
    });
    await Promise.allSettled(pendingReads);
    try {
      const cancelHandler = handlers.get(teamCollabWorkspacesAgentCancelRpc.name)!;
      expect(cancelHandler).toBeTypeOf("function");

      const res = (await cancelHandler(
        {
          workspaceId: "ws-server",
          agentId: "ag-server",
          actorMemberId: "alice",
          expectedTurnId: "turn-1",
          idempotencyKey: "k-entry-no-ctx",
          confirmDirty: false,
        },
        { paseo: undefined },
      )) as { ok: boolean; code: string };

      expect(res.ok).toBe(false);
      expect(res.code).toBe("permission_denied");
      expect(serverCancelSpy).not.toHaveBeenCalled();
    } finally {
      await teardown?.();
    }
  });

  it("denies non-owner, missing owner metadata, and canMemberEdit=false", async () => {
    const baseAgent = {
      id: "ag-1",
      workspaceId: "ws-1",
      status: "running",
      activeTurn: { id: "turn-1" },
    };

    const nonOwner = makePaseoStub({
      agent: baseAgent,
      ws: { id: "ws-1", workspaceDirectory: repoDir, metadata: makeOwnerMeta("bob", "Bob") },
    });
    const resNonOwner = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-1",
        agentId: "ag-1",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-non-owner",
        confirmDirty: false,
      },
      nonOwner.api,
      { botStore, usageLedger },
    );
    expect(resNonOwner.ok).toBe(false);
    expect(resNonOwner.code).toBe("permission_denied");
    expect(nonOwner.cancelSpy).not.toHaveBeenCalled();

    const missingOwner = makePaseoStub({
      agent: baseAgent,
      ws: { id: "ws-1", workspaceDirectory: repoDir, metadata: {} },
    });
    const resMissingOwner = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-1",
        agentId: "ag-1",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-missing-owner",
        confirmDirty: false,
      },
      missingOwner.api,
      { botStore, usageLedger },
    );
    expect(resMissingOwner.ok).toBe(false);
    expect(resMissingOwner.code).toBe("permission_denied");

    const explicitDenied = makePaseoStub({
      agent: baseAgent,
      ws: {
        id: "ws-1",
        workspaceDirectory: repoDir,
        canMemberEdit: false,
        metadata: makeOwnerMeta("alice"),
      },
    });
    const resExplicitDenied = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-1",
        agentId: "ag-1",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-can-edit-false",
        confirmDirty: false,
      },
      explicitDenied.api,
      { botStore, usageLedger },
    );
    expect(resExplicitDenied.ok).toBe(false);
    expect(resExplicitDenied.code).toBe("permission_denied");
    expect(explicitDenied.cancelSpy).not.toHaveBeenCalled();
  });

  it("refuses to interrupt internal managed Team Bots", async () => {
    const stub = makePaseoStub({
      agent: {
        id: "ag-bot-1",
        workspaceId: "ws-1",
        status: "running",
        activeTurn: { id: "turn-1" },
        metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "ops-bot" },
      },
      ws: { id: "ws-1", workspaceDirectory: repoDir, metadata: makeOwnerMeta("alice") },
    });

    const res = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-1",
        agentId: "ag-bot-1",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-internal-bot",
        confirmDirty: false,
      },
      stub.api,
      { botStore, usageLedger },
    );

    expect(res.ok).toBe(false);
    expect(res.code).toBe("internal_bot_protected");
    expect(stub.cancelSpy).not.toHaveBeenCalled();
    expect(
      usageLedger
        .queryAuditEvents({ category: "agent", limit: 5 })
        .events.some((e) => e.summary.includes("internal_bot_protected")),
    ).toBe(true);
  });

  it("rejects offline remote host with host_offline and routes online remote host in one hop", async () => {
    const offline = makePaseoStub({
      selfServerId: "host-local",
      hosts: [{ serverId: "host-remote", status: "offline" }],
      agent: {
        id: "ag-1",
        workspaceId: "ws-1",
        status: "running",
        activeTurn: { id: "turn-1" },
      },
      ws: { id: "ws-1", workspaceDirectory: repoDir, metadata: makeOwnerMeta("alice") },
    });

    const resOffline = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-1",
        agentId: "ag-1",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-offline",
        serverId: "host-remote",
        confirmDirty: false,
      },
      offline.api,
      { botStore, usageLedger, getSelfHostId: () => "host-local" },
    );
    expect(resOffline.ok).toBe(false);
    expect(resOffline.code).toBe("host_offline");
    expect(offline.clientSpy).not.toHaveBeenCalled();
    expect(offline.cancelSpy).not.toHaveBeenCalled();

    const inspectGitSpy = vi.fn(async () => ({
      gitBranch: null,
      isDirty: false,
      dirtyFileCount: 0,
      changedFiles: [],
    }));
    const remoteInner = makePaseoStub({
      agent: {
        id: "ag-remote-1",
        workspaceId: "ws-remote",
        status: "running",
        activeTurn: { id: "turn-r1" },
      },
      ws: {
        id: "ws-remote",
        workspaceDirectory: "/remote/host/path/repo",
        isDirty: false,
        metadata: makeOwnerMeta("alice"),
      },
    });
    const hostProxy = makePaseoStub({
      selfServerId: "host-local",
      hosts: [{ serverId: "host-remote", status: "online" }],
      remoteClient: remoteInner.api,
    });

    const resOnline = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-remote",
        agentId: "ag-remote-1",
        actorMemberId: "alice",
        expectedTurnId: "turn-r1",
        idempotencyKey: "k-remote-ok",
        serverId: "host-remote",
        confirmDirty: false,
      },
      hostProxy.api,
      {
        botStore,
        usageLedger,
        getSelfHostId: () => "host-local",
        inspectGitWorkingTree: inspectGitSpy,
      },
    );
    expect(resOnline.ok).toBe(true);
    expect(resOnline.serverId).toBe("host-remote");
    expect(inspectGitSpy).not.toHaveBeenCalled();
    expect(hostProxy.clientSpy).toHaveBeenCalledTimes(1);
    expect(hostProxy.clientSpy).toHaveBeenCalledWith("host-remote");
    expect(remoteInner.cancelSpy).toHaveBeenCalledTimes(1);
    expect(remoteInner.stopSpy).not.toHaveBeenCalled();
    expect(remoteInner.deleteSpy).not.toHaveBeenCalled();
    expect(remoteInner.archiveSpy).not.toHaveBeenCalled();

    // Remote with unknown cached isDirty requires explicit confirmation without probing local git
    const remoteUnknownInner = makePaseoStub({
      agent: {
        id: "ag-remote-2",
        workspaceId: "ws-remote-unk",
        status: "running",
        activeTurn: { id: "turn-r2" },
      },
      ws: {
        id: "ws-remote-unk",
        workspaceDirectory: repoDir,
        metadata: makeOwnerMeta("alice"),
      },
    });
    const hostProxyUnk = makePaseoStub({
      selfServerId: "host-local",
      hosts: [{ serverId: "host-remote", status: "online" }],
      remoteClient: remoteUnknownInner.api,
    });
    const resRemoteUnknown = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-remote-unk",
        agentId: "ag-remote-2",
        actorMemberId: "alice",
        expectedTurnId: "turn-r2",
        idempotencyKey: "k-remote-unk",
        serverId: "host-remote",
        confirmDirty: false,
      },
      hostProxyUnk.api,
      {
        botStore,
        usageLedger,
        getSelfHostId: () => "host-local",
        inspectGitWorkingTree: inspectGitSpy,
      },
    );
    expect(resRemoteUnknown.ok).toBe(false);
    expect(resRemoteUnknown.code).toBe("dirty_confirmation_required");
    expect(resRemoteUnknown.dirtyUnknown).toBe(true);
    expect(resRemoteUnknown.dirtyReason).toBe("remote_probe_unavailable");
    expect(inspectGitSpy).not.toHaveBeenCalled();
    expect(remoteUnknownInner.cancelSpy).not.toHaveBeenCalled();
  });

  it("rejects stale expectedTurnId with turn_conflict", async () => {
    const stub = makePaseoStub({
      agent: {
        id: "ag-1",
        workspaceId: "ws-1",
        status: "running",
        activeTurn: { id: "turn-new-2" },
      },
      ws: { id: "ws-1", workspaceDirectory: repoDir, metadata: makeOwnerMeta("alice") },
    });

    const res = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-1",
        agentId: "ag-1",
        actorMemberId: "alice",
        expectedTurnId: "turn-old-1",
        idempotencyKey: "k-turn-conflict",
        confirmDirty: false,
      },
      stub.api,
      { botStore, usageLedger },
    );

    expect(res.ok).toBe(false);
    expect(res.code).toBe("turn_conflict");
    expect(res.currentTurnId).toBe("turn-new-2");
    expect(stub.cancelSpy).not.toHaveBeenCalled();
  });

  it("blocks dirty workspace unless confirmDirty=true and sanitizes dirty file list", async () => {
    const dirtyRepo = path.join(tmpDir, "dirty-repo");
    initGitRepo(dirtyRepo, true);

    const stub = makePaseoStub({
      agent: {
        id: "ag-1",
        workspaceId: "ws-dirty",
        status: "running",
        activeTurn: { id: "turn-1" },
      },
      ws: { id: "ws-dirty", workspaceDirectory: dirtyRepo, metadata: makeOwnerMeta("alice") },
    });

    const blocked = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-dirty",
        agentId: "ag-1",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-dirty-1",
        confirmDirty: false,
      },
      stub.api,
      { botStore, usageLedger },
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("dirty_confirmation_required");
    expect(blocked.isDirty).toBe(true);
    expect(blocked.dirtyUnknown).toBe(false);
    expect(blocked.dirtyFileCount).toBe(1);
    expect(blocked.dirtyFiles).toContain("uncommitted.ts");
    expect(stub.cancelSpy).not.toHaveBeenCalled();

    const allowed = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-dirty",
        agentId: "ag-1",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-dirty-2",
        confirmDirty: true,
        reason: "stuck retry token=sk-supersecret1234567890",
      },
      stub.api,
      { botStore, usageLedger },
    );
    expect(allowed.ok).toBe(true);
    expect(allowed.cancelledTurnId).toBe("turn-1");
    expect(stub.cancelSpy).toHaveBeenCalledTimes(1);

    const successAudit = usageLedger
      .queryAuditEvents({ category: "agent", limit: 10 })
      .events.find((e) => e.summary.includes("cancelled"));
    expect(successAudit).toBeTruthy();
    expect(successAudit!.riskLevel).toBe("high");
    expect(successAudit!.detail).not.toContain("sk-supersecret1234567890");
  });

  it("fail-safe blocks when dirty probe times out/returns unknown and honors cached gitRuntime.isDirty", async () => {
    const stub = makePaseoStub({
      agent: {
        id: "ag-1",
        workspaceId: "ws-unk",
        status: "running",
        activeTurn: { id: "turn-1" },
      },
      ws: { id: "ws-unk", workspaceDirectory: repoDir, metadata: makeOwnerMeta("alice") },
    });

    const blockedUnknown = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-unk",
        agentId: "ag-1",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-unk-1",
        confirmDirty: false,
      },
      stub.api,
      {
        botStore,
        usageLedger,
        inspectGitWorkingTree: async () => ({
          gitBranch: null,
          isDirty: null,
          dirtyFileCount: null,
          changedFiles: [],
        }),
      },
    );
    expect(blockedUnknown.ok).toBe(false);
    expect(blockedUnknown.code).toBe("dirty_confirmation_required");
    expect(blockedUnknown.isDirty).toBeNull();
    expect(blockedUnknown.dirtyUnknown).toBe(true);
    expect(stub.cancelSpy).not.toHaveBeenCalled();

    const confirmedUnknown = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-unk",
        agentId: "ag-1",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-unk-2",
        confirmDirty: true,
      },
      stub.api,
      {
        botStore,
        usageLedger,
        inspectGitWorkingTree: async () => ({
          gitBranch: null,
          isDirty: null,
          dirtyFileCount: null,
          changedFiles: [],
        }),
      },
    );
    expect(confirmedUnknown.ok).toBe(true);
    expect(stub.cancelSpy).toHaveBeenCalledTimes(1);

    const cachedDirtyStub = makePaseoStub({
      agent: {
        id: "ag-2",
        workspaceId: "ws-cached-dirty",
        status: "running",
        activeTurn: { id: "turn-2" },
      },
      ws: {
        id: "ws-cached-dirty",
        workspaceDirectory: repoDir,
        gitRuntime: { isDirty: true },
        metadata: makeOwnerMeta("alice"),
      },
    });
    const blockedCached = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-cached-dirty",
        agentId: "ag-2",
        actorMemberId: "alice",
        expectedTurnId: "turn-2",
        idempotencyKey: "k-cached-dirty",
        confirmDirty: false,
      },
      cachedDirtyStub.api,
      { botStore, usageLedger },
    );
    expect(blockedCached.ok).toBe(false);
    expect(blockedCached.code).toBe("dirty_confirmation_required");
    expect(blockedCached.isDirty).toBe(true);
    expect(cachedDirtyStub.cancelSpy).not.toHaveBeenCalled();
  });

  it("deduplicates repeated idempotencyKey without calling cancel twice and allows bot owner maintainers", async () => {
    botStore.upsertBot(
      makeBotDefinition({
        id: "team-ws-bot",
        scope: "team",
        ownerMemberId: "alice",
        maintainerMemberIds: ["carol"],
        teamSlug: "platform",
      }),
    );

    const cache = new BoundedIdempotencyCache();
    const stub = makePaseoStub({
      agent: {
        id: "ag-1",
        workspaceId: "ws-team",
        status: "running",
        activeTurn: { id: "turn-1" },
      },
      ws: {
        id: "ws-team",
        workspaceDirectory: repoDir,
        metadata: {
          [TEAM_COLLAB_BOT_ID_META_KEY]: "team-ws-bot",
          [TEAM_COLLAB_OWNER_META_KEY]: {
            id: SYSTEM_BOT_MEMBER_ID,
            name: "Team Bot",
            email: "bot@example.com",
            kind: "bot",
            assignedAt: "2027-01-01T00:00:00.000Z",
          },
        },
      },
    });

    const onSuccess = vi.fn();
    const first = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-team",
        agentId: "ag-1",
        actorMemberId: "carol",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-replay-1",
        confirmDirty: false,
      },
      stub.api,
      { botStore, usageLedger, idempotencyCache: cache, onCancelSuccess: onSuccess },
    );
    const second = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-team",
        agentId: "ag-1",
        actorMemberId: "carol",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-replay-1",
        confirmDirty: false,
      },
      stub.api,
      { botStore, usageLedger, idempotencyCache: cache, onCancelSuccess: onSuccess },
    );

    expect(first.ok).toBe(true);
    expect(first.replayed).toBe(false);
    expect(second.ok).toBe(true);
    expect(second.replayed).toBe(true);
    expect(stub.cancelSpy).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it("projects activeTurnId, canCancel, and cancelDisabledReason in BotGraphService without touching raw providers", async () => {
    const bot = makeBotDefinition({
      id: "ops-bot",
      scope: "team",
      ownerMemberId: "alice",
      teamSlug: "platform",
      primaryAgentId: "ag-ops-primary",
    });
    botStore.upsertBot(bot);
    memoryStore.upsertThread({
      threadId: "thr-ops-primary",
      botId: "ops-bot",
      agentId: "ag-ops-primary",
      title: "Ops Primary",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2027-01-01T07:00:00.000Z",
      lastActivityAt: "2027-01-01T07:00:00.000Z",
    });

    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "host-local",
      getRosterMembers: () => [
        {
          id: "alice",
          name: "Alice",
          email: "alice@example.com",
          teams: ["platform"],
          enabled: true,
        },
        { id: "bob", name: "Bob", email: "bob@example.com", teams: ["platform"], enabled: true },
      ],
    });
    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "host-local",
      getRosterMembers: () => [
        {
          id: "alice",
          name: "Alice",
          email: "alice@example.com",
          teams: ["platform"],
          enabled: true,
        },
        { id: "bob", name: "Bob", email: "bob@example.com", teams: ["platform"], enabled: true },
      ],
      listWorkspaces: async () => [
        {
          id: "ws-proj",
          name: "proj-ws",
          branch: "feat/cancel",
          hostId: "host-local",
          metadata: makeOwnerMeta("alice"),
          isDirty: true,
        },
      ],
    });

    const mockPaseo = {
      hosts: {
        list: async () => ({ self: { serverId: "host-local" }, hosts: [] }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              id: "ag-ws-worker",
              title: "Worker 1",
              workspaceId: "ws-proj",
              status: "running",
              activeTurn: { id: "turn-proj-1", startedAt: "2027-01-01T08:00:00.000Z" },
              parentAgentId: "ag-ops-primary",
              metadata: {},
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
      workspaces: {
        list: async () => ({
          entries: [],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
    };

    const aliceTopo = await graphService.getTopology({
      actorMemberId: "alice",
      mode: "live",
      paseo: mockPaseo as unknown as Parameters<typeof graphService.getTopology>[0]["paseo"],
    });
    const aliceAg = aliceTopo.workspaceGroups
      .find((w) => w.workspaceId === "ws-proj")
      ?.activeAgents.find((a) => a.agentId === "ag-ws-worker");
    expect(aliceAg?.activeTurnId).toBe("turn-proj-1");
    expect(aliceAg?.canCancel).toBe(true);
    expect(aliceAg?.cancelDisabledReason).toBeNull();
    expect(aliceAg?.serverId).toBe("host-local");

    const bobTopo = await graphService.getTopology({
      actorMemberId: "bob",
      mode: "live",
      paseo: mockPaseo as unknown as Parameters<typeof graphService.getTopology>[0]["paseo"],
    });
    const bobAg = bobTopo.workspaceGroups
      .find((w) => w.workspaceId === "ws-proj")
      ?.activeAgents.find((a) => a.agentId === "ag-ws-worker");
    expect(bobAg?.canCancel).toBe(false);
    expect(bobAg?.cancelDisabledReason).toBe("permission_denied");
  });

  it("fails closed when agent.workspaceId is missing or mismatched", async () => {
    for (const agentWs of [undefined, "ws-other"]) {
      const stub = makePaseoStub({
        agent: {
          id: "ag-mismatch",
          ...(agentWs ? { workspaceId: agentWs } : {}),
          status: "running",
          activeTurn: { id: "turn-1" },
        },
        ws: { id: "ws-1", workspaceDirectory: repoDir, metadata: makeOwnerMeta("alice") },
      });
      const res = await executeWorkspaceAgentCancel(
        {
          workspaceId: "ws-1",
          agentId: "ag-mismatch",
          actorMemberId: "alice",
          expectedTurnId: "turn-1",
          idempotencyKey: `k-mismatch-${agentWs ?? "missing"}`,
          confirmDirty: false,
        },
        stub.api,
        { botStore, usageLedger, getSelfHostId: () => "host-local" },
      );
      expect(res.ok).toBe(false);
      expect(res.code).toBe("permission_denied");
      expect(res.serverId).toBe("host-local");
      expect(stub.cancelSpy).not.toHaveBeenCalled();
    }
    const audits = usageLedger.queryAuditEvents({ category: "agent", limit: 10 }).events;
    expect(audits.filter((e) => e.summary.includes("denied_workspace_mismatch"))).toHaveLength(2);
  });

  it("authorizes workspace before looking up target agent (no enumeration oracle) and audits not_found", async () => {
    const agentRefSpy = vi.fn(() => null);
    const unauthorizedPaseo: WorkspaceAgentCancelPaseoLike = {
      agents: { ref: agentRefSpy },
      workspaces: {
        ref: () => ({
          refresh: async () => ({
            id: "ws-1",
            workspaceDirectory: repoDir,
            metadata: makeOwnerMeta("bob", "Bob"),
          }),
          current: () => null,
        }),
      },
    };
    const resDenied = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-1",
        agentId: "ag-secret-bot",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-enum-guard",
        confirmDirty: false,
      },
      unauthorizedPaseo,
      { botStore, usageLedger, getSelfHostId: () => "host-local" },
    );
    expect(resDenied.ok).toBe(false);
    expect(resDenied.code).toBe("permission_denied");
    expect(agentRefSpy).not.toHaveBeenCalled();

    const missingAgentPaseo: WorkspaceAgentCancelPaseoLike = {
      agents: { ref: () => null },
      workspaces: {
        ref: () => ({
          refresh: async () => ({
            id: "ws-1",
            workspaceDirectory: repoDir,
            metadata: makeOwnerMeta("alice"),
          }),
          current: () => null,
        }),
      },
    };
    const resNotFound = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-1",
        agentId: "ag-gone",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-not-found",
        confirmDirty: false,
      },
      missingAgentPaseo,
      { botStore, usageLedger, getSelfHostId: () => "host-local" },
    );
    expect(resNotFound.ok).toBe(false);
    expect(resNotFound.code).toBe("not_found");
    expect(resNotFound.serverId).toBe("host-local");
    expect(
      usageLedger
        .queryAuditEvents({ category: "agent", limit: 10 })
        .events.some((e) => e.summary.includes("rejected_not_found")),
    ).toBe(true);
  });

  it("handles concurrent in-flight idempotency, isolates actors, skips caching failures, and catches payload mismatch", async () => {
    const cache = new BoundedIdempotencyCache();
    let releaseCancel!: () => void;
    const cancelGate = new Promise<void>((resolve) => {
      releaseCancel = resolve;
    });
    const stub = makePaseoStub({
      agent: {
        id: "ag-1",
        workspaceId: "ws-1",
        status: "running",
        activeTurn: { id: "turn-1" },
      },
      ws: { id: "ws-1", workspaceDirectory: repoDir, metadata: makeOwnerMeta("alice") },
      cancelFn: async () => {
        await cancelGate;
      },
    });
    const p1 = executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-1",
        agentId: "ag-1",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-inflight",
        confirmDirty: false,
      },
      stub.api,
      { botStore, usageLedger, idempotencyCache: cache },
    );
    const p2 = executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-1",
        agentId: "ag-1",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-inflight",
        confirmDirty: false,
      },
      stub.api,
      { botStore, usageLedger, idempotencyCache: cache },
    );
    // Let microtasks enter cancel() before releasing.
    await Promise.resolve();
    await Promise.resolve();
    releaseCancel();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r1.replayed).toBe(false);
    expect(r2.ok).toBe(true);
    expect(r2.replayed).toBe(true);
    expect(stub.cancelSpy).toHaveBeenCalledTimes(1);

    // Payload mismatch with same key returns structured cancel_failed + audit
    const mismatch = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-1",
        agentId: "ag-1",
        actorMemberId: "alice",
        expectedTurnId: "turn-different",
        idempotencyKey: "k-inflight",
        confirmDirty: false,
      },
      stub.api,
      { botStore, usageLedger, idempotencyCache: cache },
    );
    expect(mismatch.ok).toBe(false);
    expect(mismatch.code).toBe("cancel_failed");
    expect(
      usageLedger
        .queryAuditEvents({ category: "agent", limit: 20 })
        .events.some((e) => e.summary.includes("rejected_idempotency_mismatch")),
    ).toBe(true);

    // Cross-actor isolation: bob can reuse the same key for bob's workspace without collision
    const bobStub = makePaseoStub({
      agent: {
        id: "ag-bob",
        workspaceId: "ws-bob",
        status: "running",
        activeTurn: { id: "turn-b1" },
      },
      ws: { id: "ws-bob", workspaceDirectory: repoDir, metadata: makeOwnerMeta("bob", "Bob") },
    });
    const bobRes = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-bob",
        agentId: "ag-bob",
        actorMemberId: "bob",
        expectedTurnId: "turn-b1",
        idempotencyKey: "k-inflight",
        confirmDirty: false,
      },
      bobStub.api,
      { botStore, usageLedger, idempotencyCache: cache },
    );
    expect(bobRes.ok).toBe(true);
    expect(bobRes.replayed).toBe(false);

    // Failure result must NOT be cached
    let shouldFail = true;
    const flakyStub = makePaseoStub({
      agent: {
        id: "ag-flaky",
        workspaceId: "ws-flaky",
        status: "running",
        activeTurn: { id: "turn-f1" },
      },
      ws: { id: "ws-flaky", workspaceDirectory: repoDir, metadata: makeOwnerMeta("alice") },
      cancelFn: async () => {
        if (shouldFail) {
          shouldFail = false;
          throw new Error("boom");
        }
      },
    });
    const failRes = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-flaky",
        agentId: "ag-flaky",
        actorMemberId: "alice",
        expectedTurnId: "turn-f1",
        idempotencyKey: "k-retry-after-fail",
        confirmDirty: false,
      },
      flakyStub.api,
      { botStore, usageLedger, idempotencyCache: cache },
    );
    expect(failRes.ok).toBe(false);
    expect(failRes.code).toBe("cancel_failed");

    const retryRes = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-flaky",
        agentId: "ag-flaky",
        actorMemberId: "alice",
        expectedTurnId: "turn-f1",
        idempotencyKey: "k-retry-after-fail",
        confirmDirty: false,
      },
      flakyStub.api,
      { botStore, usageLedger, idempotencyCache: cache },
    );
    expect(retryRes.ok).toBe(true);
    expect(retryRes.replayed).toBe(false);
    expect(flakyStub.cancelSpy).toHaveBeenCalledTimes(2);
  });

  it("handles refresh/cancel network errors, not_running, cancel_unsupported, and single-dir dirty path sanitization", async () => {
    // cancel() network error -> host_offline
    const netStub = makePaseoStub({
      agent: {
        id: "ag-net",
        workspaceId: "ws-net",
        status: "running",
        activeTurn: { id: "turn-1" },
      },
      ws: { id: "ws-net", workspaceDirectory: repoDir, metadata: makeOwnerMeta("alice") },
      cancelFn: async () => {
        throw new Error("connect ECONNRESET");
      },
    });
    const netRes = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-net",
        agentId: "ag-net",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-net",
        confirmDirty: false,
      },
      netStub.api,
      { botStore, usageLedger, getSelfHostId: () => "host-local" },
    );
    expect(netRes.ok).toBe(false);
    expect(netRes.code).toBe("host_offline");

    // ws refresh timeout -> host_offline (never falls back to stale current)
    const wsTimeoutPaseo: WorkspaceAgentCancelPaseoLike = {
      agents: { ref: () => null },
      workspaces: {
        ref: () => ({
          refresh: async () => {
            throw new Error("timeout");
          },
          current: () => ({ id: "ws-net", metadata: makeOwnerMeta("alice") }),
        }),
      },
    };
    const wsTimeoutRes = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-net",
        agentId: "ag-net",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-ws-timeout",
        confirmDirty: false,
      },
      wsTimeoutPaseo,
      { botStore, usageLedger, getSelfHostId: () => "host-local" },
    );
    expect(wsTimeoutRes.ok).toBe(false);
    expect(wsTimeoutRes.code).toBe("host_offline");

    // not_running
    const idleStub = makePaseoStub({
      agent: { id: "ag-idle", workspaceId: "ws-idle", status: "idle" },
      ws: { id: "ws-idle", workspaceDirectory: repoDir, metadata: makeOwnerMeta("alice") },
    });
    const idleRes = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-idle",
        agentId: "ag-idle",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-idle",
        confirmDirty: false,
      },
      idleStub.api,
      { botStore, usageLedger },
    );
    expect(idleRes.ok).toBe(false);
    expect(idleRes.code).toBe("not_running");

    // cancel_unsupported
    const noCancelPaseo: WorkspaceAgentCancelPaseoLike = {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: {
              id: "ag-no-cancel",
              workspaceId: "ws-nc",
              status: "running",
              activeTurn: { id: "turn-1" },
            },
          }),
          current: () => null,
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({
            id: "ws-nc",
            workspaceDirectory: repoDir,
            metadata: makeOwnerMeta("alice"),
          }),
          current: () => null,
        }),
      },
    };
    const noCancelRes = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-nc",
        agentId: "ag-no-cancel",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-no-cancel",
        confirmDirty: false,
      },
      noCancelPaseo,
      { botStore, usageLedger },
    );
    expect(noCancelRes.ok).toBe(false);
    expect(noCancelRes.code).toBe("cancel_unsupported");

    // sanitizeDirtyFileEntry strips 1+ leading dir and Windows drive prefix
    const dirtyPathsStub = makePaseoStub({
      agent: {
        id: "ag-dp",
        workspaceId: "ws-dp",
        status: "running",
        activeTurn: { id: "turn-1" },
      },
      ws: { id: "ws-dp", workspaceDirectory: repoDir, metadata: makeOwnerMeta("alice") },
    });
    const dirtyPathsRes = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-dp",
        agentId: "ag-dp",
        actorMemberId: "alice",
        expectedTurnId: "turn-1",
        idempotencyKey: "k-dirty-paths",
        confirmDirty: false,
      },
      dirtyPathsStub.api,
      {
        botStore,
        usageLedger,
        inspectGitWorkingTree: async () => ({
          gitBranch: "main",
          isDirty: true,
          dirtyFileCount: 2,
          changedFiles: ["/etc/passwd", "C:\\foo.txt"],
        }),
      },
    );
    expect(dirtyPathsRes.code).toBe("dirty_confirmation_required");
    expect(dirtyPathsRes.dirtyFiles).toEqual([".../etc/passwd", "foo.txt"]);
  });

  it("shares checkWorkspaceEditAuthorization and rejects SYSTEM_BOT_MEMBER_ID without TEAM_COLLAB_BOT_ID_META_KEY", async () => {
    const bot = makeBotDefinition({
      id: "ops-bot",
      scope: "team",
      ownerMemberId: "alice",
      teamSlug: "platform",
      primaryAgentId: "ag-ops-primary",
    });
    botStore.upsertBot(bot);

    const sysOwnerMeta = {
      [TEAM_COLLAB_OWNER_META_KEY]: {
        id: SYSTEM_BOT_MEMBER_ID,
        name: "System Bot",
        email: "bot@example.com",
        kind: "bot" as const,
        assignedAt: "2027-01-01T00:00:00.000Z",
      },
    };
    expect(
      checkWorkspaceEditAuthorization({
        wsSnap: { metadata: sysOwnerMeta },
        actorMemberId: "alice",
        botStore,
      }).allowed,
    ).toBe(false);

    expect(
      checkWorkspaceEditAuthorization({
        wsSnap: { metadata: { ...sysOwnerMeta, [TEAM_COLLAB_BOT_ID_META_KEY]: "ops-bot" } },
        actorMemberId: "alice",
        botStore,
      }).allowed,
    ).toBe(true);

    expect(
      checkWorkspaceEditAuthorization({
        wsSnap: { metadata: { ...sysOwnerMeta, [TEAM_COLLAB_BOT_ID_META_KEY]: "ops-bot" } },
        actorMemberId: "bob",
        botStore,
      }).allowed,
    ).toBe(false);

    // Ensure BotGraphService projection also denies SYSTEM_BOT_MEMBER_ID without bot-id meta
    // (does not fall back to active agent's ownerBotId).
    const stub = makePaseoStub({
      agent: {
        id: "ag-sys-worker-2",
        workspaceId: "ws-sys-bot",
        status: "running",
        activeTurn: { id: "turn-sys-2" },
      },
      ws: { id: "ws-sys-bot", workspaceDirectory: repoDir, metadata: sysOwnerMeta },
    });
    const res = await executeWorkspaceAgentCancel(
      {
        workspaceId: "ws-sys-bot",
        agentId: "ag-sys-worker-2",
        actorMemberId: "alice",
        expectedTurnId: "turn-sys-2",
        idempotencyKey: "k-sys-no-bot-id",
        confirmDirty: false,
      },
      stub.api,
      { botStore, usageLedger, getSelfHostId: () => "host-local" },
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe("permission_denied");
    expect(stub.cancelSpy).not.toHaveBeenCalled();
  });
});
