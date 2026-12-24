import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHookContext, PluginHookPayload } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";
import {
  AttributionGuard,
  isProtectedGitWriteCommand,
  type GiteaLeaseVerifier,
  type PermissionBlockedAuditInfo,
} from "../server/attribution-guard.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import { GitConfigurator } from "../server/git-configurator.js";
import { SecretStore } from "../server/secret-store.js";
import {
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_BOT_SCOPE_META_KEY,
  TEAM_COLLAB_BOT_THREAD_ID_META_KEY,
} from "../shared/bots.js";
import {
  SYSTEM_BOT_MEMBER_ID,
  TEAM_COLLAB_OWNER_META_KEY,
  teamCollabBotsCreateRpc,
  teamCollabMemberUpsertRpc,
  teamCollabUsageQueryRpc,
  teamCollabWorkspaceAssignRpc,
  type TeamCollabPolicies,
  type WorkspaceOwnerMetadata,
} from "../shared/contracts.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initRepoWithWorktree(params: {
  rootDir: string;
  repoName: string;
  remoteUrl: string;
  branchName: string;
}): { mainDir: string; worktreeDir: string } {
  const mainDir = path.join(params.rootDir, `${params.repoName}-main`);
  const worktreeDir = path.join(params.rootDir, `${params.repoName}-wt`);
  fs.mkdirSync(mainDir, { recursive: true });
  git(mainDir, ["init"]);
  git(mainDir, ["config", "user.name", "Init User"]);
  git(mainDir, ["config", "user.email", "init@example.com"]);
  git(mainDir, ["remote", "add", "origin", params.remoteUrl]);
  fs.writeFileSync(path.join(mainDir, "README.md"), "# repo\n", "utf8");
  git(mainDir, ["add", "README.md"]);
  git(mainDir, ["commit", "-m", "initial"]);
  git(mainDir, ["worktree", "add", "-b", params.branchName, worktreeDir]);
  return { mainDir, worktreeDir };
}

interface FakeWorkspace {
  id: string;
  cwd: string;
  metadata: Record<string, unknown>;
  labels: string[];
}

interface FakeAgent {
  id: string;
  workspaceId: string | null;
  cwd: string;
  metadata: Record<string, unknown>;
  labels?: Record<string, string>;
  permissionResponses: Array<{
    requestId: string;
    response: { behavior: string; message?: string };
  }>;
}

