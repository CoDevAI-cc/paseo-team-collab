import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  PluginHookAgent,
  PluginHookContext,
  PluginHookRequests,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  SYSTEM_BOT_MEMBER_ID,
  TEAM_COLLAB_MIGRATED_TO_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  TEAM_COLLAB_PENDING_TEAM_META_KEY,
  type TeamCollabPolicies,
  type WorkspaceOwnerMetadata,
} from "../shared/contracts.js";
import { AttributionGuard, isProtectedGitWriteCommand } from "../server/attribution-guard.js";
import { GitConfigurator } from "../server/git-configurator.js";
import { SecretStore } from "../server/secret-store.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

interface FakeWorkspaceState {
  id: string;
  cwd: string;
  metadata: Record<string, unknown>;
  labels?: string[];
}

interface FakeAgentState {
  id: string;
  workspaceId: string | null;
  cwd: string;
  title?: string | null;
  status?: "idle" | "running" | "closed";
  activeTurn?: { id: string } | null;
  background?: boolean;
  labels?: Record<string, string>;
  metadata: Record<string, unknown>;
  reloadCount?: number;
  stopCount?: number;
  onStop?: () => Promise<void> | void;
  permissionResponses: Array<{
    requestId: string;
    response: { behavior: "allow" | "deny"; message?: string };
  }>;
}