function createFakeHookContext(
  workspaces: Map<string, FakeWorkspace>,
  agents: Map<string, FakeAgent>,
): PluginHookContext {
  return {
    signal: new AbortController().signal,
    paseo: {
      workspaces: {
        list: async () => ({
          items: Array.from(workspaces.values()).map((w) => ({
            id: w.id,
            workspaceDirectory: w.cwd,
            projectRootPath: w.cwd,
            metadata: { ...w.metadata },
            labels: [...w.labels],
          })),
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (id: string) => {
          const w = workspaces.get(id);
          const toSnap = () =>
            w
              ? {
                  id: w.id,
                  workspaceDirectory: w.cwd,
                  projectRootPath: w.cwd,
                  metadata: { ...w.metadata },
                  labels: [...w.labels],
                }
              : null;
          return {
            current: toSnap,
            refresh: async () => toSnap(),
            setMetadata: async (patch: Record<string, unknown>) => {
              if (!w) return;
              for (const [k, v] of Object.entries(patch)) {
                if (v === null) delete w.metadata[k];
                else w.metadata[k] = v;
              }
            },
            setLabel: async (label: string, opts: { assigned: boolean }) => {
              if (!w) return { labels: [] };
              if (opts.assigned && !w.labels.includes(label)) w.labels.push(label);
              if (!opts.assigned) w.labels = w.labels.filter((l) => l !== label);
              return { labels: [...w.labels] };
            },
          };
        },
      },
      agents: {
        list: async () => ({
          items: Array.from(agents.values()).map((a) => ({
            id: a.id,
            workspaceId: a.workspaceId,
            cwd: a.cwd,
            status: "idle",
            metadata: { ...a.metadata },
            labels: a.labels ? { ...a.labels } : {},
          })),
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (id: string) => {
          const a = agents.get(id);
          return {
            current: () =>
              a
                ? {
                    id: a.id,
                    workspaceId: a.workspaceId,
                    cwd: a.cwd,
                    status: "idle",
                    metadata: { ...a.metadata },
                    labels: a.labels ? { ...a.labels } : {},
                  }
                : null,
            refresh: async () => ({
              agent: a
                ? {
                    id: a.id,
                    workspaceId: a.workspaceId,
                    cwd: a.cwd,
                    status: "idle",
                    metadata: { ...a.metadata },
                    labels: a.labels ? { ...a.labels } : {},
                  }
                : null,
              project: null,
            }),
            setMetadata: async (patch: Record<string, unknown>) => {
              if (!a) return;
              for (const [k, v] of Object.entries(patch)) {
                if (v === null) delete a.metadata[k];
                else a.metadata[k] = v;
              }
            },
            reload: async () => null,
            respondToPermission: async (req: {
              requestId: string;
              response: { behavior: string; message?: string };
            }) => {
              a?.permissionResponses.push(req);
            },
          };
        },
      },
    } as unknown as PluginHookContext["paseo"],
  };
}

describe("Gitea L1 identity binding, anti-tampering, managed bot guard & Option A", () => {
  let tmpDir: string;
  let dataDir: string;
  let secretStore: SecretStore;
  let gitConfigurator: GitConfigurator;
  let giteaWt: string;
  let githubWt: string;
  let policies: TeamCollabPolicies;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-gitea-l1-"));
    dataDir = path.join(tmpDir, "plugin-data");
    fs.mkdirSync(dataDir, { recursive: true });
    secretStore = new SecretStore({ dataDir, hostTeaConfigPaths: [], hostGtConfigDirs: [] });
    gitConfigurator = new GitConfigurator({ secretStore });
    policies = {
      enforceWorktreeOnCreate: true,
      blockUnclaimedGitCommitPush: true,
      allowSharedLocalCheckoutCommit: false,
      retentionDays: 90,
    };

    secretStore.upsertMember({
      id: "alice",
      name: "Alice Chen",
      email: "alice@ezcloud.cc",
      hubUserId: 42,
      enabled: true,
    });
    secretStore.upsertMember({
      id: "bob",
      name: "Bob Lin",
      email: "bob@ezcloud.cc",
      enabled: true, // intentionally no hubUserId
    });
    secretStore.upsertMember({
      id: "jerry",
      name: "Jerry Wu",
      email: "jerry@ezcloud.cc",
      hubUserId: 7,
      enabled: true,
    });

    giteaWt = initRepoWithWorktree({
      rootDir: tmpDir,
      repoName: "gitea-repo",
      remoteUrl: "https://git.ezcloud.cc/CoDevAI-cc/demo.git",
      branchName: "feat/l1",
    }).worktreeDir;

    githubWt = initRepoWithWorktree({
      rootDir: tmpDir,
      repoName: "github-repo",
      remoteUrl: "https://github.com/example/open-repo.git",
      branchName: "feat/gh",
    }).worktreeDir;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("classifies Gitea gt/tea write commands while allowing read-only subcommands", () => {
    expect(isProtectedGitWriteCommand("gt pr create --title test")).toBe(true);
    expect(isProtectedGitWriteCommand("gt pr merge 12")).toBe(true);
    expect(isProtectedGitWriteCommand("gt issue create --title bug")).toBe(true);
    expect(isProtectedGitWriteCommand("gt api -X POST repos/a/b/issues")).toBe(true);
    expect(isProtectedGitWriteCommand("tea pr create --title test")).toBe(true);
    expect(isProtectedGitWriteCommand("tea comment 12 'LGTM'")).toBe(true);
    expect(isProtectedGitWriteCommand("tea issue close 5")).toBe(true);

    expect(isProtectedGitWriteCommand("gt pr list")).toBe(false);
    expect(isProtectedGitWriteCommand("gt pr view 12")).toBe(false);
    expect(isProtectedGitWriteCommand("gt api repos/a/b/issues")).toBe(false);
    expect(isProtectedGitWriteCommand("tea pr list")).toBe(false);
    expect(isProtectedGitWriteCommand("tea issues list")).toBe(false);
    expect(isProtectedGitWriteCommand("git status && git diff")).toBe(false);
  });

  it("rejects cross-member overwrite/release while allowing owner self-transfer and explicit confirmed handoff", async () => {
    const workspaces = new Map<string, FakeWorkspace>([
      ["ws_l1", { id: "ws_l1", cwd: giteaWt, metadata: {}, labels: [] }],
    ]);
    const agents = new Map<string, FakeAgent>();
    const ctx = createFakeHookContext(workspaces, agents);
    const guard = new AttributionGuard({
      secretStore,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });

    // Claim unclaimed workspace as Alice
    await guard.assignWorkspaceOwner({ workspaceId: "ws_l1", memberId: "alice" }, ctx.paseo);
    expect(
      (workspaces.get("ws_l1")!.metadata[TEAM_COLLAB_OWNER_META_KEY] as { id: string }).id,
    ).toBe("alice");

    // Cross-member hijack by Bob or unidentified caller MUST reject
    await expect(
      guard.assignWorkspaceOwner(
        { workspaceId: "ws_l1", memberId: "bob", actorMemberId: "bob" },
        ctx.paseo,
      ),
    ).rejects.toThrow(/already owned by @alice/);

    await expect(
      guard.assignWorkspaceOwner({ workspaceId: "ws_l1", memberId: null }, ctx.paseo),
    ).rejects.toThrow(/already owned by @alice/);

    // Unconfirmed handoffFromMemberId MUST reject
    await expect(
      guard.assignWorkspaceOwner(
        {
          workspaceId: "ws_l1",
          memberId: "bob",
          handoffFromMemberId: "alice",
          confirmed: false,
        },
        ctx.paseo,
      ),
    ).rejects.toThrow(/already owned by @alice/);

    // Ownership and git worktree config stayed intact as Alice
    expect(git(giteaWt, ["config", "--worktree", "--get", "user.email"])).toBe("alice@ezcloud.cc");

    // Idempotent self re-assign succeeds
    await guard.assignWorkspaceOwner({ workspaceId: "ws_l1", memberId: "alice" }, ctx.paseo);

    // Explicit confirmed handoff succeeds
    const handed = await guard.assignWorkspaceOwner(
      {
        workspaceId: "ws_l1",
        memberId: "bob",
        handoffFromMemberId: "alice",
        confirmed: true,
      },
      ctx.paseo,
    );
    expect(handed.owner?.id).toBe("bob");
    expect(git(giteaWt, ["config", "--worktree", "--get", "user.email"])).toBe("bob@ezcloud.cc");

    // Current owner Bob can release to null
    const released = await guard.assignWorkspaceOwner(
      { workspaceId: "ws_l1", memberId: null, actorMemberId: "bob" },
      ctx.paseo,
    );
    expect(released.owner).toBeNull();
  });

  it("enforces Gitea (git.ezcloud.cc) three-way consistency, hubUserId, SYSTEM_BOT block, inline spoof guard, PR-4 lease seam, and preserves GitHub boundary", async () => {
    const workspaces = new Map<string, FakeWorkspace>([
      ["ws_gitea_alice", { id: "ws_gitea_alice", cwd: giteaWt, metadata: {}, labels: [] }],
      ["ws_gh_bob", { id: "ws_gh_bob", cwd: githubWt, metadata: {}, labels: [] }],
    ]);
    const aliceOwnerMeta: WorkspaceOwnerMetadata = {
      id: "alice",
      name: "Alice Chen",
      email: "alice@ezcloud.cc",
      kind: "member",
      assignedAt: "2026-12-24T00:00:00.000Z",
    };
    const bobOwnerMeta: WorkspaceOwnerMetadata = {
      id: "bob",
      name: "Bob Lin",
      email: "bob@ezcloud.cc",
      kind: "member",
      assignedAt: "2026-12-24T00:00:00.000Z",
    };
    const agents = new Map<string, FakeAgent>([
      [
        "ag_alice",
        {
          id: "ag_alice",
          workspaceId: "ws_gitea_alice",
          cwd: giteaWt,
          metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceOwnerMeta },
          permissionResponses: [],
        },
      ],
      [
        "ag_bob_on_gh",
        {
          id: "ag_bob_on_gh",
          workspaceId: "ws_gh_bob",
          cwd: githubWt,
          metadata: { [TEAM_COLLAB_OWNER_META_KEY]: bobOwnerMeta },
          permissionResponses: [],
        },
      ],
    ]);
    const ctx = createFakeHookContext(workspaces, agents);
    const blockedEvents: PermissionBlockedAuditInfo[] = [];

    let leaseVerifierImpl: GiteaLeaseVerifier | undefined;
    const guard = new AttributionGuard({
      secretStore,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
      onPermissionBlocked: (info) => blockedEvents.push(info),
      giteaLeaseVerifier: (leaseCtx) =>
        leaseVerifierImpl ? leaseVerifierImpl(leaseCtx) : { ok: true, leaseMemberUserId: 42 },
    });

    await guard.assignWorkspaceOwner(
      { workspaceId: "ws_gitea_alice", memberId: "alice" },
      ctx.paseo,
    );
    await guard.assignWorkspaceOwner({ workspaceId: "ws_gh_bob", memberId: "bob" }, ctx.paseo);

    const runPerm = (agentId: string, workspaceId: string | null, cwd: string, command: string) =>
      guard.handleAgentPermissionBefore(
        {
          agent: {
            id: agentId,
            workspaceId,
            parentAgentId: null,
            provider: "codex",
            cwd,
            title: "Session",
            background: false,
            metadata: (agents.get(agentId)?.metadata ??
              {}) as PluginHookPayload<"agent.permission.before">["agent"]["metadata"],
          },
          request: {
            id: `req_${Math.random().toString(36).slice(2, 8)}`,
            provider: "codex",
            name: "Bash",
            kind: "tool",
            detail: { type: "shell", command },
          },
        },
        ctx,
        { blockingDecision: true },
      );

    // 1. Valid Alice write on Gitea (matching actor, owner, hubUserId=42, worktree config, lease) -> ALLOWED
    expect(
      await runPerm("ag_alice", "ws_gitea_alice", giteaWt, 'git commit -m "ok"'),
    ).toBeUndefined();
    expect(
      await runPerm("ag_alice", "ws_gitea_alice", giteaWt, "gt pr create --title ok"),
    ).toBeUndefined();
    expect(
      await runPerm("ag_alice", "ws_gitea_alice", giteaWt, "tea comment 1 ok"),
    ).toBeUndefined();

    // 2. Inline author/committer spoof -> DENIED (gitea_git_identity_mismatch)
    const spoof1 = await runPerm(
      "ag_alice",
      "ws_gitea_alice",
      giteaWt,
      'git -c user.email=bob@ezcloud.cc commit -m "spoof"',
    );
    expect(spoof1?.type).toBe("deny");
    expect(blockedEvents.at(-1)?.denyReason).toBe("gitea_git_identity_mismatch");

    const spoof2 = await runPerm(
      "ag_alice",
      "ws_gitea_alice",
      giteaWt,
      'GIT_AUTHOR_EMAIL=bob@ezcloud.cc git commit -m "spoof"',
    );
    expect(spoof2?.type).toBe("deny");
    expect(blockedEvents.at(-1)?.denyReason).toBe("gitea_git_identity_mismatch");

    const spoof3 = await runPerm(
      "ag_alice",
      "ws_gitea_alice",
      giteaWt,
      'git commit --author="Bob Lin <bob@ezcloud.cc>" -m "spoof"',
    );
    expect(spoof3?.type).toBe("deny");
    expect(blockedEvents.at(-1)?.denyReason).toBe("gitea_git_identity_mismatch");

    // 3. Cross-member actor mismatch (Bob runs `git -C <aliceGiteaWt> commit`) -> DENIED
    const crossActor = await runPerm(
      "ag_bob_on_gh",
      "ws_gh_bob",
      githubWt,
      `git -C ${JSON.stringify(giteaWt)} commit -m "cross"`,
    );
    expect(crossActor?.type).toBe("deny");
    expect(blockedEvents.at(-1)?.denyReason).toBe("gitea_actor_owner_mismatch");

    // 4. PR-4 lease verifier seam checks: user mismatch, invalid lease, and exception fail-closed
    leaseVerifierImpl = () => ({ ok: true, leaseId: "l_bad", leaseMemberUserId: 999 });
    const leaseMismatch = await runPerm(
      "ag_alice",
      "ws_gitea_alice",
      giteaWt,
      "git push origin HEAD",
    );
    expect(leaseMismatch?.type).toBe("deny");
    expect(blockedEvents.at(-1)?.denyReason).toBe("gitea_lease_user_mismatch");

    leaseVerifierImpl = () => ({ ok: false, code: "LEASE_EXPIRED", message: "Lease expired" });
    const leaseExpired = await runPerm(
      "ag_alice",
      "ws_gitea_alice",
      giteaWt,
      "git push origin HEAD",
    );
    expect(leaseExpired?.type).toBe("deny");
    expect(blockedEvents.at(-1)?.denyReason).toBe("gitea_lease_invalid");

    leaseVerifierImpl = () => {
      throw new Error("hub unreachable");
    };
    const leaseThrows = await runPerm(
      "ag_alice",
      "ws_gitea_alice",
      giteaWt,
      "git push origin HEAD",
    );
    expect(leaseThrows?.type).toBe("deny");
    expect(blockedEvents.at(-1)?.denyReason).toBe("gitea_lease_invalid");
    leaseVerifierImpl = undefined;

    // 5. Tampered worktree git config -> DENIED (gitea_git_identity_mismatch)
    git(giteaWt, ["config", "--worktree", "user.email", "wrong@ezcloud.cc"]);
    const wtTampered = await runPerm(
      "ag_alice",
      "ws_gitea_alice",
      giteaWt,
      'git commit -m "tampered"',
    );
    expect(wtTampered?.type).toBe("deny");
    expect(blockedEvents.at(-1)?.denyReason).toBe("gitea_git_identity_mismatch");

    // 6. Member without hubUserId (Bob) on Gitea -> DENIED fail-closed (gitea_hub_user_unbound)
    await guard.assignWorkspaceOwner(
      { workspaceId: "ws_gitea_alice", memberId: "bob", actorMemberId: "alice" },
      ctx.paseo,
    );
    agents.get("ag_alice")!.metadata = { [TEAM_COLLAB_OWNER_META_KEY]: bobOwnerMeta };
    const noHubUser = await runPerm("ag_alice", "ws_gitea_alice", giteaWt, 'git commit -m "nohub"');
    expect(noHubUser?.type).toBe("deny");
    expect(blockedEvents.at(-1)?.denyReason).toBe("gitea_hub_user_unbound");

    // 7. SYSTEM_BOT forbidden on Gitea (git.ezcloud.cc)
    await guard.assignWorkspaceOwner(
      { workspaceId: "ws_gitea_alice", memberId: SYSTEM_BOT_MEMBER_ID, actorMemberId: "bob" },
      ctx.paseo,
    );
    agents.get("ag_alice")!.metadata = {};
    const sysBotDeny = await runPerm("ag_alice", "ws_gitea_alice", giteaWt, "git push origin HEAD");
    expect(sysBotDeny?.type).toBe("deny");
    expect(blockedEvents.at(-1)?.denyReason).toBe("gitea_system_bot_forbidden");

    // 8. GitHub-only repo owned by Bob (WITHOUT hubUserId) remains ALLOWED
    expect(
      await runPerm("ag_bob_on_gh", "ws_gh_bob", githubWt, 'git commit -m "gh ok"'),
    ).toBeUndefined();
    expect(
      await runPerm("ag_bob_on_gh", "ws_gh_bob", githubWt, "git push origin HEAD"),
    ).toBeUndefined();
    expect(
      await runPerm("ag_bob_on_gh", "ws_gh_bob", githubWt, "gh pr create --fill"),
    ).toBeUndefined();
  });

  it("blocks managed bot Gitea writes through index.server.ts agent.permission.before (no early-return bypass) and enforces Option A", async () => {
    const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const hookHandlers = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
    const permissionResponses: Array<{
      agentId: string;
      requestId: string;
      response: { behavior: string; message?: string };
    }> = [];

    const wsMeta = new Map<string, Record<string, unknown>>([["ws_ez", {}]]);
    const wsLabels = new Map<string, string[]>([["ws_ez", []]]);
    const fakeServer = {
      pluginId: "team-collab",
      registerAccessAuthenticator: vi.fn(),
      registerSettings: vi.fn((def: { schema: { parse: (v: unknown) => unknown } }) => ({
        read: async () => ({ values: def.schema.parse({}) }),
        write: async () => {},
        subscribe: () => () => {},
      })),
      handle: (
        contract: { name: string },
        fn: (input: unknown, ctx: unknown) => Promise<unknown>,
      ) => {
        rpcHandlers.set(contract.name, fn);
      },
      addHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
        hookHandlers.set(name, fn);
        return () => {};
      },
      publish: vi.fn(),
      subscribe: vi.fn(() => () => {}),
      notifications: { notify: vi.fn() },
    } as unknown as Parameters<typeof contribute>[0];

    const fakePaseo = {
      capabilities: {
        hooks: {
          "agent.permission.before": { blockingDecision: true },
        },
      },
      host: {
        get: async () => ({ id: "host_l1", label: "host-l1" }),
      },
      workspaces: {
        list: async () => ({
          items: [
            {
              id: "ws_ez",
              workspaceDirectory: giteaWt,
              projectRootPath: giteaWt,
              metadata: { ...wsMeta.get("ws_ez") },
              labels: [...(wsLabels.get("ws_ez") ?? [])],
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (id: string) => ({
          current: () =>
            id === "ws_ez"
              ? {
                  id: "ws_ez",
                  workspaceDirectory: giteaWt,
                  projectRootPath: giteaWt,
                  metadata: { ...wsMeta.get("ws_ez") },
                  labels: [...(wsLabels.get("ws_ez") ?? [])],
                }
              : null,
          refresh: async () =>
            id === "ws_ez"
              ? {
                  id: "ws_ez",
                  workspaceDirectory: giteaWt,
                  projectRootPath: giteaWt,
                  metadata: { ...wsMeta.get("ws_ez") },
                  labels: [...(wsLabels.get("ws_ez") ?? [])],
                }
              : null,
          setMetadata: async (patch: Record<string, unknown>) => {
            const cur = wsMeta.get(id) ?? {};
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete cur[k];
              else cur[k] = v;
            }
            wsMeta.set(id, cur);
          },
          setLabel: async (label: string, opts: { assigned: boolean }) => {
            const cur = wsLabels.get(id) ?? [];
            let next: string[];
            if (opts.assigned) {
              next = cur.includes(label) ? cur : [...cur, label];
            } else {
              next = cur.filter((l) => l !== label);
            }
            wsLabels.set(id, next);
            return { labels: next };
          },
        }),
      },
      agents: {
        list: async () => ({ items: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: (agentId: string) => ({
          current: () => null,
          refresh: async () => ({ agent: null, project: null }),
          setMetadata: async () => {},
          reload: async () => null,
          respondToPermission: async (req: {
            requestId: string;
            response: { behavior: string; message?: string };
          }) => {
            permissionResponses.push({ agentId, ...req });
          },
        }),
      },
    };

    const serverDataDir = path.join(tmpDir, "server-plugin-data");
    const cleanup = contribute(fakeServer, { dataDir: serverDataDir });
    const signal = new AbortController().signal;

    const callRpc = async <TOut>(
      contract: {
        name: string;
        input: { parse: (v: unknown) => unknown };
        output: { parse: (v: unknown) => TOut };
      },
      rawInput: unknown,
    ): Promise<TOut> => {
      const handler = rpcHandlers.get(contract.name)!;
      const out = await handler(contract.input.parse(rawInput), { paseo: fakePaseo });
      return contract.output.parse(out);
    };

    try {
      await callRpc(teamCollabMemberUpsertRpc, {
        member: {
          id: "alice",
          name: "Alice Chen",
          email: "alice@ezcloud.cc",
          hubUserId: 42,
          enabled: true,
        },
        actorMemberId: "alice",
      });
      await callRpc(teamCollabMemberUpsertRpc, {
        member: {
          id: "jerry",
          name: "Jerry Wu",
          email: "jerry@ezcloud.cc",
          hubUserId: 7,
          enabled: true,
        },
        actorMemberId: "jerry",
      });

      // Bind ws_ez to Alice
      await callRpc(teamCollabWorkspaceAssignRpc, {
        workspaceId: "ws_ez",
        memberId: "alice",
        actorMemberId: "alice",
      });

      // Cross-member RPC assign without confirmation MUST fail
      await expect(
        callRpc(teamCollabWorkspaceAssignRpc, {
          workspaceId: "ws_ez",
          memberId: "jerry",
          actorMemberId: "jerry",
        }),
      ).rejects.toThrow(/already owned by @alice/);

      // Create a team bot owned by Jerry
      await callRpc(teamCollabBotsCreateRpc, {
        id: "cto-team-bot",
        name: "CTO Bot",
        scope: "team",
        actorMemberId: "jerry",
        teamSlug: "core",
      });

      // Seed threads directly in the server's bot SQLite store to test Option A states
      const botStore = new BotStore({ dataDir: serverDataDir });
      const memoryStore = new BotMemoryStore(botStore);
      const botDir = botStore.ensureBotDir("cto-team-bot");

      memoryStore.upsertThread({
        threadId: "thr_team_unattributed",
        botId: "cto-team-bot",
        agentId: "ag_bot_no_trigger",
        title: "No trigger thread",
        isPrimary: false,
        kind: "human",
        createdByMemberId: null,
        createdAt: "2026-12-24T00:00:00.000Z",
        lastActivityAt: "2026-12-24T00:00:00.000Z",
      });
      memoryStore.upsertThread({
        threadId: "thr_sched_nightly",
        botId: "cto-team-bot",
        agentId: "ag_bot_sched",
        title: "Scheduled · Nightly",
        isPrimary: false,
        kind: "schedule",
        createdByMemberId: "alice", // even if stamped, schedule runs MUST NOT commit to Gitea
        createdAt: "2026-12-24T00:00:00.000Z",
        lastActivityAt: "2026-12-24T00:00:00.000Z",
      });
      memoryStore.upsertThread({
        threadId: "thr_team_alice",
        botId: "cto-team-bot",
        agentId: "ag_bot_alice",
        title: "Alice interactive thread",
        isPrimary: false,
        kind: "human",
        createdByMemberId: "alice",
        createdAt: "2026-12-24T00:00:00.000Z",
        lastActivityAt: "2026-12-24T00:00:00.000Z",
      });

      const permHook = hookHandlers.get("agent.permission.before")!;

      // A) Team bot with NO triggering member (background: true + managed bot dir + bot metadata) -> MUST be blocked (not bypassed!)
      const blockedNoTrigger = (await permHook(
        {
          agent: {
            id: "ag_bot_no_trigger",
            workspaceId: null,
            cwd: botDir,
            background: true,
            metadata: {
              [TEAM_COLLAB_BOT_ID_META_KEY]: "cto-team-bot",
              [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "team",
              [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_team_unattributed",
            },
          },
          request: {
            id: "perm_bot_1",
            name: "Bash",
            kind: "tool",
            detail: { type: "shell", command: `git -C ${JSON.stringify(giteaWt)} commit -m "bot"` },
          },
        },
        { paseo: fakePaseo, signal },
      )) as { type?: string; message?: string } | undefined;

      expect(blockedNoTrigger).toMatchObject({ type: "deny" });
      expect(blockedNoTrigger?.message).toContain("triggeredByMemberId");

      // B) Unattended schedule run on team bot -> MUST be blocked even when thread createdByMemberId="alice"
      const blockedSched = (await permHook(
        {
          agent: {
            id: "ag_bot_sched",
            workspaceId: null,
            cwd: botDir,
            background: true,
            metadata: {
              [TEAM_COLLAB_BOT_ID_META_KEY]: "cto-team-bot",
              [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "team",
              [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_sched_nightly",
            },
          },
          request: {
            id: "perm_bot_2",
            name: "Bash",
            kind: "tool",
            detail: {
              type: "shell",
              command: `cd ${JSON.stringify(giteaWt)} && git push origin HEAD`,
            },
          },
        },
        { paseo: fakePaseo, signal },
      )) as { type?: string; message?: string } | undefined;

      expect(blockedSched).toMatchObject({ type: "deny" });
      expect(blockedSched?.message).toContain("triggeredByMemberId");

      // C) Team bot interactively triggered by Alice targeting Alice's Gitea worktree -> ALLOWED
      const allowedAliceBot = await permHook(
        {
          agent: {
            id: "ag_bot_alice",
            workspaceId: null,
            cwd: botDir,
            background: true,
            metadata: {
              [TEAM_COLLAB_BOT_ID_META_KEY]: "cto-team-bot",
              [TEAM_COLLAB_BOT_SCOPE_META_KEY]: "team",
              [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_team_alice",
            },
          },
          request: {
            id: "perm_bot_3",
            name: "Bash",
            kind: "tool",
            detail: { type: "shell", command: `git -C ${JSON.stringify(giteaWt)} commit -m "ok"` },
          },
        },
        { paseo: fakePaseo, signal },
      );
      expect(allowedAliceBot).toBeUndefined();

      // Verify explicit confirmed handoff via RPC records handoff & medium-risk audit event
      const handedRpc = await callRpc(teamCollabWorkspaceAssignRpc, {
        workspaceId: "ws_ez",
        memberId: "jerry",
        actorMemberId: "jerry",
        handoffFromMemberId: "alice",
        confirmed: true,
      });
      expect(handedRpc.owner?.id).toBe("jerry");

      // Confirm usage ledger recorded guard blocks + confirmed handoff without crashing
      const usageRes = await callRpc(teamCollabUsageQueryRpc, { limitTurns: 5 });
      expect(usageRes.totals).toBeDefined();

      // Clean up standalone BotMemoryStore connection opened by test
      memoryStore.close();
      expect(permissionResponses).toHaveLength(0);
    } finally {
      if (typeof cleanup === "function") {
        await cleanup();
      }
    }
  });

  it("resolves Option A permission actor info directly from BotRuntime for personal scheduled runs vs interactive sessions", () => {
    const botStore = new BotStore({ dataDir });
    const memoryStore = new BotMemoryStore(botStore);
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "host-test",
      getRosterMembers: () => secretStore.getEffectiveRoster([]),
    });

    const personalBot = botStore.upsertBot(
      makeBotDefinition({
        id: "personal-alice",
        name: "Alice Personal",
        scope: "personal",
        ownerMemberId: "alice",
      }),
    );
    memoryStore.upsertThread({
      threadId: "thr_personal_sched",
      botId: personalBot.id,
      agentId: "ag_p_sched",
      title: "Scheduled · Digest",
      isPrimary: false,
      kind: "schedule",
      createdByMemberId: "alice",
      createdAt: "2026-12-24T00:00:00.000Z",
      lastActivityAt: "2026-12-24T00:00:00.000Z",
    });
    memoryStore.upsertThread({
      threadId: "thr_personal_chat",
      botId: personalBot.id,
      agentId: "ag_p_chat",
      title: "Chat",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "alice",
      createdAt: "2026-12-24T00:00:00.000Z",
      lastActivityAt: "2026-12-24T00:00:00.000Z",
    });

    const schedActor = runtime.resolvePermissionActorInfo({
      agentId: "ag_p_sched",
      metadata: {
        [TEAM_COLLAB_BOT_ID_META_KEY]: personalBot.id,
        [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_personal_sched",
      },
    });
    expect(schedActor).toMatchObject({
      botId: "personal-alice",
      botScope: "personal",
      triggeredByMemberId: null,
      isScheduledRun: true,
    });

    const chatActor = runtime.resolvePermissionActorInfo({
      agentId: "ag_p_chat",
      metadata: {
        [TEAM_COLLAB_BOT_ID_META_KEY]: personalBot.id,
        [TEAM_COLLAB_BOT_THREAD_ID_META_KEY]: "thr_personal_chat",
      },
    });
    expect(chatActor).toMatchObject({
      botId: "personal-alice",
      botScope: "personal",
      triggeredByMemberId: "alice",
      isScheduledRun: false,
    });

    memoryStore.close();
  });
});