function createFakeHookContext(
  workspaces: Map<string, FakeWorkspaceState>,
  agents: Map<string, FakeAgentState>,
): PluginHookContext {
  const signal = new AbortController().signal;
  const paseo = {
    workspaces: {
      list: async () => ({
        requestId: "req_ws_list",
        entries: Array.from(workspaces.values()).map((ws) => ({
          id: ws.id,
          projectId: "proj_1",
          projectDisplayName: "Demo",
          projectRootPath: ws.cwd,
          workspaceDirectory: ws.cwd,
          projectKind: "git" as const,
          workspaceKind: "worktree" as const,
          name: ws.id,
          archivingAt: null,
          status: "active" as const,
          statusEnteredAt: null,
          activityAt: null,
          scripts: [],
          labels: ws.labels ?? [],
          metadata: ws.metadata,
          gitRuntime: null,
          githubRuntime: null,
        })),
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
      ref: (idOrObj: string | { id: string }) => {
        const id = typeof idOrObj === "string" ? idOrObj : idOrObj.id;
        const getWs = () => {
          const ws = workspaces.get(id);
          if (!ws) return null;
          return {
            id: ws.id,
            projectId: "proj_1",
            projectDisplayName: "Demo",
            projectRootPath: ws.cwd,
            workspaceDirectory: ws.cwd,
            projectKind: "git" as const,
            workspaceKind: "worktree" as const,
            name: ws.id,
            archivingAt: null,
            status: "active" as const,
            statusEnteredAt: null,
            activityAt: null,
            scripts: [],
            labels: ws.labels ?? [],
            metadata: ws.metadata,
            gitRuntime: null,
            githubRuntime: null,
          };
        };
        return {
          id,
          current: () => getWs(),
          refresh: async () => getWs(),
          setLabel: async (name: string, options: { assigned: boolean }) => {
            const ws = workspaces.get(id);
            if (!ws) throw new Error(`Workspace ${id} not found`);
            const set = new Set(ws.labels ?? []);
            if (options.assigned) set.add(name);
            else set.delete(name);
            ws.labels = Array.from(set);
          },
          setMetadata: async (patch: Record<string, unknown>) => {
            const ws = workspaces.get(id);
            if (!ws) throw new Error(`Workspace ${id} not found`);
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete ws.metadata[k];
              else ws.metadata[k] = v;
            }
          },
        };
      },
    },
    agents: {
      list: async () => ({
        requestId: "req_ag_list",
        entries: Array.from(agents.values()).map((ag) => ({
          agent: {
            id: ag.id,
            workspaceId: ag.workspaceId ?? undefined,
            cwd: ag.cwd,
            title: ag.title ?? null,
            status: ag.status ?? "idle",
            activeTurn: ag.activeTurn ?? null,
            background: ag.background ?? false,
            labels: ag.labels ?? {},
            metadata: ag.metadata,
          },
        })),
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
      ref: (idOrObj: string | { id: string }) => {
        const id = typeof idOrObj === "string" ? idOrObj : idOrObj.id;
        const getAg = () => {
          const ag = agents.get(id);
          if (!ag) return null;
          return {
            id: ag.id,
            workspaceId: ag.workspaceId ?? undefined,
            cwd: ag.cwd,
            title: ag.title ?? null,
            status: ag.status ?? "idle",
            activeTurn: ag.activeTurn ?? null,
            background: ag.background ?? false,
            labels: ag.labels ?? {},
            metadata: ag.metadata,
          };
        };
        return {
          id,
          current: () => getAg(),
          refresh: async () => {
            const snap = getAg();
            return snap ? { agent: snap, project: null } : null;
          },
          stop: async () => {
            const ag = agents.get(id);
            if (!ag) return;
            ag.stopCount = (ag.stopCount ?? 0) + 1;
            if (ag.onStop) {
              await ag.onStop();
            } else {
              ag.status = "idle";
              ag.activeTurn = null;
            }
          },
          reload: async () => {
            const ag = agents.get(id);
            if (ag) {
              ag.reloadCount = (ag.reloadCount ?? 0) + 1;
            }
            const snap = getAg();
            return snap ? { agent: snap, project: null } : null;
          },
          setMetadata: async (patch: Record<string, unknown>) => {
            const ag = agents.get(id);
            if (!ag) return;
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete ag.metadata[k];
              else ag.metadata[k] = v;
            }
          },
          respondToPermission: async (opts: {
            requestId: string;
            response: { behavior: "allow" | "deny"; message?: string };
          }) => {
            const ag = agents.get(id);
            if (ag) {
              ag.permissionResponses.push(opts);
            }
          },
        };
      },
    },
  };
  return {
    signal,
    paseo: paseo as unknown as PluginHookContext["paseo"],
  };
}

describe("AttributionGuard & command classifier", () => {
  let tempRoot: string;
  let dataDir: string;
  let mainRepoDir: string;
  let worktreeDir: string;
  let store: SecretStore;
  let gitConfigurator: GitConfigurator;
  let policies: TeamCollabPolicies;
  let workspaces: Map<string, FakeWorkspaceState>;
  let agents: Map<string, FakeAgentState>;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-guard-"));
    dataDir = path.join(tempRoot, "plugin-data");
    mainRepoDir = path.join(tempRoot, "main-repo");
    worktreeDir = path.join(tempRoot, "wt-alice");
    store = new SecretStore({ dataDir });
    gitConfigurator = new GitConfigurator({ secretStore: store });
    policies = {
      enforceWorktreeOnCreate: true,
      blockUnclaimedGitCommitPush: true,
      allowSharedLocalCheckoutCommit: false,
      retentionDays: DEFAULT_TEAM_COLLAB_SETTINGS.retentionDays,
    };
    workspaces = new Map();
    agents = new Map();

    fs.mkdirSync(mainRepoDir, { recursive: true });
    git(mainRepoDir, ["init", "-b", "main"]);
    git(mainRepoDir, ["config", "user.name", "Host Default"]);
    git(mainRepoDir, ["config", "user.email", "host@local"]);
    fs.writeFileSync(path.join(mainRepoDir, "index.ts"), "export const x = 1;\n");
    git(mainRepoDir, ["add", "index.ts"]);
    git(mainRepoDir, ["commit", "-m", "init"]);
    git(mainRepoDir, ["worktree", "add", "-b", "feat/alice", worktreeDir]);

    store.upsertMember(
      {
        id: "alice",
        name: "Alice Chen",
        email: "alice@corp.local",
        giteaUsername: "alice-gitea",
        githubUsername: "alice-gh",
        enabled: true,
      },
      {
        giteaToken: "gta_alice_secret_1234",
        giteaUrl: "https://gitea.corp.local",
        githubToken: "ghp_alice_secret_5678",
      },
    );
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("precisely detects git commit/push and PR creation while allowing read-only git commands", () => {
    expect(isProtectedGitWriteCommand("git commit -m 'feat: init'")).toBe(true);
    expect(isProtectedGitWriteCommand("git -C /tmp/repo -c user.name=a push origin main")).toBe(
      true,
    );
    expect(isProtectedGitWriteCommand("npm test && git push --force-with-lease")).toBe(true);
    expect(isProtectedGitWriteCommand("gh pr create --fill")).toBe(true);
    expect(isProtectedGitWriteCommand("gt pr create --fill")).toBe(true);
    expect(isProtectedGitWriteCommand("gt pr new --title 'Fix bug'")).toBe(true);
    expect(isProtectedGitWriteCommand("gt -R org/repo pr new")).toBe(true);
    expect(isProtectedGitWriteCommand("gt --repo org/repo pr create")).toBe(true);
    expect(
      isProtectedGitWriteCommand("gt --host https://git.example.com --user alice pr create --fill"),
    ).toBe(true);
    expect(isProtectedGitWriteCommand("gt -q '.number' pr create")).toBe(true);
    expect(isProtectedGitWriteCommand("gt -y --no-input --debug --interactive pr create")).toBe(
      true,
    );
    expect(isProtectedGitWriteCommand("gt -- pr new")).toBe(true);
    expect(isProtectedGitWriteCommand("tea pulls create --title 'Fix bug'")).toBe(true);
    expect(isProtectedGitWriteCommand("bash -lc \"git add . && git commit -m 'msg'\"")).toBe(true);

    expect(isProtectedGitWriteCommand("git status --short")).toBe(false);
    expect(isProtectedGitWriteCommand("git diff HEAD~1")).toBe(false);
    expect(isProtectedGitWriteCommand("git log -n 5 --oneline")).toBe(false);
    expect(isProtectedGitWriteCommand('git log --grep="git commit"')).toBe(false);
    expect(isProtectedGitWriteCommand('echo "do not run git push"')).toBe(false);
    expect(isProtectedGitWriteCommand("tea pr list")).toBe(false);
    expect(isProtectedGitWriteCommand("gt pr list")).toBe(false);
    expect(isProtectedGitWriteCommand("gt pr view 12")).toBe(false);
    expect(isProtectedGitWriteCommand("gt pr checks 12")).toBe(false);
    expect(isProtectedGitWriteCommand("gt issue list")).toBe(false);
    expect(isProtectedGitWriteCommand("gt api repos/org/repo")).toBe(false);
    expect(isProtectedGitWriteCommand("gt -R org/repo pr list")).toBe(false);
    expect(isProtectedGitWriteCommand("gh pr view 12")).toBe(false);

    // Prefix wrappers with value arguments & eval/shell recursion ([MEDIUM-05])
    expect(
      isProtectedGitWriteCommand("env -u GIT_AUTHOR_NAME -C /tmp/repo git commit -m 'x'"),
    ).toBe(true);
    expect(isProtectedGitWriteCommand('env -S "FOO=1 git push origin main"')).toBe(true);
    expect(isProtectedGitWriteCommand("sudo -u dev -g wheel -D /tmp/repo git push")).toBe(true);
    expect(isProtectedGitWriteCommand("timeout -k 5s -s TERM 30s git push origin HEAD")).toBe(true);
    expect(isProtectedGitWriteCommand("timeout 60 gh pr create --fill")).toBe(true);
    expect(
      isProtectedGitWriteCommand("nice -n 10 stdbuf -o L nohup command git commit -m 'bg'"),
    ).toBe(true);
    expect(isProtectedGitWriteCommand('eval "git add . && git push"')).toBe(true);
    expect(isProtectedGitWriteCommand('zsh -c "tea pr create --title test"')).toBe(true);
    expect(isProtectedGitWriteCommand('zsh -c "gt pr create --title test"')).toBe(true);

    expect(isProtectedGitWriteCommand("command -v git")).toBe(false);
    expect(isProtectedGitWriteCommand("timeout 10s git status")).toBe(false);
    expect(isProtectedGitWriteCommand("env -u FOO git diff")).toBe(false);
  });

  it("blocks gt combined short flags (pflag) with value-taking flag at tail or inline", () => {
    expect(isProtectedGitWriteCommand("gt -yR org/repo pr create")).toBe(true);
    expect(isProtectedGitWriteCommand("gt -yR org/repo pr new")).toBe(true);
    expect(isProtectedGitWriteCommand("gt -yq '.number' pr create")).toBe(true);
    expect(isProtectedGitWriteCommand("gt -yRorg/repo pr create")).toBe(true);
    expect(isProtectedGitWriteCommand("gt -Rfooq pr create")).toBe(true);
    expect(isProtectedGitWriteCommand("gt -yRfooq pr create")).toBe(true);
    expect(isProtectedGitWriteCommand("gt -yR org/repo pr list")).toBe(false);
    expect(isProtectedGitWriteCommand("gt -yq '.number' pr list")).toBe(false);
  });

  it("converts main git checkout directory workspace creation into worktree, while skipping empty or non-git directories", async () => {
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const ctx = createFakeHookContext(workspaces, agents);

    // 1. Main checkout with commit -> converted to worktree branch-off
    const converted = await guard.handleWorkspaceCreateBefore(
      {
        request: {
          source: { kind: "directory", path: mainRepoDir, projectId: "proj_1" },
        },
      },
      ctx,
    );
    expect(converted?.source).toEqual({
      kind: "worktree",
      cwd: mainRepoDir,
      projectId: "proj_1",
      action: "branch-off",
    });

    // 2. Non-git directory -> untouched
    const plainDir = path.join(tempRoot, "plain-folder");
    fs.mkdirSync(plainDir);
    const nonGitRes = await guard.handleWorkspaceCreateBefore(
      {
        request: {
          source: { kind: "directory", path: plainDir },
        },
      },
      ctx,
    );
    expect(nonGitRes?.source ?? { kind: "directory", path: plainDir }).toEqual({
      kind: "directory",
      path: plainDir,
    });

    // 3. Empty git repository with no HEAD commit -> untouched
    const emptyGitDir = path.join(tempRoot, "empty-git");
    fs.mkdirSync(emptyGitDir);
    git(emptyGitDir, ["init", "-b", "main"]);
    const emptyGitRes = await guard.handleWorkspaceCreateBefore(
      {
        request: {
          source: { kind: "directory", path: emptyGitDir },
        },
      },
      ctx,
    );
    expect(emptyGitRes?.source ?? { kind: "directory", path: emptyGitDir }).toEqual({
      kind: "directory",
      path: emptyGitDir,
    });

    // 4. Existing linked worktree -> untouched
    const existingWtRes = await guard.handleWorkspaceCreateBefore(
      {
        request: {
          source: { kind: "directory", path: worktreeDir },
        },
      },
      ctx,
    );
    expect(existingWtRes?.source ?? { kind: "directory", path: worktreeDir }).toEqual({
      kind: "directory",
      path: worktreeDir,
    });
  });

  it("matches gitea-workflow assignee to member or falls back to system-bot, and inherits workspace owner on child agents", async () => {
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const ctx = createFakeHookContext(workspaces, agents);

    // Automation workspace with gitea assignee matching alice-gitea
    const matchedWsReq = await guard.handleWorkspaceCreateBefore(
      {
        request: {
          title: "Workflow Issue #42 (@alice-gitea)",
          metadata: {
            "gitea.workflow": true,
            "gitea.assignee": "alice-gitea",
          },
          source: { kind: "worktree", cwd: mainRepoDir, action: "branch-off" },
        },
      },
      ctx,
    );
    expect(matchedWsReq?.metadata?.[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({
      id: "alice",
      email: "alice@corp.local",
      kind: "member",
    });

    // Automation workspace with unknown assignee -> system-bot
    const botWsReq = await guard.handleWorkspaceCreateBefore(
      {
        request: {
          title: "Workflow Issue #99",
          metadata: {
            "gitea.workflow": true,
            "gitea.assignee": "nobody",
          },
          source: { kind: "worktree", cwd: mainRepoDir, action: "branch-off" },
        },
      },
      ctx,
    );
    expect(botWsReq?.metadata?.[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({
      id: SYSTEM_BOT_MEMBER_ID,
      kind: "bot",
    });

    // Register workspace owned by Alice and spawn a child agent in worktreeDir
    const aliceOwner: WorkspaceOwnerMetadata = {
      id: "alice",
      name: "Alice Chen",
      email: "alice@corp.local",
      kind: "member",
      assignedAt: "2026-11-24T00:00:00.000Z",
    };
    workspaces.set("wks_alice", {
      id: "wks_alice",
      cwd: worktreeDir,
      metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceOwner },
    });

    const agentCreateReq: PluginHookRequests["agent.create.before"] = {
      config: { provider: "claude", cwd: worktreeDir },
      workspaceId: null,
      metadata: {},
    };
    const inheritedAgentReq = await guard.handleAgentCreateBefore({ request: agentCreateReq }, ctx);
    expect(inheritedAgentReq?.metadata?.[TEAM_COLLAB_OWNER_META_KEY]).toEqual(aliceOwner);

    // Unattended workflow agent in unclaimed directory -> system-bot (modified Paseo optional labels)
    const unattendedAgentReq = await guard.handleAgentCreateBefore(
      {
        request: {
          config: { provider: "codex", cwd: path.join(tempRoot, "other-wt") },
          workspaceId: null,
          labels: {
            "paseo.workflow": "gitea-workflow",
            "paseo.workflow.unattended": "1",
          },
          metadata: {},
        } as PluginHookRequests["agent.create.before"],
      },
      ctx,
    );
    expect(unattendedAgentReq?.metadata?.[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({
      id: SYSTEM_BOT_MEMBER_ID,
      kind: "bot",
    });
  });

  it("injects member env + tea PATH on claimed worktree, exempts system-bot, and blocks unclaimed git commit/push while allowing git status/diff", async () => {
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const ctx = createFakeHookContext(workspaces, agents);

    // 1. Claimed workspace via assignWorkspaceOwner
    workspaces.set("wks_claimed", {
      id: "wks_claimed",
      cwd: worktreeDir,
      metadata: {},
    });
    agents.set("ag_claimed", {
      id: "ag_claimed",
      workspaceId: "wks_claimed",
      cwd: worktreeDir,
      metadata: {},
      permissionResponses: [],
    });

    const assignRes = await guard.assignWorkspaceOwner(
      { workspaceId: "wks_claimed", memberId: "alice" },
      ctx.paseo,
    );
    expect(assignRes.gitConfigured).toBe(true);
    expect(assignRes.isWorktree).toBe(true);
    expect(agents.get("ag_claimed")?.metadata[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({
      id: "alice",
      kind: "member",
    });

    const baseOpenReq: PluginSessionOpenRequest = {
      agentId: "ag_claimed",
      workspaceId: "wks_claimed",
      provider: "claude",
      cwd: worktreeDir,
      reason: "create",
      purpose: "interactive",
      title: "Feature work",
      background: false,
      labels: {},
      metadata: agents.get("ag_claimed")!.metadata as Record<string, string>,
      tools: [],
      env: { PATH: "/usr/bin:/bin" },
      mcpServers: {},
    };
    const openedClaimed = await guard.handleAgentOpenBefore({ request: baseOpenReq }, ctx);
    expect(openedClaimed?.env).toMatchObject({
      GIT_AUTHOR_NAME: "Alice Chen",
      GIT_AUTHOR_EMAIL: "alice@corp.local",
      GIT_COMMITTER_NAME: "Alice Chen",
      GIT_COMMITTER_EMAIL: "alice@corp.local",
      GH_TOKEN: "ghp_alice_secret_5678",
      TEAM_COLLAB_OWNER_ID: "alice",
    });
    // Zero-disk L2: Gitea tokens/config dirs are NEVER injected into agent env
    expect(openedClaimed?.env.GITEA_TOKEN).toBeUndefined();
    expect(openedClaimed?.env.GITEA_INSTANCE_URL).toBeUndefined();
    expect(openedClaimed?.env.GITEA_CLI_CONFIG_DIR).toBeUndefined();
    expect(openedClaimed?.appendSystemPrompt ?? []).toHaveLength(0);

    // 2. Unclaimed workspace -> appends prohibition prompt & denies git commit/push, allows git status/diff
    const unclaimedWt = path.join(tempRoot, "wt-unclaimed");
    git(mainRepoDir, ["worktree", "add", "-b", "feat/unclaimed", unclaimedWt]);
    workspaces.set("wks_unclaimed", {
      id: "wks_unclaimed",
      cwd: unclaimedWt,
      metadata: {},
    });
    agents.set("ag_unclaimed", {
      id: "ag_unclaimed",
      workspaceId: "wks_unclaimed",
      cwd: unclaimedWt,
      metadata: {},
      permissionResponses: [],
    });

    const openedUnclaimed = await guard.handleAgentOpenBefore(
      {
        request: {
          ...baseOpenReq,
          agentId: "ag_unclaimed",
          workspaceId: "wks_unclaimed",
          cwd: unclaimedWt,
          metadata: {},
        },
      },
      ctx,
    );
    expect(openedUnclaimed?.appendSystemPrompt?.join("\n")).toContain("/iam");
    expect(openedUnclaimed?.appendSystemPrompt?.join("\n")).toContain("git commit");
    expect(openedUnclaimed?.appendSystemPrompt?.join("\n")).toContain("gt pr create");

    const unclaimedAgentHook: PluginHookAgent = {
      id: "ag_unclaimed",
      workspaceId: "wks_unclaimed",
      parentAgentId: null,
      provider: "claude",
      cwd: unclaimedWt,
      title: "Unclaimed session",
      background: false,
      metadata: {},
    };

    // Allowed: git status & git diff
    await guard.handleAgentPermissionBefore(
      {
        agent: unclaimedAgentHook,
        request: {
          id: "perm_status",
          provider: "claude",
          name: "Bash",
          kind: "tool",
          input: { command: "git status && git diff" },
        },
      },
      ctx,
    );
    expect(agents.get("ag_unclaimed")!.permissionResponses).toHaveLength(0);

    // Blocked: git commit
    await guard.handleAgentPermissionBefore(
      {
        agent: unclaimedAgentHook,
        request: {
          id: "perm_commit",
          provider: "claude",
          name: "Bash",
          kind: "tool",
          input: { command: 'git commit -m "sneaky commit"' },
        },
      },
      ctx,
    );
    expect(agents.get("ag_unclaimed")!.permissionResponses).toHaveLength(1);
    expect(agents.get("ag_unclaimed")!.permissionResponses[0]).toMatchObject({
      requestId: "perm_commit",
      response: { behavior: "deny" },
    });

    // 3. System-bot workspace -> exempted from prompt block and permission block
    workspaces.set("wks_bot", {
      id: "wks_bot",
      cwd: unclaimedWt,
      metadata: {},
    });
    agents.set("ag_bot", {
      id: "ag_bot",
      workspaceId: "wks_bot",
      cwd: unclaimedWt,
      metadata: {},
      permissionResponses: [],
    });
    await guard.assignWorkspaceOwner(
      { workspaceId: "wks_bot", memberId: SYSTEM_BOT_MEMBER_ID },
      ctx.paseo,
    );

    const openedBot = await guard.handleAgentOpenBefore(
      {
        request: {
          ...baseOpenReq,
          agentId: "ag_bot",
          workspaceId: "wks_bot",
          cwd: unclaimedWt,
          metadata: {},
        },
      },
      ctx,
    );
    expect(openedBot?.env.TEAM_COLLAB_OWNER_ID).toBe(SYSTEM_BOT_MEMBER_ID);
    expect(openedBot?.appendSystemPrompt ?? []).toHaveLength(0);

    await guard.handleAgentPermissionBefore(
      {
        agent: { ...unclaimedAgentHook, id: "ag_bot", workspaceId: "wks_bot" },
        request: {
          id: "perm_bot_push",
          provider: "codex",
          name: "Bash",
          kind: "tool",
          input: { command: "git push origin HEAD" },
        },
      },
      ctx,
    );
    expect(agents.get("ag_bot")!.permissionResponses).toHaveLength(0);
  });

  it("preserves unattended workflow & bot attribution inside an unclaimed workspace ([CRITICAL-01])", async () => {
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const ctx = createFakeHookContext(workspaces, agents);

    // Workspace exists but is unclaimed (owner === null)
    workspaces.set("wks_unclaimed_host", {
      id: "wks_unclaimed_host",
      cwd: worktreeDir,
      metadata: {},
    });

    // Unattended workflow spawns an agent inside wks_unclaimed_host
    const createdReq = await guard.handleAgentCreateBefore(
      {
        request: {
          config: { provider: "codex", cwd: worktreeDir },
          workspaceId: null,
          labels: {
            "paseo.workflow": "gitea-workflow",
            "paseo.workflow.unattended": "1",
          },
          metadata: {},
        } as PluginHookRequests["agent.create.before"],
      },
      ctx,
    );
    expect(createdReq?.metadata?.[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({
      id: SYSTEM_BOT_MEMBER_ID,
      kind: "bot",
    });

    agents.set("ag_wf_in_unclaimed", {
      id: "ag_wf_in_unclaimed",
      workspaceId: "wks_unclaimed_host",
      cwd: worktreeDir,
      labels: {
        "paseo.workflow": "gitea-workflow",
        "paseo.workflow.unattended": "1",
      },
      metadata: (createdReq?.metadata ?? {}) as Record<string, unknown>,
      permissionResponses: [],
    });

    const openedWf = await guard.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_wf_in_unclaimed",
          workspaceId: "wks_unclaimed_host",
          provider: "codex",
          cwd: worktreeDir,
          reason: "create",
          purpose: "interactive",
          title: "Workflow step",
          background: false,
          labels: {
            "paseo.workflow": "gitea-workflow",
            "paseo.workflow.unattended": "1",
          },
          metadata: createdReq?.metadata ?? {},
          tools: [],
          env: { PATH: "/usr/bin" },
          mcpServers: {},
        },
      },
      ctx,
    );
    expect(openedWf?.env.TEAM_COLLAB_OWNER_ID).toBe(SYSTEM_BOT_MEMBER_ID);
    expect(openedWf?.appendSystemPrompt ?? []).toHaveLength(0);

    // Permission check even if payload.agent.metadata is empty (resolved via agent labels)
    await guard.handleAgentPermissionBefore(
      {
        agent: {
          id: "ag_wf_in_unclaimed",
          workspaceId: "wks_unclaimed_host",
          parentAgentId: null,
          provider: "codex",
          cwd: worktreeDir,
          title: "Workflow step",
          background: false,
          metadata: {},
        },
        request: {
          id: "perm_wf_push",
          provider: "codex",
          name: "Bash",
          kind: "tool",
          input: { command: "git push origin feat/alice" },
        },
      },
      ctx,
    );
    expect(agents.get("ag_wf_in_unclaimed")!.permissionResponses).toHaveLength(0);
  });

  it("strips stale launchEnv on open and reloads idle agents immediately while deferring running agents to turn.after ([HIGH-03])", async () => {
    store.upsertMember({
      id: "bob",
      name: "Bob Bare",
      email: "bob@corp.local",
      enabled: true,
    });

    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const ctx = createFakeHookContext(workspaces, agents);

    workspaces.set("wks_swap", {
      id: "wks_swap",
      cwd: worktreeDir,
      metadata: {},
    });
    agents.set("ag_idle", {
      id: "ag_idle",
      workspaceId: "wks_swap",
      cwd: worktreeDir,
      status: "idle",
      metadata: {},
      reloadCount: 0,
      permissionResponses: [],
    });
    agents.set("ag_running", {
      id: "ag_running",
      workspaceId: "wks_swap",
      cwd: worktreeDir,
      status: "running",
      metadata: {},
      reloadCount: 0,
      permissionResponses: [],
    });

    // Assign to Alice -> idle agent reloads immediately; running agent defers reload!
    await guard.assignWorkspaceOwner({ workspaceId: "wks_swap", memberId: "alice" }, ctx.paseo);
    expect(agents.get("ag_idle")!.reloadCount).toBe(1);
    expect(agents.get("ag_running")!.reloadCount).toBe(0);

    // When ag_running finishes its turn, deferred reload fires once
    const reloaded = await guard.handleAgentTurnAfterReloadIfNeeded("ag_running", ctx.paseo);
    expect(reloaded).toBe(true);
    expect(agents.get("ag_running")!.reloadCount).toBe(1);
    expect(await guard.handleAgentTurnAfterReloadIfNeeded("ag_running", ctx.paseo)).toBe(false);

    // Now reassign workspace to Bob (no tokens, no SSH key) via Alice self-transfer and reopen with Alice's stale env
    await guard.assignWorkspaceOwner(
      { workspaceId: "wks_swap", memberId: "bob", actorMemberId: "alice" },
      ctx.paseo,
    );

    const aliceShimDir = path.join(dataDir, "shims", "alice");
    const reopenedForBob = await guard.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_idle",
          workspaceId: "wks_swap",
          provider: "claude",
          cwd: worktreeDir,
          reason: "resume",
          purpose: "interactive",
          title: "Session",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {
            PATH: `${aliceShimDir}${path.delimiter}/usr/bin`,
            GIT_AUTHOR_NAME: "Alice Chen",
            GIT_AUTHOR_EMAIL: "alice@corp.local",
            GIT_COMMITTER_NAME: "Alice Chen",
            GIT_COMMITTER_EMAIL: "alice@corp.local",
            GIT_SSH_COMMAND: "ssh -i '/tmp/alice' -o IdentitiesOnly=yes",
            GH_TOKEN: "ghp_alice_secret_5678",
            GITEA_TOKEN: "gta_alice_secret_1234",
            GITEA_INSTANCE_URL: "https://gitea.corp.local",
            GITEA_CLI_HOST: "https://gitea.corp.local",
            GITEA_CLI_USER: "alice-gitea",
            GITEA_CLI_CONFIG_DIR: path.join(dataDir, "xdg", "alice", "gitea-cli"),
            TEAM_COLLAB_OWNER_ID: "alice",
          },
          mcpServers: {},
        },
      },
      ctx,
    );

    expect(reopenedForBob?.env.TEAM_COLLAB_OWNER_ID).toBe("bob");
    expect(reopenedForBob?.env.GIT_AUTHOR_NAME).toBe("Bob Bare");
    expect(reopenedForBob?.env.GIT_AUTHOR_EMAIL).toBe("bob@corp.local");
    expect(reopenedForBob?.env.GH_TOKEN).toBeUndefined();
    expect(reopenedForBob?.env.GITEA_TOKEN).toBeUndefined();
    expect(reopenedForBob?.env.GITEA_INSTANCE_URL).toBeUndefined();
    expect(reopenedForBob?.env.GITEA_CLI_HOST).toBeUndefined();
    expect(reopenedForBob?.env.GITEA_CLI_USER).toBeUndefined();
    expect(reopenedForBob?.env.GITEA_CLI_CONFIG_DIR).toBeUndefined();
    expect(reopenedForBob?.env.GIT_SSH_COMMAND).toBeUndefined();
    expect(reopenedForBob?.env.PATH).toBe("/usr/bin");

    // Unassign workspace (by current owner Bob) -> strips all identity env vars as well
    await guard.assignWorkspaceOwner(
      { workspaceId: "wks_swap", memberId: null, actorMemberId: "bob" },
      ctx.paseo,
    );
    const reopenedUnclaimed = await guard.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_idle",
          workspaceId: "wks_swap",
          provider: "claude",
          cwd: worktreeDir,
          reason: "resume",
          purpose: "interactive",
          title: "Session",
          background: false,
          labels: {},
          metadata: {
            // Even if stale agent metadata still had bob before async propagation
            [TEAM_COLLAB_OWNER_META_KEY]: {
              id: "bob",
              name: "Bob Bare",
              email: "bob@corp.local",
              kind: "member",
              assignedAt: "2026-11-24T00:00:00.000Z",
            },
          },
          tools: [],
          env: reopenedForBob!.env,
          mcpServers: {},
        },
      },
      ctx,
    );
    expect(reopenedUnclaimed?.env.TEAM_COLLAB_OWNER_ID).toBeUndefined();
    expect(reopenedUnclaimed?.env.GIT_AUTHOR_NAME).toBeUndefined();
    expect(reopenedUnclaimed?.env.GIT_COMMITTER_EMAIL).toBeUndefined();
  });

  it("discovers uncached workspaces in refreshMemberWorktrees and maintains multi-workspace cwd sets across archive ([MEDIUM-07])", async () => {
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const ctx = createFakeHookContext(workspaces, agents);

    const aliceOwner: WorkspaceOwnerMetadata = {
      id: "alice",
      name: "Alice Chen",
      email: "alice@corp.local",
      kind: "member",
      assignedAt: "2026-11-24T00:00:00.000Z",
    };

    // Two workspaces pointing to the same directory (one unclaimed, one claimed by Alice)
    workspaces.set("wks_dup_unclaimed", {
      id: "wks_dup_unclaimed",
      cwd: worktreeDir,
      metadata: {},
    });
    workspaces.set("wks_dup_alice", {
      id: "wks_dup_alice",
      cwd: worktreeDir,
      metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceOwner },
    });

    // Update Alice's display name and call refreshMemberWorktrees on cold cache WITH ctx.paseo
    store.upsertMember({
      id: "alice",
      name: "Alice Renamed",
      email: "alice@corp.local",
      enabled: true,
    });
    await guard.refreshMemberWorktrees("alice", ctx.paseo);
    expect(git(worktreeDir, ["config", "--worktree", "--get", "user.name"])).toBe("Alice Renamed");

    // Archive wks_dup_alice -> evicted from cache so cwd lookup now sees only wks_dup_unclaimed (unclaimed)
    workspaces.delete("wks_dup_alice");
    await guard.handleWorkspaceArchiveAfter(
      {
        workspace: {
          id: "wks_dup_alice",
          projectId: "proj_1",
          cwd: worktreeDir,
          name: "wks_dup_alice",
          archivedAt: "2026-11-24T01:00:00.000Z",
          metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceOwner },
        },
      },
      ctx,
    );

    const resolvedAfterArchive = await guard.resolveAgentEffectiveOwner(
      { id: "ag_new", cwd: worktreeDir, metadata: {} },
      ctx.paseo,
    );
    expect(resolvedAfterArchive.owner).toBeNull();
    expect(resolvedAfterArchive.workspaceId).toBe("wks_dup_unclaimed");
  });

  it("automatically syncs @<memberId> workspace labels on create, ownership transfer, and unclaim while preserving non-owner labels", async () => {
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const ctx = createFakeHookContext(workspaces, agents);

    store.upsertMember({
      id: "bob",
      name: "Bob Li",
      email: "bob@corp.local",
      enabled: true,
    });

    workspaces.set("wks_labeled", {
      id: "wks_labeled",
      cwd: worktreeDir,
      metadata: {},
      labels: ["WT", "feature"],
    });

    // 1. Claim as Alice -> adds @alice while preserving WT and feature
    await guard.assignWorkspaceOwner({ workspaceId: "wks_labeled", memberId: "alice" }, ctx.paseo);
    expect(workspaces.get("wks_labeled")!.labels).toEqual(["WT", "feature", "@alice"]);

    // 2. Transfer to Bob via explicit handoff -> removes @alice and adds @bob
    await guard.assignWorkspaceOwner(
      {
        workspaceId: "wks_labeled",
        memberId: "bob",
        handoffFromMemberId: "alice",
        confirmed: true,
      },
      ctx.paseo,
    );
    expect(workspaces.get("wks_labeled")!.labels).toEqual(["WT", "feature", "@bob"]);

    // 3. Unclaim by Bob -> removes @bob while preserving WT and feature
    await guard.assignWorkspaceOwner(
      { workspaceId: "wks_labeled", memberId: null, actorMemberId: "bob" },
      ctx.paseo,
    );
    expect(workspaces.get("wks_labeled")!.labels).toEqual(["WT", "feature"]);
  });

  it("evaluates workspace guard state consistently across unclaimed, worktree, and shared main checkout policies", async () => {
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });

    const claimedMeta = {
      [TEAM_COLLAB_OWNER_META_KEY]: {
        id: "alice",
        name: "Alice Chen",
        email: "alice@corp.local",
        kind: "member",
        assignedAt: "2026-11-27T08:00:00.000Z",
      },
    };

    // Unclaimed worktree -> blocked due to unclaimed_workspace
    expect(
      await guard.evaluateWorkspaceGuardState({
        id: "ws_wt_unclaimed",
        workspaceDirectory: worktreeDir,
        workspaceKind: "worktree",
        metadata: {},
      }),
    ).toEqual({
      workspaceId: "ws_wt_unclaimed",
      isWorktree: true,
      isSharedMainCheckout: false,
      commitPushBlocked: true,
      blockReason: "unclaimed_workspace",
    });

    // Claimed worktree -> unblocked
    expect(
      await guard.evaluateWorkspaceGuardState({
        id: "ws_wt_claimed",
        workspaceDirectory: worktreeDir,
        workspaceKind: "worktree",
        metadata: claimedMeta,
      }),
    ).toEqual({
      workspaceId: "ws_wt_claimed",
      isWorktree: true,
      isSharedMainCheckout: false,
      commitPushBlocked: false,
      blockReason: "none",
    });

    // Claimed shared main checkout -> blocked due to shared_main_checkout
    expect(
      await guard.evaluateWorkspaceGuardState({
        id: "ws_main_claimed",
        workspaceDirectory: mainRepoDir,
        workspaceKind: "directory",
        metadata: claimedMeta,
      }),
    ).toEqual({
      workspaceId: "ws_main_claimed",
      isWorktree: false,
      isSharedMainCheckout: true,
      commitPushBlocked: true,
      blockReason: "shared_main_checkout",
    });

    // Unclaimed shared main checkout -> prioritized as unclaimed_workspace when blockUnclaimedGitCommitPush is true
    expect(
      await guard.evaluateWorkspaceGuardState({
        id: "ws_main_unclaimed",
        workspaceDirectory: mainRepoDir,
        workspaceKind: "directory",
        metadata: {},
      }),
    ).toEqual({
      workspaceId: "ws_main_unclaimed",
      isWorktree: false,
      isSharedMainCheckout: true,
      commitPushBlocked: true,
      blockReason: "unclaimed_workspace",
    });

    // Unclaimed non-git directory -> must NOT block commit/push
    const nonGitDir = path.join(tempRoot, "plain-non-git-dir");
    fs.mkdirSync(nonGitDir, { recursive: true });
    expect(
      await guard.evaluateWorkspaceGuardState({
        id: "ws_nongit_unclaimed",
        workspaceDirectory: nonGitDir,
        workspaceKind: "directory",
        metadata: {},
      }),
    ).toEqual({
      workspaceId: "ws_nongit_unclaimed",
      isWorktree: false,
      isSharedMainCheckout: false,
      commitPushBlocked: false,
      blockReason: "none",
    });
  });

  it("clears personal credentials & blocks commits when handing off to @team:<slug>, then injects member credentials on claim", async () => {
    store.upsertMember(
      { id: "alice", name: "Alice Chen", email: "alice@corp.local", teams: ["be"], enabled: true },
      { giteaToken: "alice_tok_1234", giteaUrl: "https://git.corp.local" },
    );
    store.upsertMember(
      { id: "carol", name: "Carol Wu", email: "carol@corp.local", teams: ["qa"], enabled: true },
      { giteaToken: "carol_tok_5678", giteaUrl: "https://git.corp.local" },
    );

    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });

    const workspaces = new Map<string, FakeWorkspaceState>([
      [
        "ws_pool",
        {
          id: "ws_pool",
          cwd: worktreeDir,
          labels: ["WT", "priority:high"],
          metadata: {},
        },
      ],
    ]);
    const agents = new Map<string, FakeAgentState>([
      [
        "ag_idle",
        {
          id: "ag_idle",
          workspaceId: "ws_pool",
          cwd: worktreeDir,
          status: "idle",
          metadata: {},
          permissionResponses: [],
        },
      ],
    ]);
    const ctx = createFakeHookContext(workspaces, agents);

    // 1. Alice initially owns the worktree
    await guard.assignWorkspaceOwner({ workspaceId: "ws_pool", memberId: "alice" }, ctx.paseo);
    expect(workspaces.get("ws_pool")!.labels).toEqual(["WT", "priority:high", "@alice"]);
    expect(git(worktreeDir, ["config", "--worktree", "--get", "user.email"])).toBe(
      "alice@corp.local",
    );

    // 2. Alice hands off to @team:qa pending pool
    const handoffRes = await guard.handoffWorkspace(
      {
        workspaceId: "ws_pool",
        targetKind: "team",
        targetTeamId: "qa",
        status: "handed_off",
        handoffId: "hof_1",
        actorMemberId: "alice",
        fromOwnerId: "alice",
        fromOwnerName: "Alice Chen",
        fromTeamId: "be",
      },
      ctx.paseo,
    );

    expect(handoffRes.ok).toBe(true);
    expect(handoffRes.owner).toBeNull();
    expect(handoffRes.pendingTeam?.teamId).toBe("qa");
    expect(handoffRes.pendingTeam?.handoffId).toBe("hof_1");
    expect(workspaces.get("ws_pool")!.metadata[TEAM_COLLAB_OWNER_META_KEY]).toBeUndefined();
    expect(workspaces.get("ws_pool")!.metadata[TEAM_COLLAB_PENDING_TEAM_META_KEY]).toMatchObject({
      teamId: "qa",
      handoffId: "hof_1",
      status: "handed_off",
    });
    expect(workspaces.get("ws_pool")!.labels).toEqual(["WT", "priority:high", "@team:qa"]);

    // Previous personal Git credentials MUST be cleared on worktree
    expect(() => git(worktreeDir, ["config", "--worktree", "--get", "user.email"])).toThrow();
    expect(agents.get("ag_idle")!.reloadCount).toBeGreaterThanOrEqual(2);

    // While in pending team pool, git commit MUST be blocked by AttributionGuard
    await guard.handleAgentPermissionBefore(
      {
        agent: {
          id: "ag_idle",
          workspaceId: "ws_pool",
          cwd: worktreeDir,
          provider: "claude",
          title: null,
          metadata: {},
        } as PluginHookAgent,
        request: {
          id: "perm_commit_pool",
          kind: "tool",
          name: "Bash",
          detail: { type: "shell", command: "git commit -m 'unauthorized'" },
          input: { command: "git commit -m 'unauthorized'" },
        } as never,
      },
      ctx,
    );
    expect(agents.get("ag_idle")!.permissionResponses).toHaveLength(1);
    expect(agents.get("ag_idle")!.permissionResponses[0].response.behavior).toBe("deny");

    // 3. Carol claims from @team:qa -> clears pendingTeam, sets @carol label, writes Carol Git identity
    const claimRes = await guard.claimWorkspaceHandoff(
      {
        workspaceId: "ws_pool",
        memberId: "carol",
        expectedHandoffId: "hof_1",
      },
      ctx.paseo,
    );
    expect(claimRes.claimed).toBe(true);
    expect(claimRes.owner?.id).toBe("carol");
    expect(claimRes.pendingTeam).toBeNull();
    expect(workspaces.get("ws_pool")!.metadata[TEAM_COLLAB_PENDING_TEAM_META_KEY]).toBeUndefined();
    expect(workspaces.get("ws_pool")!.labels).toEqual(["WT", "priority:high", "@carol"]);
    expect(git(worktreeDir, ["config", "--worktree", "--get", "user.email"])).toBe(
      "carol@corp.local",
    );
  });

  it("blocks handoff when agents are running unless interruptRunning=true, and aborts on interrupt timeout", async () => {
    store.upsertMember(
      { id: "alice", name: "Alice Chen", email: "alice@corp.local", teams: ["be"], enabled: true },
      {},
    );
    store.upsertMember(
      { id: "bob", name: "Bob Li", email: "bob@corp.local", teams: ["fe"], enabled: true },
      {},
    );

    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
      interruptWaitTimeoutMs: 150,
      interruptPollIntervalMs: 15,
    });

    const workspaces = new Map<string, FakeWorkspaceState>([
      [
        "ws_run",
        {
          id: "ws_run",
          cwd: worktreeDir,
          metadata: {
            [TEAM_COLLAB_OWNER_META_KEY]: {
              id: "alice",
              name: "Alice Chen",
              email: "alice@corp.local",
              kind: "member",
              assignedAt: "2026-11-29T00:00:00.000Z",
            },
          },
        },
      ],
    ]);
    const agents = new Map<string, FakeAgentState>([
      [
        "ag_busy",
        {
          id: "ag_busy",
          workspaceId: "ws_run",
          cwd: worktreeDir,
          title: "Refactor API",
          status: "running",
          activeTurn: { id: "turn_1" },
          metadata: {},
          permissionResponses: [],
        },
      ],
    ]);
    const ctx = createFakeHookContext(workspaces, agents);

    // 1. Without interruptRunning -> blockedByRunningAgents, owner unchanged
    const blocked = await guard.handoffWorkspace(
      {
        workspaceId: "ws_run",
        targetKind: "member",
        targetMemberId: "bob",
        actorMemberId: "alice",
        status: "handed_off",
        handoffId: "hof_run_1",
      },
      ctx.paseo,
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.blockedByRunningAgents).toEqual([{ agentId: "ag_busy", title: "Refactor API" }]);
    expect(
      (workspaces.get("ws_run")!.metadata[TEAM_COLLAB_OWNER_META_KEY] as WorkspaceOwnerMetadata).id,
    ).toBe("alice");

    // 2. With interruptRunning=true and agent refusing to stop -> throws timeout error without mutating owner
    agents.get("ag_busy")!.onStop = () => {
      // Simulate hung session that stays running
    };
    await expect(
      guard.handoffWorkspace(
        {
          workspaceId: "ws_run",
          targetKind: "member",
          targetMemberId: "bob",
          actorMemberId: "alice",
          status: "handed_off",
          handoffId: "hof_run_2",
          interruptRunning: true,
        },
        ctx.paseo,
      ),
    ).rejects.toThrow(/timed out/i);
    expect(
      (workspaces.get("ws_run")!.metadata[TEAM_COLLAB_OWNER_META_KEY] as WorkspaceOwnerMetadata).id,
    ).toBe("alice");

    // 3. With interruptRunning=true and agent transitioning to idle -> succeeds
    agents.get("ag_busy")!.onStop = () => {
      setTimeout(() => {
        const ag = agents.get("ag_busy");
        if (ag) {
          ag.status = "idle";
          ag.activeTurn = null;
        }
      }, 20);
    };
    const succeeded = await guard.handoffWorkspace(
      {
        workspaceId: "ws_run",
        targetKind: "member",
        targetMemberId: "bob",
        actorMemberId: "alice",
        status: "handed_off",
        handoffId: "hof_run_3",
        interruptRunning: true,
      },
      ctx.paseo,
    );
    expect(succeeded.ok).toBe(true);
    expect(succeeded.owner?.id).toBe("bob");
    expect(agents.get("ag_busy")!.stopCount).toBeGreaterThanOrEqual(2);
  });

  it("serializes concurrent claims per workspace via runWorkspaceMutation and returns already_claimed conflict to the losing caller", async () => {
    store.upsertMember(
      { id: "bob", name: "Bob Li", email: "bob@corp.local", teams: ["fe"], enabled: true },
      {},
    );
    store.upsertMember(
      { id: "dave", name: "Dave Lin", email: "dave@corp.local", teams: ["fe"], enabled: true },
      {},
    );

    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });

    const workspaces = new Map<string, FakeWorkspaceState>([
      [
        "ws_race",
        {
          id: "ws_race",
          cwd: worktreeDir,
          labels: ["@team:fe"],
          metadata: {
            [TEAM_COLLAB_PENDING_TEAM_META_KEY]: {
              teamId: "fe",
              handoffId: "hof_race_1",
              status: "handed_off",
              fromOwnerId: "alice",
              fromOwnerName: "Alice",
              fromTeamId: "be",
              assignedAt: "2026-11-29T00:00:00.000Z",
            },
          },
        },
      ],
    ]);
    const ctx = createFakeHookContext(workspaces, new Map());

    const [first, second] = await Promise.all([
      guard.claimWorkspaceHandoff(
        { workspaceId: "ws_race", memberId: "bob", expectedHandoffId: "hof_race_1" },
        ctx.paseo,
      ),
      guard.claimWorkspaceHandoff(
        { workspaceId: "ws_race", memberId: "dave", expectedHandoffId: "hof_race_1" },
        ctx.paseo,
      ),
    ]);

    expect(first.claimed).toBe(true);
    expect(first.owner?.id).toBe("bob");
    expect(second.claimed).toBe(false);
    expect(second.conflict?.reason).toBe("already_claimed");
    expect(second.conflict?.currentOwner?.id).toBe("bob");
    expect(
      (workspaces.get("ws_race")!.metadata[TEAM_COLLAB_OWNER_META_KEY] as WorkspaceOwnerMetadata)
        .id,
    ).toBe("bob");
  });

  it("enforces project -> workspace lock partial order and blocks commits/pushes/PRs on migrated-to workspaces", async () => {
    store.upsertMember(
      { id: "alice", name: "Alice", email: "alice@corp.local", teams: ["be"], enabled: true },
      {},
    );
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });

    // 1. Lock partial order: project -> workspace succeeds; workspace -> project throws
    const orderLog: string[] = [];
    await guard.runProjectAndWorkspaceMutation("proj:1", "ws:1", async () => {
      orderLog.push("acquired_proj_and_ws");
    });
    expect(orderLog).toEqual(["acquired_proj_and_ws"]);

    await expect(
      guard.runWorkspaceMutation("ws:1", async () => {
        await guard.runProjectMutation("proj:1", async () => {});
      }),
    ).rejects.toThrow(/lock order/i);

    // 2. Migrated-out workspace blocks guard state, permission requests, and appends open prompt warning
    const migratedMeta = {
      targetHostId: "host_b",
      targetHostLabel: "Mac Studio B",
      targetWorkspaceId: "ws_b",
      targetBranch: "feat/pay",
      targetCommitSha: "abc1234",
      lineageId: "lin_1",
      transferId: "xfr_1",
      migratedAt: "2026-11-30T00:00:00.000Z",
    };

    const guardState = await guard.evaluateWorkspaceGuardState({
      id: "ws_mig",
      workspaceDirectory: worktreeDir,
      workspaceKind: "worktree",
      metadata: {
        [TEAM_COLLAB_MIGRATED_TO_META_KEY]: migratedMeta,
        [TEAM_COLLAB_OWNER_META_KEY]: {
          id: "alice",
          name: "Alice",
          email: "alice@corp.local",
          kind: "member",
          assignedAt: "2026-11-30T00:00:00.000Z",
        },
      },
    });
    expect(guardState.commitPushBlocked).toBe(true);

    const workspaces = new Map<string, FakeWorkspaceState>([
      [
        "ws_mig",
        {
          id: "ws_mig",
          cwd: worktreeDir,
          metadata: {
            [TEAM_COLLAB_MIGRATED_TO_META_KEY]: migratedMeta,
          },
        },
      ],
    ]);
    const agents = new Map<string, FakeAgentState>([
      [
        "ag_mig",
        {
          id: "ag_mig",
          workspaceId: "ws_mig",
          cwd: worktreeDir,
          metadata: {},
          permissionResponses: [],
        },
      ],
    ]);
    const ctx = createFakeHookContext(workspaces, agents);

    const openRes = await guard.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_mig",
          workspaceId: "ws_mig",
          cwd: worktreeDir,
          purpose: "interactive",
          env: {},
        },
      } as unknown as Parameters<AttributionGuard["handleAgentOpenBefore"]>[0],
      ctx,
    );
    expect(openRes?.appendSystemPrompt?.join("\n")).toContain("Mac Studio B");

    await guard.handleAgentPermissionBefore(
      {
        agent: {
          id: "ag_mig",
          workspaceId: "ws_mig",
          cwd: worktreeDir,
          title: null,
          metadata: {},
        },
        request: {
          id: "perm_1",
          detail: { type: "shell", command: "git commit -m 'bad'" },
        },
      } as unknown as Parameters<AttributionGuard["handleAgentPermissionBefore"]>[0],
      ctx,
    );
    expect(agents.get("ag_mig")!.permissionResponses).toHaveLength(1);
    expect(agents.get("ag_mig")!.permissionResponses[0].response.behavior).toBe("deny");
    expect(agents.get("ag_mig")!.permissionResponses[0].response.message).toContain("Mac Studio B");
  });

  it("handles standard upstream agent.create.before without labels and writes owner back asynchronously in agent.open.before without blocking", async () => {
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });

    const localWorkspaces = new Map<string, FakeWorkspaceState>([
      [
        "wks_unclaimed_std",
        {
          id: "wks_unclaimed_std",
          cwd: worktreeDir,
          metadata: {},
        },
      ],
    ]);
    const localAgents = new Map<string, FakeAgentState>([
      [
        "ag_std_wf",
        {
          id: "ag_std_wf",
          workspaceId: "wks_unclaimed_std",
          cwd: worktreeDir,
          metadata: {},
          permissionResponses: [],
        },
      ],
    ]);

    const setMetadataCalls: Array<{ agentId: string; patch: Record<string, unknown> }> = [];
    const pendingReleases: Array<() => void> = [];
    const baseCtx = createFakeHookContext(localWorkspaces, localAgents);
    const wrappedPaseo = {
      ...baseCtx.paseo,
      agents: {
        ...baseCtx.paseo.agents,
        ref: (idOrObj: string | { id: string }) => {
          const id = typeof idOrObj === "string" ? idOrObj : idOrObj.id;
          const orig = baseCtx.paseo.agents.ref(id);
          return {
            ...orig,
            setMetadata: (patch: Record<string, unknown>) => {
              setMetadataCalls.push({ agentId: id, patch });
              const ag = localAgents.get(id);
              if (ag) {
                for (const [k, v] of Object.entries(patch)) {
                  if (v === null) delete ag.metadata[k];
                  else ag.metadata[k] = v;
                }
              }
              return new Promise<void>((resolve) => {
                pendingReleases.push(resolve);
              });
            },
          };
        },
      },
    } as unknown as PluginHookContext["paseo"];
    const ctx: PluginHookContext = { signal: baseCtx.signal, paseo: wrappedPaseo };

    // 1. Standard upstream agent.create.before payload without `labels` property
    const stdCreateReq: PluginHookRequests["agent.create.before"] = {
      config: { provider: "codex", cwd: path.join(tempRoot, "no-labels-wt") },
      workspaceId: null,
      metadata: {},
    };
    const stdCreateRes = await guard.handleAgentCreateBefore({ request: stdCreateReq }, ctx);
    expect(stdCreateRes).toBeUndefined();

    // 2. Standard agent.open.before carries request.labels (e.g. gitea-workflow) with empty request.metadata
    const openReq: PluginSessionOpenRequest = {
      agentId: "ag_std_wf",
      workspaceId: "wks_unclaimed_std",
      provider: "codex",
      cwd: worktreeDir,
      reason: "create",
      purpose: "interactive",
      title: "Automated run",
      background: false,
      labels: {
        "paseo.workflow": "gitea-workflow",
        "paseo.workflow.unattended": "1",
      },
      metadata: {},
      tools: [],
      env: { PATH: "/usr/bin:/bin" },
      mcpServers: {},
    };

    // Must return immediately even while setMetadata promise is still pending (non-blocking / no deadlock)
    const openRes = await guard.handleAgentOpenBefore({ request: openReq }, ctx);
    expect(openRes?.env.TEAM_COLLAB_OWNER_ID).toBe(SYSTEM_BOT_MEMBER_ID);

    // Flush microtasks so fire-and-forget writeback executes
    await Promise.resolve();
    await Promise.resolve();
    expect(setMetadataCalls).toHaveLength(1);
    expect(setMetadataCalls[0]?.agentId).toBe("ag_std_wf");
    expect(setMetadataCalls[0]?.patch[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({
      id: SYSTEM_BOT_MEMBER_ID,
      kind: "bot",
    });
    expect(localAgents.get("ag_std_wf")?.metadata[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({
      id: SYSTEM_BOT_MEMBER_ID,
      kind: "bot",
    });

    // Release pending setMetadata promise
    while (pendingReleases.length > 0) {
      pendingReleases.shift()?.();
    }

    // 3. Repeated open for the same agentId with empty metadata is deduplicated
    await guard.handleAgentOpenBefore({ request: openReq }, ctx);
    await Promise.resolve();
    await Promise.resolve();
    expect(setMetadataCalls).toHaveLength(1);

    // 4. After forgetAgent(agentId), dedup set is cleared and subsequent open triggers writeback again
    guard.forgetAgent("ag_std_wf");
    await guard.handleAgentOpenBefore({ request: openReq }, ctx);
    await Promise.resolve();
    await Promise.resolve();
    expect(setMetadataCalls).toHaveLength(2);
    while (pendingReleases.length > 0) {
      pendingReleases.shift()?.();
    }

    // 5. If request.metadata already contains valid owner metadata, no redundant setMetadata call
    guard.forgetAgent("ag_std_wf");
    await guard.handleAgentOpenBefore(
      {
        request: {
          ...openReq,
          metadata: {
            [TEAM_COLLAB_OWNER_META_KEY]: {
              id: SYSTEM_BOT_MEMBER_ID,
              name: "System Bot",
              email: "bot@team.local",
              kind: "bot",
              assignedAt: "2026-11-30T00:00:00.000Z",
            },
          },
        },
      },
      ctx,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(setMetadataCalls).toHaveLength(2);
  });

  it("re-triggers owner writeback after unclaim/reassignment and invalidates stale queued microtasks and rejections by token", async () => {
    store.upsertMember({ id: "bob", name: "Bob Li", email: "bob@corp.local", enabled: true }, {});
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });

    const aliceOwner: WorkspaceOwnerMetadata = {
      id: "alice",
      name: "Alice Chen",
      email: "alice@corp.local",
      kind: "member",
      assignedAt: "2026-11-30T00:00:00.000Z",
    };

    // --- Part 1: Re-trigger writeback after unclaim -> re-assign, and after direct owner switch ---
    const ws1 = new Map<string, FakeWorkspaceState>([
      [
        "wks_rebind",
        {
          id: "wks_rebind",
          cwd: worktreeDir,
          metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceOwner },
        },
      ],
    ]);
    const ag1 = new Map<string, FakeAgentState>([
      [
        "ag_rebind",
        {
          id: "ag_rebind",
          workspaceId: "wks_rebind",
          cwd: worktreeDir,
          metadata: {},
          permissionResponses: [],
        },
      ],
    ]);

    const writeLog1: Array<{ agentId: string; ownerId: string | null }> = [];
    let failNextPropagateSetMetadata = false;
    const baseCtx1 = createFakeHookContext(ws1, ag1);
    const ctx1: PluginHookContext = {
      signal: baseCtx1.signal,
      paseo: {
        ...baseCtx1.paseo,
        agents: {
          ...baseCtx1.paseo.agents,
          ref: (idOrObj: string | { id: string }) => {
            const id = typeof idOrObj === "string" ? idOrObj : idOrObj.id;
            const orig = baseCtx1.paseo.agents.ref(id);
            return {
              ...orig,
              setMetadata: async (patch: Record<string, unknown>) => {
                if (failNextPropagateSetMetadata) {
                  failNextPropagateSetMetadata = false;
                  throw new Error("Transient setMetadata error during propagation");
                }
                const next = patch[TEAM_COLLAB_OWNER_META_KEY] as WorkspaceOwnerMetadata | null;
                writeLog1.push({ agentId: id, ownerId: next ? next.id : null });
                await orig.setMetadata(patch as Parameters<typeof orig.setMetadata>[0]);
              },
            };
          },
        },
      } as unknown as PluginHookContext["paseo"],
    };

    const rebindOpenReq: PluginSessionOpenRequest = {
      agentId: "ag_rebind",
      workspaceId: "wks_rebind",
      provider: "codex",
      cwd: worktreeDir,
      reason: "create",
      purpose: "interactive",
      title: "Rebind test",
      background: false,
      labels: {},
      metadata: {},
      tools: [],
      env: { PATH: "/usr/bin:/bin" },
      mcpServers: {},
    };

    // First open writes back alice
    await guard.handleAgentOpenBefore({ request: rebindOpenReq }, ctx1);
    await Promise.resolve();
    await Promise.resolve();
    expect(writeLog1).toEqual([{ agentId: "ag_rebind", ownerId: "alice" }]);

    // Unclaim workspace (null) by owner alice -> invalidates alice writeback state
    await guard.assignWorkspaceOwner(
      { workspaceId: "wks_rebind", memberId: null, actorMemberId: "alice" },
      ctx1.paseo,
    );
    expect(writeLog1).toEqual([
      { agentId: "ag_rebind", ownerId: "alice" },
      { agentId: "ag_rebind", ownerId: null },
    ]);

    // Re-assign workspace to alice, but propagateOwnerToWorkspaceAgents fails setMetadata -> must allow open hook retry
    failNextPropagateSetMetadata = true;
    await guard.assignWorkspaceOwner({ workspaceId: "wks_rebind", memberId: "alice" }, ctx1.paseo);
    await guard.handleAgentOpenBefore({ request: rebindOpenReq }, ctx1);
    await Promise.resolve();
    await Promise.resolve();
    expect(writeLog1).toEqual([
      { agentId: "ag_rebind", ownerId: "alice" },
      { agentId: "ag_rebind", ownerId: null },
      { agentId: "ag_rebind", ownerId: "alice" },
    ]);

    // Direct switch to bob (owner-authorized transfer) -> signature changes member:alice -> member:bob
    failNextPropagateSetMetadata = true;
    await guard.assignWorkspaceOwner(
      { workspaceId: "wks_rebind", memberId: "bob", actorMemberId: "alice" },
      ctx1.paseo,
    );
    await guard.handleAgentOpenBefore({ request: rebindOpenReq }, ctx1);
    await Promise.resolve();
    await Promise.resolve();
    expect(writeLog1).toEqual([
      { agentId: "ag_rebind", ownerId: "alice" },
      { agentId: "ag_rebind", ownerId: null },
      { agentId: "ag_rebind", ownerId: "alice" },
      { agentId: "ag_rebind", ownerId: "bob" },
    ]);

    // --- Part 2: Queued alice microtask invalidated by assignWorkspaceOwner(null / bob) before microtask executes ---
    for (const targetMemberId of [null, "bob"] as const) {
      const wsId = targetMemberId === null ? "wks_race_null" : "wks_race_bob";
      const agId = targetMemberId === null ? "ag_race_null" : "ag_race_bob";
      const wsRace = new Map<string, FakeWorkspaceState>([
        [
          wsId,
          {
            id: wsId,
            cwd: worktreeDir,
            metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceOwner },
          },
        ],
      ]);
      const agRace = new Map<string, FakeAgentState>([
        [
          agId,
          {
            id: agId,
            workspaceId: wsId,
            cwd: worktreeDir,
            metadata: {},
            permissionResponses: [],
          },
        ],
      ]);

      const raceWrites: Array<string | null> = [];
      let releaseOpenRefresh: (() => void) | null = null;
      let releaseAssignAgentsList: (() => void) | null = null;
      let pauseNextRefresh = true;
      let pauseNextAgentsList = true;

      const baseRaceCtx = createFakeHookContext(wsRace, agRace);
      const raceCtx: PluginHookContext = {
        signal: baseRaceCtx.signal,
        paseo: {
          ...baseRaceCtx.paseo,
          workspaces: {
            ...baseRaceCtx.paseo.workspaces,
            ref: (idOrObj: string | { id: string }) => {
              const id = typeof idOrObj === "string" ? idOrObj : idOrObj.id;
              const orig = baseRaceCtx.paseo.workspaces.ref(id);
              return {
                ...orig,
                refresh: async () => {
                  if (pauseNextRefresh) {
                    pauseNextRefresh = false;
                    const snapBeforeAssign = await orig.refresh();
                    await new Promise<void>((resolve) => {
                      releaseOpenRefresh = resolve;
                    });
                    return snapBeforeAssign;
                  }
                  return orig.refresh();
                },
              };
            },
          },
          agents: {
            ...baseRaceCtx.paseo.agents,
            list: async () => {
              const res = await baseRaceCtx.paseo.agents.list();
              if (pauseNextAgentsList) {
                pauseNextAgentsList = false;
                await new Promise<void>((resolve) => {
                  releaseAssignAgentsList = resolve;
                });
              }
              return res;
            },
            ref: (idOrObj: string | { id: string }) => {
              const id = typeof idOrObj === "string" ? idOrObj : idOrObj.id;
              const orig = baseRaceCtx.paseo.agents.ref(id);
              return {
                ...orig,
                setMetadata: async (patch: Record<string, unknown>) => {
                  const next = patch[TEAM_COLLAB_OWNER_META_KEY] as WorkspaceOwnerMetadata | null;
                  raceWrites.push(next ? next.id : null);
                  await orig.setMetadata(patch as Parameters<typeof orig.setMetadata>[0]);
                },
              };
            },
          },
        } as unknown as PluginHookContext["paseo"],
      };

      const openPromise = guard.handleAgentOpenBefore(
        {
          request: {
            ...rebindOpenReq,
            agentId: agId,
            workspaceId: wsId,
          },
        },
        raceCtx,
      );
      // Wait until openPromise is paused inside workspaces.ref().refresh() with alice snapshot
      while (!releaseOpenRefresh) {
        await Promise.resolve();
      }

      const assignPromise = guard.assignWorkspaceOwner(
        { workspaceId: wsId, memberId: targetMemberId, actorMemberId: "alice" },
        raceCtx.paseo,
      );
      // Wait until assignPromise is paused inside agents.list() (right before propagateOwnerToWorkspaceAgents updates token)
      while (!releaseAssignAgentsList) {
        await new Promise((r) => setTimeout(r, 0));
      }

      // Release open refresh first, then assign agents.list in the SAME turn:
      // tick 1: open finishes resolveAgentEffectiveOwner and queues alice microtask (token T1)
      // tick 2: assign runs propagateOwnerToWorkspaceAgents and deletes/replaces token (T2) BEFORE T1 runs
      // tick 3: T1 runs and sees invalidated token -> MUST NOT write alice
      const resolveOpen = releaseOpenRefresh as () => void;
      const resolveAssign = releaseAssignAgentsList as () => void;
      resolveOpen();
      resolveAssign();

      await Promise.all([openPromise, assignPromise]);
      await Promise.resolve();
      await Promise.resolve();

      expect(raceWrites).not.toContain("alice");
      expect(raceWrites).toEqual([targetMemberId]);
      if (targetMemberId === null) {
        expect(agRace.get(agId)?.metadata[TEAM_COLLAB_OWNER_META_KEY]).toBeUndefined();
      } else {
        expect(agRace.get(agId)?.metadata[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({
          id: "bob",
          kind: "member",
        });
      }
    }

    // --- Part 3: Rejected stale in-flight alice writeback MUST NOT delete newer bob token ---
    const wsRej = new Map<string, FakeWorkspaceState>([
      [
        "wks_reject_race",
        {
          id: "wks_reject_race",
          cwd: worktreeDir,
          metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceOwner },
        },
      ],
    ]);
    const agRej = new Map<string, FakeAgentState>([
      [
        "ag_reject_race",
        {
          id: "ag_reject_race",
          workspaceId: "wks_reject_race",
          cwd: worktreeDir,
          metadata: {},
          permissionResponses: [],
        },
      ],
    ]);

    const rejectWrites: Array<string | null> = [];
    const pendingAliceRejects: Array<(err: Error) => void> = [];
    const baseRejCtx = createFakeHookContext(wsRej, agRej);
    const rejCtx: PluginHookContext = {
      signal: baseRejCtx.signal,
      paseo: {
        ...baseRejCtx.paseo,
        agents: {
          ...baseRejCtx.paseo.agents,
          ref: (idOrObj: string | { id: string }) => {
            const id = typeof idOrObj === "string" ? idOrObj : idOrObj.id;
            const orig = baseRejCtx.paseo.agents.ref(id);
            return {
              ...orig,
              setMetadata: (patch: Record<string, unknown>) => {
                const next = patch[TEAM_COLLAB_OWNER_META_KEY] as WorkspaceOwnerMetadata | null;
                rejectWrites.push(next ? next.id : null);
                if (next?.id === "alice") {
                  return new Promise<void>((_resolve, reject) => {
                    pendingAliceRejects.push(reject);
                  });
                }
                return orig.setMetadata(patch as Parameters<typeof orig.setMetadata>[0]);
              },
            };
          },
        },
      } as unknown as PluginHookContext["paseo"],
    };

    await guard.handleAgentOpenBefore(
      {
        request: {
          ...rebindOpenReq,
          agentId: "ag_reject_race",
          workspaceId: "wks_reject_race",
        },
      },
      rejCtx,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(pendingAliceRejects).toHaveLength(1);
    expect(rejectWrites).toEqual(["alice"]);

    // Switch workspace owner to bob -> assigns newer token T2 and writes bob
    await guard.assignWorkspaceOwner(
      { workspaceId: "wks_reject_race", memberId: "bob", actorMemberId: "alice" },
      rejCtx.paseo,
    );
    expect(rejectWrites).toEqual(["alice", "bob"]);

    // Now stale alice writeback rejects -> must NOT delete bob's token T2
    pendingAliceRejects.shift()?.(new Error("Stale alice writeback failed"));
    await Promise.resolve();
    await Promise.resolve();

    // Subsequent open with empty request.metadata must still see bob's valid token and NOT trigger duplicate writeback
    await guard.handleAgentOpenBefore(
      {
        request: {
          ...rebindOpenReq,
          agentId: "ag_reject_race",
          workspaceId: "wks_reject_race",
          metadata: {},
        },
      },
      rejCtx,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(rejectWrites).toEqual(["alice", "bob"]);
  });

  it("inherits team-collab.owner from parent/caller agent at workspace.create.before and agent.create.before with strict precedence and zero post-open setMetadata/reload", async () => {
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });

    const aliceOwner: WorkspaceOwnerMetadata = {
      id: "alice",
      name: "Alice Chen",
      email: "alice@corp.local",
      kind: "member",
      assignedAt: "2026-12-01T00:00:00.000Z",
    };
    store.upsertMember({ id: "bob", name: "Bob Li", email: "bob@corp.local", enabled: true }, {});
    const bobOwner: WorkspaceOwnerMetadata = {
      id: "bob",
      name: "Bob Li",
      email: "bob@corp.local",
      kind: "member",
      assignedAt: "2026-12-01T00:00:00.000Z",
    };

    const childWorktreeDir = path.join(tempRoot, "wt-child-handoff");
    git(mainRepoDir, ["worktree", "add", "-b", "feat/child-handoff", childWorktreeDir]);

    const localWorkspaces = new Map<string, FakeWorkspaceState>([
      [
        "wks_parent",
        {
          id: "wks_parent",
          cwd: worktreeDir,
          metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceOwner },
        },
      ],
      [
        "wks_bob_target",
        {
          id: "wks_bob_target",
          cwd: childWorktreeDir,
          metadata: { [TEAM_COLLAB_OWNER_META_KEY]: bobOwner },
        },
      ],
    ]);
    const localAgents = new Map<string, FakeAgentState>([
      [
        "ag_parent",
        {
          id: "ag_parent",
          workspaceId: "wks_parent",
          cwd: worktreeDir,
          metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceOwner },
          permissionResponses: [],
        },
      ],
      [
        "ag_parent_ws_only",
        {
          id: "ag_parent_ws_only",
          workspaceId: "wks_parent",
          cwd: worktreeDir,
          metadata: {},
          permissionResponses: [],
        },
      ],
    ]);

    const setMetadataCalls: string[] = [];
    const baseCtx = createFakeHookContext(localWorkspaces, localAgents);
    const wrappedPaseo = {
      ...baseCtx.paseo,
      agents: {
        ...baseCtx.paseo.agents,
        ref: (idOrObj: string | { id: string }) => {
          const id = typeof idOrObj === "string" ? idOrObj : idOrObj.id;
          const orig = baseCtx.paseo.agents.ref(id);
          return {
            ...orig,
            setMetadata: async (patch: Record<string, unknown>) => {
              setMetadataCalls.push(id);
              return orig.setMetadata(patch as Parameters<typeof orig.setMetadata>[0]);
            },
          };
        },
      },
    } as unknown as PluginHookContext["paseo"];
    const ctx: PluginHookContext = { signal: baseCtx.signal, paseo: wrappedPaseo };

    // 1. workspace.create.before with callerAgentId + embedded agent inherits parent's owner onto BOTH workspace and embedded agent
    const wsCreateRes = await guard.handleWorkspaceCreateBefore(
      {
        request: {
          callerAgentId: "ag_parent",
          source: { kind: "worktree", cwd: mainRepoDir, action: "branch-off" },
          agent: {
            config: { provider: "antigravity", cwd: mainRepoDir },
            labels: { "paseo.parent-agent-id": "ag_parent" },
          },
        },
      },
      ctx,
    );
    expect(wsCreateRes?.metadata?.[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({
      id: "alice",
      kind: "member",
    });
    expect(wsCreateRes?.agent?.metadata?.[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({
      id: "alice",
      kind: "member",
    });

    // 2. workspace.create.before with parent whose owner only lives on parent's workspace
    const wsFromWsParent = await guard.handleWorkspaceCreateBefore(
      {
        request: {
          source: { kind: "worktree", cwd: mainRepoDir, action: "branch-off" },
          agent: {
            config: { provider: "antigravity", cwd: mainRepoDir },
            labels: {},
            callerAgentId: "ag_parent_ws_only",
          },
        },
      },
      ctx,
    );
    expect(wsFromWsParent?.metadata?.[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({
      id: "alice",
      kind: "member",
    });

    // 3. agent.create.before precedence: parent agent (alice) > target workspace (bob)
    const childOverTarget = await guard.handleAgentCreateBefore(
      {
        request: {
          config: { provider: "antigravity", cwd: childWorktreeDir },
          workspaceId: "wks_bob_target",
          labels: { "paseo.parent-agent-id": "ag_parent" },
          metadata: {},
        } as PluginHookRequests["agent.create.before"],
      },
      ctx,
    );
    expect(childOverTarget?.metadata?.[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({
      id: "alice",
      kind: "member",
    });

    // 4. agent.create.before via callerAgentId in an unclaimed/new worktree + subsequent open emits NO setMetadata or reload
    const unclaimedWt = path.join(tempRoot, "wt-unclaimed-child");
    git(mainRepoDir, ["worktree", "add", "-b", "feat/unclaimed-child", unclaimedWt]);
    const childCreated = await guard.handleAgentCreateBefore(
      {
        request: {
          config: { provider: "antigravity", cwd: unclaimedWt },
          workspaceId: null,
          callerAgentId: "ag_parent",
          metadata: {},
        } as PluginHookRequests["agent.create.before"],
      },
      ctx,
    );
    expect(childCreated?.metadata?.[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({
      id: "alice",
      kind: "member",
    });

    localAgents.set("ag_child_handoff", {
      id: "ag_child_handoff",
      workspaceId: null,
      cwd: unclaimedWt,
      metadata: childCreated?.metadata ?? {},
      reloadCount: 0,
      permissionResponses: [],
    });

    const openChildRes = await guard.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_child_handoff",
          workspaceId: null,
          provider: "antigravity",
          cwd: unclaimedWt,
          reason: "create",
          purpose: "interactive",
          title: "Child handoff",
          background: false,
          labels: { "paseo.parent-agent-id": "ag_parent" },
          metadata: (childCreated?.metadata ?? {}) as PluginSessionOpenRequest["metadata"],
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      ctx,
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(openChildRes?.env.TEAM_COLLAB_OWNER_ID).toBe("alice");
    expect(openChildRes?.appendSystemPrompt ?? []).toHaveLength(0);
    expect(setMetadataCalls).toHaveLength(0);
    expect(localAgents.get("ag_child_handoff")?.reloadCount).toBe(0);

    // Permission check on child must also allow git commit without blocking
    await guard.handleAgentPermissionBefore(
      {
        agent: {
          id: "ag_child_handoff",
          workspaceId: null,
          parentAgentId: "ag_parent",
          provider: "antigravity",
          cwd: unclaimedWt,
          title: "Child handoff",
          background: false,
          metadata: (childCreated?.metadata ?? {}) as PluginHookAgent["metadata"],
        },
        request: {
          id: "perm_child_commit",
          provider: "antigravity",
          name: "Bash",
          kind: "tool",
          input: { command: "git commit -m 'child commit'" },
        },
      },
      ctx,
    );
    expect(localAgents.get("ag_child_handoff")?.permissionResponses).toHaveLength(0);

    // 5. Explicit owner on request overrides parent agent owner
    const explicitOverride = await guard.handleAgentCreateBefore(
      {
        request: {
          config: { provider: "antigravity", cwd: unclaimedWt },
          workspaceId: null,
          callerAgentId: "ag_parent",
          metadata: { [TEAM_COLLAB_OWNER_META_KEY]: bobOwner },
        } as PluginHookRequests["agent.create.before"],
      },
      ctx,
    );
    expect(explicitOverride).toBeUndefined();

    // 6. workspaceId lookup on agent.create.before when config.cwd is absent/unmatched
    const viaWorkspaceIdOnly = await guard.handleAgentCreateBefore(
      {
        request: {
          config: { provider: "antigravity", cwd: path.join(tempRoot, "nonexistent-subpath") },
          workspaceId: "wks_bob_target",
          metadata: {},
        },
      },
      ctx,
    );
    expect(viaWorkspaceIdOnly?.metadata?.[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({
      id: "bob",
      kind: "member",
    });
  });

  it("skips metadata writeback for background/history agents and prunes missing/not-found agents without retry or reload", async () => {
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });

    const aliceOwner: WorkspaceOwnerMetadata = {
      id: "alice",
      name: "Alice Chen",
      email: "alice@corp.local",
      kind: "member",
      assignedAt: "2026-12-01T00:00:00.000Z",
    };

    const localWorkspaces = new Map<string, FakeWorkspaceState>([
      [
        "wks_owned",
        {
          id: "wks_owned",
          cwd: worktreeDir,
          metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceOwner },
        },
      ],
    ]);
    const localAgents = new Map<string, FakeAgentState>([
      [
        "ag_bg_helper",
        {
          id: "ag_bg_helper",
          workspaceId: "wks_owned",
          cwd: worktreeDir,
          background: true,
          metadata: {},
          reloadCount: 0,
          permissionResponses: [],
        },
      ],
      [
        "ag_unclaimed_existing",
        {
          id: "ag_unclaimed_existing",
          workspaceId: "wks_owned",
          cwd: worktreeDir,
          status: "idle",
          metadata: {},
          reloadCount: 0,
          permissionResponses: [],
        },
      ],
    ]);

    const setMetadataCalls: string[] = [];
    const reloadCalls: string[] = [];
    const notFoundIds = new Set<string>(["ag_ephemeral_missing", "ag_stale_race"]);

    const baseCtx = createFakeHookContext(localWorkspaces, localAgents);
    const wrappedPaseo = {
      ...baseCtx.paseo,
      agents: {
        ...baseCtx.paseo.agents,
        list: async () => {
          const baseList = await baseCtx.paseo.agents.list();
          return {
            ...baseList,
            entries: [
              ...baseList.entries,
              {
                agent: {
                  id: "ag_internal_helper",
                  workspaceId: "wks_owned",
                  cwd: worktreeDir,
                  status: "idle",
                  internal: true,
                  labels: {},
                  metadata: {},
                },
              },
              {
                agent: {
                  id: "ag_stale_race",
                  workspaceId: "wks_owned",
                  cwd: worktreeDir,
                  status: "idle",
                  labels: {},
                  metadata: {},
                },
              },
            ],
          };
        },
        ref: (idOrObj: string | { id: string }) => {
          const id = typeof idOrObj === "string" ? idOrObj : idOrObj.id;
          const orig = baseCtx.paseo.agents.ref(id);
          return {
            ...orig,
            reload: async () => {
              reloadCalls.push(id);
              return orig.reload();
            },
            setMetadata: async (patch: Record<string, unknown>) => {
              setMetadataCalls.push(id);
              if (notFoundIds.has(id)) {
                throw new Error(`Agent not found: ${id}`);
              }
              return orig.setMetadata(patch as Parameters<typeof orig.setMetadata>[0]);
            },
          };
        },
      },
    } as unknown as PluginHookContext["paseo"];
    const ctx: PluginHookContext = { signal: baseCtx.signal, paseo: wrappedPaseo };

    // 1. Background helper open -> injects owner env, but MUST NOT call setMetadata
    const bgOpen = await guard.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_bg_helper",
          workspaceId: "wks_owned",
          provider: "antigravity",
          cwd: worktreeDir,
          reason: "create",
          purpose: "interactive",
          title: "BranchName",
          background: true,
          labels: {},
          metadata: {},
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      ctx,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(bgOpen?.env.TEAM_COLLAB_OWNER_ID).toBe("alice");
    expect(setMetadataCalls).toEqual([]);

    // 2. History open -> MUST NOT call setMetadata
    await guard.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_ephemeral_missing",
          workspaceId: "wks_owned",
          provider: "antigravity",
          cwd: worktreeDir,
          reason: "resume",
          purpose: "history",
          title: "History view",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: { PATH: "/usr/bin:/bin" },
          mcpServers: {},
        },
      },
      ctx,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(setMetadataCalls).toEqual([]);

    // 3. Interactive open on missing agent fails once with Agent not found -> pruned, NEVER retried on subsequent open
    const interactiveMissingReq: PluginSessionOpenRequest = {
      agentId: "ag_ephemeral_missing",
      workspaceId: "wks_owned",
      provider: "antigravity",
      cwd: worktreeDir,
      reason: "create",
      purpose: "interactive",
      title: "Ephemeral",
      background: false,
      labels: {},
      metadata: {},
      tools: [],
      env: { PATH: "/usr/bin:/bin" },
      mcpServers: {},
    };
    await guard.handleAgentOpenBefore({ request: interactiveMissingReq }, ctx);
    await Promise.resolve();
    await Promise.resolve();
    expect(setMetadataCalls).toEqual(["ag_ephemeral_missing"]);

    await guard.handleAgentOpenBefore({ request: interactiveMissingReq }, ctx);
    await Promise.resolve();
    await Promise.resolve();
    expect(setMetadataCalls).toEqual(["ag_ephemeral_missing"]);

    // 4. propagateOwnerToWorkspaceAgents skips internal agents, catches Agent not found on ag_stale_race, skips reload on it, and prunes future retries
    setMetadataCalls.length = 0;
    reloadCalls.length = 0;
    await guard.assignWorkspaceOwner({ workspaceId: "wks_owned", memberId: "alice" }, ctx.paseo);
    expect(setMetadataCalls).not.toContain("ag_internal_helper");
    expect(setMetadataCalls).toEqual(["ag_unclaimed_existing", "ag_stale_race"]);
    expect(reloadCalls).toEqual(["ag_unclaimed_existing"]);

    // Subsequent reassignment MUST NOT touch ag_stale_race or ag_internal_helper
    setMetadataCalls.length = 0;
    reloadCalls.length = 0;
    await guard.assignWorkspaceOwner(
      { workspaceId: "wks_owned", memberId: null, actorMemberId: "alice" },
      ctx.paseo,
    );
    expect(setMetadataCalls).toEqual(["ag_unclaimed_existing"]);
    expect(reloadCalls).toEqual(["ag_unclaimed_existing"]);

    // Verify goneAgentIds clears when an agent ID is explicitly re-created via agent.create.before
    notFoundIds.delete("ag_ephemeral_missing");
    localAgents.set("ag_ephemeral_missing", {
      id: "ag_ephemeral_missing",
      workspaceId: "wks_owned",
      cwd: worktreeDir,
      status: "idle",
      metadata: {},
      reloadCount: 0,
      permissionResponses: [],
    });
    await guard.handleAgentCreateBefore(
      {
        request: {
          agentId: "ag_ephemeral_missing",
          config: { provider: "antigravity", cwd: worktreeDir },
          workspaceId: "wks_owned",
          metadata: {},
        } as PluginHookRequests["agent.create.before"],
      },
      ctx,
    );
    setMetadataCalls.length = 0;
    await guard.handleAgentOpenBefore({ request: interactiveMissingReq }, ctx);
    await Promise.resolve();
    await Promise.resolve();
    expect(setMetadataCalls).toEqual(["ag_ephemeral_missing"]);

    // 5. internal: true open request -> MUST NOT call setMetadata
    setMetadataCalls.length = 0;
    await guard.handleAgentOpenBefore(
      {
        request: {
          ...interactiveMissingReq,
          agentId: "ag_internal_open",
          internal: true,
        } as PluginSessionOpenRequest,
      },
      ctx,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(setMetadataCalls).toEqual([]);
  });

  it("negative-caches unknown cwds and coalesces concurrent lookup misses without blocking on label sync", async () => {
    const unknownCwd = path.join(tempRoot, "unmanaged-external-dir");
    fs.mkdirSync(unknownCwd, { recursive: true });
    let listCallCount = 0;

    const workspaces = new Map<string, FakeWorkspaceState>();
    const agents = new Map<string, FakeAgentState>();
    const ctx = createFakeHookContext(workspaces, agents);
    const originalList = ctx.paseo.workspaces.list;
    ctx.paseo.workspaces.list = ((...args: Parameters<typeof originalList>) => {
      listCallCount += 1;
      return originalList(...args);
    }) as typeof ctx.paseo.workspaces.list;

    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator: new GitConfigurator({ secretStore: store }),
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 90,
      }),
      getSettingsMembers: () => [],
    });

    await Promise.all([
      guard.resolveAgentEffectiveOwner({ id: "ag_ext_1", cwd: unknownCwd }, ctx.paseo),
      guard.resolveAgentEffectiveOwner({ id: "ag_ext_2", cwd: unknownCwd }, ctx.paseo),
    ]);
    expect(listCallCount).toBe(1);

    // Subsequent miss within negative TTL hits cache without calling workspaces.list()
    await guard.resolveAgentEffectiveOwner({ id: "ag_ext_3", cwd: unknownCwd }, ctx.paseo);
    expect(listCallCount).toBe(1);
  });

  it("propagates refresh errors instead of masking them as Workspace not found", async () => {
    const workspaces = new Map<string, FakeWorkspaceState>();
    const agents = new Map<string, FakeAgentState>();
    const ctx = createFakeHookContext(workspaces, agents);
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator: new GitConfigurator({ secretStore: store }),
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 90,
      }),
      getSettingsMembers: () => [],
    });

    const underlying = new Error("bridge timeout");
    const origRef = ctx.paseo.workspaces.ref;
    ctx.paseo.workspaces.ref = ((id: string) => {
      if (id === "wks_refresh_err") {
        return {
          ...origRef(id),
          current: () => null,
          refresh: async () => {
            throw underlying;
          },
        };
      }
      if (id === "wks_missing") {
        return {
          ...origRef(id),
          current: () => null,
          refresh: async () => null,
        };
      }
      return origRef(id);
    }) as typeof ctx.paseo.workspaces.ref;

    await expect(
      guard.assignWorkspaceOwner({ workspaceId: "wks_refresh_err", memberId: null }, ctx.paseo),
    ).rejects.toMatchObject({
      message: "Failed to inspect workspace wks_refresh_err: bridge timeout",
      cause: underlying,
    });
    await expect(
      guard.unlockWorkspaceMigrationUnlocked({ workspaceId: "wks_refresh_err" }, ctx.paseo),
    ).rejects.toThrow("Failed to inspect workspace wks_refresh_err: bridge timeout");
    await expect(
      guard.assignWorkspaceOwner({ workspaceId: "wks_missing", memberId: null }, ctx.paseo),
    ).rejects.toThrow("Workspace not found: wks_missing");
  });

  it("rejects ANSI-C undecodable escape evasions on gt/tea inside a claimed Gitea worktree", async () => {
    store.upsertMember({
      id: "alice",
      name: "Alice Chen",
      email: "alice@corp.local",
      hubUserId: 42,
      enabled: true,
    });
    const repoDir = path.join(tempRoot, "gitea-ansi-repo");
    const wtDir = path.join(tempRoot, "gitea-ansi-wt");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Alice Chen"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "alice@corp.local"], { cwd: repoDir });
    execFileSync("git", ["remote", "add", "origin", "https://git.ezcloud.cc/acme/ansi-guard.git"], {
      cwd: repoDir,
    });
    fs.writeFileSync(path.join(repoDir, "README.md"), "# ansi\n");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
    execFileSync("git", ["worktree", "add", "-b", "feat/ansi", wtDir], { cwd: repoDir });

    const workspaces = new Map<string, FakeWorkspaceState>([
      [
        "wks_gitea_ansi",
        {
          id: "wks_gitea_ansi",
          cwd: wtDir,
          labels: ["@alice"],
          metadata: {
            [TEAM_COLLAB_OWNER_META_KEY]: {
              kind: "member",
              id: "alice",
              name: "Alice Chen",
              email: "alice@corp.local",
              assignedAt: "2026-12-28T00:00:00.000Z",
            },
          },
        },
      ],
    ]);
    const agents = new Map<string, FakeAgentState>([
      [
        "ag_gitea_ansi",
        {
          id: "ag_gitea_ansi",
          workspaceId: "wks_gitea_ansi",
          cwd: wtDir,
          labels: {},
          metadata: {},
          permissionResponses: [],
        },
      ],
    ]);
    const ctx = createFakeHookContext(workspaces, agents);
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [
        {
          id: "alice",
          name: "Alice",
          email: "alice@corp.local",
          teams: ["core"],
          hubUserId: 42,
          enabled: true,
        },
      ],
    });

    for (const cmd of ["gt $'\\xZZ' pr list", "tea $'\\160r' list"]) {
      const decision = await guard.handleAgentPermissionBefore(
        {
          agent: {
            id: "ag_gitea_ansi",
            workspaceId: "wks_gitea_ansi",
            cwd: wtDir,
            title: "ansi test",
            metadata: {},
          } as never,
          request: {
            id: `req-${cmd}`,
            kind: "shell",
            name: "bash",
            detail: { type: "shell", command: cmd },
          } as never,
        },
        ctx as never,
        { blockingDecision: true },
      );
      expect(decision?.type, `expected deny for: ${cmd}`).toBe("deny");
      expect(decision?.message, `expected ansi-c reason for: ${cmd}`).toContain(
        "ansi-c/locale escape",
      );
    }
  });
});
