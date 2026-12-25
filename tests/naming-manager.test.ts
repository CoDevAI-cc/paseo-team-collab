// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHookContext, PluginHooks, PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { NamingManager } from "../server/naming-manager.js";
import {
  cloneDefaultHostNamingSettings,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  parseEntityNamingMetadata,
  resolveEffectiveAgentTitle,
  TEAM_COLLAB_INTERNAL_META_KEY,
  TEAM_COLLAB_INTERNAL_NAMING_VALUE,
  TEAM_COLLAB_NAMING_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  teamCollabNamingApplyWorkspaceRpc,
  teamCollabNamingLockWorkspaceRpc,
  teamCollabNamingStatusRpc,
  teamCollabSettings,
  teamCollabUsageQueryRpc,
  type HostNamingSettings,
  type TeamCollabSettings,
  type TeamMemberProfile,
} from "../shared/contracts.js";

interface FakeWs {
  id: string;
  projectId: string;
  projectDisplayName: string;
  projectRootPath: string;
  workspaceDirectory: string;
  name: string;
  title: string | null;
  archivingAt: string | null;
  labels: string[];
  metadata: Record<string, unknown>;
  gitRuntime?: { currentBranch: string | null } | null;
  githubRuntime?: { pullRequest?: { number?: number; title: string; url: string } | null } | null;
}

interface FakeAgent {
  id: string;
  workspaceId: string | null;
  parentAgentId: string | null;
  provider: string;
  cwd: string;
  title: string | null;
  background: boolean;
  archivedAt: string | null;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
  timelineEntries?: unknown[];
}

function createMockPaseo(options?: {
  sdkSupportsAgentSetTitle?: boolean;
  workspaceAgentsCreate?: boolean;
  simulateTransientWorkspace?: boolean;
  projects?: Array<{
    projectId: string;
    projectDisplayName: string;
    projectRootPath: string;
    projectKind: "git" | "non_git" | "directory";
  }>;
  llmResponder?: (opts: {
    prompt?: string;
    outputSchema?: Record<string, unknown>;
    provider?: string;
    cwd?: string;
  }) => Promise<{
    status: "idle" | "error" | "timeout";
    lastMessage: string | null;
    error?: string | null;
  }>;
  daemonProviders?: Array<{ provider: string; model?: string; thinkingOptionId?: string }>;
}) {
  const workspaces = new Map<string, FakeWs>();
  const agents = new Map<string, FakeAgent>();
  const createdBgAgents: Array<Record<string, unknown>> = [];
  const createdWsAgents: Array<{ workspaceId: string; opts: Record<string, unknown> }> = [];
  const archivedAgentIds: string[] = [];
  const archivedWorkspaceIds: string[] = [];
  const archivedWorkspaceCalls: Array<{ id: string; options?: unknown }> = [];
  const agentSdkSetTitleCalls: Array<{ agentId: string; title: string }> = [];
  const projectList = options?.projects ?? [
    {
      projectId: "proj_1",
      projectDisplayName: "acme/storefront",
      projectRootPath: "/srv/acme/storefront",
      projectKind: "git" as const,
    },
  ];

  const buildAgentHandle = (opts: Record<string, unknown>, id: string, wsId: string | null) => {
    let archivedAt: string | null = null;
    return {
      id,
      workspaceId: wsId,
      get archivedAt() {
        return archivedAt;
      },
      refresh: async () => {
        const ag = agents.get(id);
        return ag ? { agent: ag, project: null } : null;
      },
      archive: async () => {
        archivedAt = "2026-12-04T00:00:00.000Z";
        archivedAgentIds.push(id);
        const ag = agents.get(id);
        if (ag) ag.archivedAt = archivedAt;
        return { archivedAt };
      },
      waitForFinish: async () => {
        const response = options?.llmResponder
          ? await options.llmResponder({
              prompt: opts.prompt as string | undefined,
              outputSchema: opts.outputSchema as Record<string, unknown> | undefined,
              provider: (opts.config as { provider?: string } | undefined)?.provider,
              cwd: opts.cwd as string | undefined,
            })
          : {
              status: "idle" as const,
              lastMessage: JSON.stringify({
                action: "修复 OAuth 回调超时",
                module: "Auth",
                type: "修复",
              }),
              error: null,
            };
        return {
          status: response.status,
          final: null,
          error: response.error ?? null,
          lastMessage: response.lastMessage,
        };
      },
    };
  };

  const paseo = {
    config: {
      get: async () => ({
        requestId: "req_cfg",
        config: {
          metadataGeneration: {
            providers: options?.daemonProviders ?? [
              { provider: "gemini", model: "gemini-4-hydrogen" },
            ],
          },
        },
      }),
    },
    providers: {
      snapshot: async () => ({
        entries: [
          {
            provider: "gemini",
            label: "Gemini",
            models: [{ id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" }],
          },
          {
            provider: "codex",
            label: "Codex",
            models: [{ id: "gpt-5.4-mini", label: "GPT-5.4 Mini" }],
          },
        ],
      }),
    },
    projects: {
      list: async () => ({
        requestId: "req_proj",
        projects: projectList,
      }),
    },
    workspaces: {
      list: async () => ({
        entries: Array.from(workspaces.values()),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      archive: async (id: string, opts?: unknown) => {
        archivedWorkspaceIds.push(id);
        archivedWorkspaceCalls.push({ id, options: opts });
        const ws = workspaces.get(id);
        if (ws) ws.archivingAt = "2026-12-04T00:00:00.000Z";
        return {
          requestId: "req_arch_ws",
          workspaceId: id,
          archivedAt: "2026-12-04T00:00:00.000Z",
          error: null,
        };
      },
      ref: (id: string) => ({
        id,
        current: () => workspaces.get(id) ?? null,
        refresh: async () => workspaces.get(id) ?? null,
        setTitle: async (title: string | null) => {
          const ws = workspaces.get(id);
          if (!ws) throw new Error(`Workspace ${id} not found`);
          ws.title = title;
          return { title };
        },
        setMetadata: async (patch: Record<string, unknown>) => {
          const ws = workspaces.get(id);
          if (!ws) throw new Error(`Workspace ${id} not found`);
          for (const [k, v] of Object.entries(patch)) {
            if (v === null) delete ws.metadata[k];
            else ws.metadata[k] = v;
          }
        },
        setLabel: async (label: string, opts: { assigned: boolean }) => {
          const ws = workspaces.get(id);
          if (!ws) return { labels: [] };
          const set = new Set(ws.labels);
          if (opts.assigned) set.add(label);
          else set.delete(label);
          ws.labels = Array.from(set);
          return { labels: ws.labels };
        },
        archive: async (opts?: unknown) => {
          archivedWorkspaceIds.push(id);
          archivedWorkspaceCalls.push({ id, options: opts });
          const ws = workspaces.get(id);
          if (ws) ws.archivingAt = "2026-12-04T00:00:00.000Z";
          return {
            requestId: "req_arch_ws",
            workspaceId: id,
            archivedAt: "2026-12-04T00:00:00.000Z",
            error: null,
          };
        },
        ...(options?.workspaceAgentsCreate
          ? {
              agents: {
                create: async (opts: Record<string, unknown>) => {
                  const ws = workspaces.get(id);
                  if (!ws?.workspaceDirectory) {
                    throw new Error(`Workspace ${id} has no available directory`);
                  }
                  createdWsAgents.push({ workspaceId: id, opts });
                  const agentId =
                    (opts.agentId as string | undefined) ?? `ws_bg_${createdWsAgents.length}`;
                  agents.set(agentId, {
                    id: agentId,
                    workspaceId: id,
                    parentAgentId: null,
                    provider:
                      (opts.config as { provider?: string } | undefined)?.provider ?? "gemini",
                    cwd: ws.workspaceDirectory,
                    title: null,
                    background: true,
                    archivedAt: null,
                    labels: (opts.labels as Record<string, string>) ?? {},
                    metadata: (opts.metadata as Record<string, unknown>) ?? {},
                  });
                  return buildAgentHandle(opts, agentId, id);
                },
              },
            }
          : {}),
      }),
    },
    agents: {
      list: async () => ({
        entries: Array.from(agents.values()).map((agent) => ({ agent })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      create: async (opts: Record<string, unknown>) => {
        createdBgAgents.push(opts);
        const id = (opts.agentId as string | undefined) ?? `bg_${createdBgAgents.length}`;
        const transientWsId = options?.simulateTransientWorkspace
          ? `bg_ws_${createdBgAgents.length}`
          : null;
        if (transientWsId) {
          workspaces.set(transientWsId, {
            id: transientWsId,
            projectId: "proj_leaked",
            projectDisplayName: String(opts.cwd ?? ""),
            projectRootPath: String(opts.cwd ?? ""),
            workspaceDirectory: String(opts.cwd ?? ""),
            name: String(opts.prompt ?? "").slice(0, 60),
            title: String(opts.prompt ?? "").slice(0, 60),
            archivingAt: null,
            labels: [],
            metadata: {},
          });
        }
        agents.set(id, {
          id,
          workspaceId: transientWsId,
          parentAgentId: null,
          provider: (opts.config as { provider?: string } | undefined)?.provider ?? "gemini",
          cwd: String(opts.cwd ?? ""),
          title: null,
          background: Boolean(opts.background),
          archivedAt: null,
          labels: (opts.labels as Record<string, string>) ?? {},
          metadata: (opts.metadata as Record<string, unknown>) ?? {},
        });
        return buildAgentHandle(opts, id, transientWsId);
      },
      ref: (id: string) => {
        const base = {
          id,
          current: () => agents.get(id) ?? null,
          refresh: async () => {
            const ag = agents.get(id);
            return ag ? { agent: ag, project: { projectId: "proj_1" } } : null;
          },
          archive: async () => {
            archivedAgentIds.push(id);
            const ag = agents.get(id);
            if (ag) ag.archivedAt = "2026-12-04T00:00:00.000Z";
            return { archivedAt: "2026-12-04T00:00:00.000Z" };
          },
          setMetadata: async (patch: Record<string, unknown>) => {
            const ag = agents.get(id);
            if (!ag) return;
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete ag.metadata[k];
              else ag.metadata[k] = v;
            }
          },
          timeline: {
            refetch: async () => ({
              entries: agents.get(id)?.timelineEntries ?? [],
            }),
          },
          reload: async () => null,
        };
        if (options?.sdkSupportsAgentSetTitle) {
          return {
            ...base,
            setTitle: async (title: string) => {
              const ag = agents.get(id);
              if (ag) ag.title = title;
              agentSdkSetTitleCalls.push({ agentId: id, title });
              return { title };
            },
          };
        }
        return base;
      },
    },
  };

  return {
    paseo: paseo as unknown as PluginHookContext["paseo"],
    workspaces,
    agents,
    createdBgAgents,
    createdWsAgents,
    archivedAgentIds,
    archivedWorkspaceIds,
    archivedWorkspaceCalls,
    agentSdkSetTitleCalls,
  };
}

describe("NamingManager & server naming integration", () => {
  it("skips LLM for deterministic templates and invokes background agent for semantic slots", async () => {
    const settings: HostNamingSettings = cloneDefaultHostNamingSettings();
    settings.enabled = true;
    settings.workspace.template = "[{owner}] {project} ({branch})";

    const roster: TeamMemberProfile[] = [
      {
        id: "alice",
        name: "Alice Chen",
        email: "alice@acme.example",
        teams: ["fe"],
        enabled: true,
      },
    ];
    const mock = createMockPaseo();
    const manager = new NamingManager({
      getNamingSettings: () => settings,
      getRoster: () => roster,
      runWorkspaceMutation: async (_id, fn) => fn(),
      cliLocator: () => null,
      raceGuardProbeDelaysMs: [],
    });

    // 1. Deterministic workspace creation: synchronous title with zero LLM calls
    const beforeRes = manager.handleWorkspaceCreateBefore(
      {
        request: {
          source: {
            kind: "worktree",
            cwd: "/srv/acme/storefront",
            projectId: "proj_1",
            action: "branch-off",
            branchName: "feat/apple-pay",
          },
          metadata: {
            [TEAM_COLLAB_OWNER_META_KEY]: {
              id: "alice",
              name: "Alice Chen",
              email: "alice@acme.example",
              kind: "member",
              assignedAt: "2026-12-02T00:00:00.000Z",
            },
          },
        } as PluginHooks["workspace.create.before"]["request"],
      },
      { paseo: mock.paseo, signal: new AbortController().signal },
    );

    expect(beforeRes?.title).toBe("[Alice Chen] storefront (feat/apple-pay)");
    expect(mock.createdBgAgents).toHaveLength(0);

    // 2. Semantic workspace naming via applyWorkspaceNaming invokes background + autoArchive agent
    settings.workspace.template = "[{owner}] {action}";
    mock.workspaces.set("ws_1", {
      id: "ws_1",
      projectId: "proj_1",
      projectDisplayName: "acme/storefront",
      projectRootPath: "/srv/acme/storefront",
      workspaceDirectory: "/srv/acme/storefront/.wt",
      name: "wt-1",
      title: "New workspace",
      archivingAt: null,
      labels: [],
      metadata: {
        [TEAM_COLLAB_OWNER_META_KEY]: {
          id: "alice",
          name: "Alice Chen",
          email: "alice@acme.example",
          kind: "member",
          assignedAt: "2026-12-02T00:00:00.000Z",
        },
      },
      gitRuntime: { currentBranch: "fix/oauth-timeout" },
    });

    const applied = await manager.applyWorkspaceNaming("ws_1", mock.paseo, {
      prompt: "Fix OAuth callback timeout",
    });

    expect(applied.applied).toBe(true);
    expect(applied.title).toBe("[Alice Chen] 修复 OAuth 回调超时");
    expect(mock.createdBgAgents).toHaveLength(1);
    expect(mock.createdBgAgents[0]).toMatchObject({
      background: true,
      autoArchive: true,
      labels: { [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_NAMING_VALUE },
      metadata: { [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_NAMING_VALUE },
    });
    expect(mock.createdBgAgents[0]?.outputSchema).toBeTruthy();
    expect(mock.workspaces.get("ws_1")?.title).toBe("[Alice Chen] 修复 OAuth 回调超时");

    manager.dispose();
  });

  it("respects manual lock, guards 45s native race overwrites, and detects external renames later", async () => {
    vi.useFakeTimers();
    try {
      const settings = cloneDefaultHostNamingSettings();
      settings.enabled = true;
      settings.workspace.template = "[{owner}] {action}";

      const mock = createMockPaseo();
      const manager = new NamingManager({
        getNamingSettings: () => settings,
        getRoster: () => [
          { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["fe"], enabled: true },
          { id: "bob", name: "Bob", email: "bob@acme.example", teams: ["be"], enabled: true },
        ],
        runWorkspaceMutation: async (_id, fn) => fn(),
        cliLocator: () => null,
        now: () => Date.now(),
        raceGuardWindowMs: 45_000,
        raceGuardProbeDelaysMs: [4_000, 12_000],
      });

      // Explicit title on create -> locked immediately
      const explicitRes = manager.handleWorkspaceCreateBefore(
        {
          request: {
            title: "My Custom Workspace",
            source: { kind: "directory", path: "/srv/acme/storefront", projectId: "proj_1" },
          } as PluginHooks["workspace.create.before"]["request"],
        },
        { paseo: mock.paseo, signal: new AbortController().signal },
      );
      expect(parseEntityNamingMetadata(explicitRes?.metadata)?.locked).toBe(true);

      // Apply rule naming to ws_race, then simulate native metadataGeneration overwriting to English at t=3s
      mock.workspaces.set("ws_race", {
        id: "ws_race",
        projectId: "proj_1",
        projectDisplayName: "acme/storefront",
        projectRootPath: "/srv/acme/storefront",
        workspaceDirectory: "/srv/acme/storefront",
        name: "ws_race",
        title: null,
        archivingAt: null,
        labels: [],
        metadata: {
          [TEAM_COLLAB_OWNER_META_KEY]: {
            id: "alice",
            name: "Alice",
            email: "alice@acme.example",
            kind: "member",
            assignedAt: "2026-12-02T00:00:00.000Z",
          },
        },
      });

      await manager.applyWorkspaceNaming("ws_race", mock.paseo, { prompt: "Fix OAuth timeout" });
      expect(mock.workspaces.get("ws_race")?.title).toBe("[Alice] 修复 OAuth 回调超时");

      // Simulate native Paseo background overwrite
      mock.workspaces.get("ws_race")!.title = "Fix OAuth timeout";
      await vi.advanceTimersByTimeAsync(4_100);
      expect(mock.workspaces.get("ws_race")?.title).toBe("[Alice] 修复 OAuth 回调超时");

      // Zero-token ownership rerender when owner changes to Bob (within race guard window or matching appliedTitle)
      mock.workspaces.get("ws_race")!.metadata[TEAM_COLLAB_OWNER_META_KEY] = {
        id: "bob",
        name: "Bob",
        email: "bob@acme.example",
        kind: "member",
        assignedAt: "2026-12-02T00:01:00.000Z",
      };
      const llmCountBefore = mock.createdBgAgents.length;
      const synced = await manager.syncWorkspaceOwnershipTitle("ws_race", mock.paseo);
      expect(synced).toBe(true);
      expect(mock.workspaces.get("ws_race")?.title).toBe("[Bob] 修复 OAuth 回调超时");
      expect(mock.createdBgAgents.length).toBe(llmCountBefore);

      // Advance past 45s race guard window and simulate external manual rename
      await vi.advanceTimersByTimeAsync(50_000);
      mock.workspaces.get("ws_race")!.title = "Externally Renamed By User";
      mock.workspaces.get("ws_race")!.metadata[TEAM_COLLAB_OWNER_META_KEY] = {
        id: "alice",
        name: "Alice",
        email: "alice@acme.example",
        kind: "member",
        assignedAt: "2026-12-02T00:05:00.000Z",
      };
      const syncedAfterExternal = await manager.syncWorkspaceOwnershipTitle("ws_race", mock.paseo);
      expect(syncedAfterExternal).toBe(false);
      expect(mock.workspaces.get("ws_race")?.title).toBe("Externally Renamed By User");
      expect(
        parseEntityNamingMetadata(mock.workspaces.get("ws_race")?.metadata)?.lockedReason,
      ).toBe("external_rename");

      manager.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports 3-tier Agent rename delivery (SDK -> safe execFile CLI -> metadata fallback) and subagent boundaries", async () => {
    const settings = cloneDefaultHostNamingSettings();
    settings.enabled = true;
    settings.agent.template = "[{role}] {action}";
    settings.agent.includeSubagents = false;

    const cliCalls: Array<{ file: string; args: readonly string[] }> = [];

    // Tier 1: SDK setTitle
    const sdkMock = createMockPaseo({ sdkSupportsAgentSetTitle: true });
    sdkMock.agents.set("ag_sdk", {
      id: "ag_sdk",
      workspaceId: null,
      parentAgentId: null,
      provider: "gemini",
      cwd: "/srv/acme/storefront",
      title: null,
      background: false,
      archivedAt: null,
      labels: {},
      metadata: { agentHarness: { role: "architect" } },
    });

    const sdkManager = new NamingManager({
      getNamingSettings: () => settings,
      getRoster: () => [],
      runWorkspaceMutation: async (_id, fn) => fn(),
      cliLocator: () => "/usr/local/bin/paseo",
      cliExecFile: async (file, args) => {
        cliCalls.push({ file, args });
        return { stdout: "", stderr: "" };
      },
    });
    const sdkStatus = await sdkManager.getStatus(sdkMock.paseo);
    expect(sdkStatus.agentRenameChannel).toBe("native_sdk");
    const sdkRes = await sdkManager.applyAgentNaming("ag_sdk", sdkMock.paseo, {
      prompt: "Design naming module",
    });
    expect(sdkRes.delivery).toBe("native_sdk");
    expect(sdkMock.agentSdkSetTitleCalls).toHaveLength(1);
    expect(cliCalls).toHaveLength(0);

    // Tier 2: CLI fallback with leading-dash injection protection
    const cliMock = createMockPaseo({
      sdkSupportsAgentSetTitle: false,
      llmResponder: async () => ({
        status: "idle",
        lastMessage: JSON.stringify({ action: "test --flag-safe-title" }),
      }),
    });
    cliMock.agents.set("ag_cli", {
      id: "ag_cli",
      workspaceId: null,
      parentAgentId: null,
      provider: "gemini",
      cwd: "/srv/acme/storefront",
      title: null,
      background: false,
      archivedAt: null,
      labels: {},
      metadata: {},
    });
    settings.agent.template = "{action}";
    const cliManager = new NamingManager({
      getNamingSettings: () => settings,
      getRoster: () => [],
      runWorkspaceMutation: async (_id, fn) => fn(),
      paseoHome: "/tmp/paseo-home",
      cliLocator: () => "/opt/homebrew/bin/paseo",
      cliExecFile: async (file, args) => {
        cliCalls.push({ file, args });
        return { stdout: "", stderr: "" };
      },
    });
    const cliStatus = await cliManager.getStatus(cliMock.paseo);
    expect(cliStatus.agentRenameChannel).toBe("cli");
    const cliRes = await cliManager.applyAgentNaming("ag_cli", cliMock.paseo, {
      prompt: "Test dash safety",
    });
    expect(cliRes.delivery).toBe("cli");
    expect(cliCalls[0]).toEqual({
      file: "/opt/homebrew/bin/paseo",
      args: [
        "--home",
        "/tmp/paseo-home",
        "agent",
        "update",
        "ag_cli",
        "--name=test --flag-safe-title",
      ],
    });

    // Tier 3: Metadata-only fallback when no CLI is installed
    const metaMock = createMockPaseo({ sdkSupportsAgentSetTitle: false });
    metaMock.agents.set("ag_meta", {
      id: "ag_meta",
      workspaceId: null,
      parentAgentId: null,
      provider: "gemini",
      cwd: "/srv/acme/storefront",
      title: "Original Native Title",
      background: false,
      archivedAt: null,
      labels: {},
      metadata: { agentHarness: { role: "reviewer" } },
    });
    settings.agent.template = "[{role}] {action}";
    const metaManager = new NamingManager({
      getNamingSettings: () => settings,
      getRoster: () => [],
      runWorkspaceMutation: async (_id, fn) => fn(),
      cliLocator: () => null,
    });
    const metaRes = await metaManager.applyAgentNaming("ag_meta", metaMock.paseo, {
      prompt: "Review PR",
    });
    expect(metaRes.delivery).toBe("metadata_only");
    expect(
      resolveEffectiveAgentTitle(
        metaMock.agents.get("ag_meta")!.title,
        metaMock.agents.get("ag_meta")!.metadata,
      ),
    ).toBe("[reviewer] 修复 OAuth 回调超时");

    // Subagent skipping by default vs includeSubagents=true
    const subBeforeSkipped = metaManager.handleAgentCreateBefore(
      {
        request: {
          workspaceId: null,
          parentAgentId: "ag_parent",
          config: { provider: "gemini", cwd: "/srv/acme/storefront" },
          metadata: {},
        } as unknown as PluginHooks["agent.create.before"]["request"],
      },
      { paseo: metaMock.paseo, signal: new AbortController().signal },
    );
    expect(subBeforeSkipped).toBeUndefined();

    settings.agent.includeSubagents = true;
    settings.agent.template = "[{role}] subagent";
    const subBeforeIncluded = metaManager.handleAgentCreateBefore(
      {
        request: {
          workspaceId: null,
          parentAgentId: "ag_parent",
          config: { provider: "gemini", cwd: "/srv/acme/storefront" },
          metadata: { agentHarness: { role: "qa" } },
        } as unknown as PluginHooks["agent.create.before"]["request"],
      },
      { paseo: metaMock.paseo, signal: new AbortController().signal },
    );
    expect(subBeforeIncluded?.config.title).toBe("[qa] subagent");

    sdkManager.dispose();
    cliManager.dispose();
    metaManager.dispose();
  });

  it("degrades gracefully on LLM failure and runs batch rename skipping locked items unless forced", async () => {
    const settings = cloneDefaultHostNamingSettings();
    settings.enabled = true;
    settings.workspace.template = "{action}";

    const mock = createMockPaseo({
      llmResponder: async () => ({
        status: "timeout",
        lastMessage: null,
        error: "timeout",
      }),
    });

    mock.workspaces.set("ws_degrade", {
      id: "ws_degrade",
      projectId: "proj_1",
      projectDisplayName: "acme/storefront",
      projectRootPath: "/srv/acme/storefront",
      workspaceDirectory: "/srv/acme/storefront",
      name: "ws_degrade",
      title: null,
      archivingAt: null,
      labels: [],
      metadata: {},
      gitRuntime: { currentBranch: "fix/login-crash" },
      githubRuntime: {
        pullRequest: {
          number: 42,
          title: "Fix login crash on Safari",
          url: "https://example.com/pr/42",
        },
      },
    });

    mock.workspaces.set("ws_locked", {
      id: "ws_locked",
      projectId: "proj_1",
      projectDisplayName: "acme/storefront",
      projectRootPath: "/srv/acme/storefront",
      workspaceDirectory: "/srv/acme/storefront",
      name: "ws_locked",
      title: "Locked Custom Name",
      archivingAt: null,
      labels: [],
      metadata: {
        [TEAM_COLLAB_NAMING_META_KEY]: {
          status: "manual_locked",
          locked: true,
          lockedReason: "manual_rename",
          appliedTitle: "Locked Custom Name",
          namedAt: "2026-12-02T00:00:00.000Z",
        },
      },
    });

    const manager = new NamingManager({
      getNamingSettings: () => settings,
      getRoster: () => [],
      runWorkspaceMutation: async (_id, fn) => fn(),
      cliLocator: () => null,
      raceGuardProbeDelaysMs: [],
    });

    const batchSkip = await manager.batchApplyWorkspaceNaming({
      workspaceIds: ["ws_degrade", "ws_locked"],
      forceOverwriteLocked: false,
      paseo: mock.paseo,
    });

    expect(batchSkip.total).toBe(2);
    expect(batchSkip.skippedLockedCount).toBe(1);
    expect(batchSkip.degradedCount).toBe(1);
    expect(batchSkip.succeededCount).toBe(1);
    expect(mock.workspaces.get("ws_degrade")?.title).toBe("Fix login crash on Safari");
    expect(parseEntityNamingMetadata(mock.workspaces.get("ws_degrade")?.metadata)?.status).toBe(
      "degraded",
    );
    expect(mock.workspaces.get("ws_locked")?.title).toBe("Locked Custom Name");

    // Force overwrite unlocked locked item
    mock.workspaces.get("ws_locked")!.gitRuntime = { currentBranch: "feat/cart" };
    mock.workspaces.get("ws_locked")!.githubRuntime = {
      pullRequest: {
        number: 99,
        title: "Add shopping cart persistence",
        url: "https://example.com/pr/99",
      },
    };
    const batchForced = await manager.batchApplyWorkspaceNaming({
      workspaceIds: ["ws_locked"],
      forceOverwriteLocked: true,
      paseo: mock.paseo,
    });
    expect(batchForced.skippedLockedCount).toBe(0);
    expect(batchForced.succeededCount).toBe(1);
    expect(mock.workspaces.get("ws_locked")?.title).toBe("Add shopping cart persistence");
    expect(parseEntityNamingMetadata(mock.workspaces.get("ws_locked")?.metadata)?.locked).toBe(
      false,
    );

    manager.dispose();
  });
});

describe("index.server.ts naming hooks & RPC isolation", () => {
  let tmpDir: string;
  let teardown: (() => void | Promise<void>) | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-naming-server-"));
  });

  afterEach(async () => {
    await teardown?.();
    teardown = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("exempts internal naming background agents from usage ledger, sound alerts, and recursive naming while wiring RPCs", async () => {
    const rpcHandlers = new Map<
      string,
      (input: unknown, ctx: { paseo: unknown }) => Promise<unknown>
    >();
    const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => Promise<unknown>>>();
    let activeSettings: TeamCollabSettings = {
      ...DEFAULT_TEAM_COLLAB_SETTINGS,
      members: [
        { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["fe"], enabled: true },
      ],
      naming: {
        ...cloneDefaultHostNamingSettings(),
        enabled: true,
        workspace: {
          enabled: true,
          language: "zh-CN",
          presetId: "owner_action",
          template: "[{owner}] {action}",
          extraInstructions: "",
        },
      },
    };

    const server: PluginServerContext = {
      registerSettings(def) {
        return {
          read: async () => ({
            status: "ready" as const,
            revision: "rev_1",
            values:
              def.id === teamCollabSettings.id
                ? def.schema.parse(activeSettings)
                : def.schema.parse({}),
          }),
          subscribe: () => () => {},
        };
      },
      handle(contract, handler) {
        if ("output" in contract) {
          rpcHandlers.set(contract.name, handler as never);
        }
      },
      addHook(name, handler) {
        const arr = hooks.get(name) ?? [];
        arr.push(handler as never);
        hooks.set(name, arr);
        return () => {};
      },
      on: () => () => {},
      before: () => () => {},
      registerProvider: () => {},
      registerUsageSource: () => {},
      registerWorktreeManager: () => () => {},
      registerTunnelProvider: () => () => {},
      notifications: { send: async () => ({ status: "deduplicated" }) },
    };

    teardown = contribute(server, { dataDir: tmpDir });
    const mock = createMockPaseo();
    mock.workspaces.set("ws_s1", {
      id: "ws_s1",
      projectId: "proj_1",
      projectDisplayName: "acme/storefront",
      projectRootPath: tmpDir,
      workspaceDirectory: tmpDir,
      name: "ws_s1",
      title: "Original",
      archivingAt: null,
      labels: [],
      metadata: {
        [TEAM_COLLAB_OWNER_META_KEY]: {
          id: "alice",
          name: "Alice",
          email: "alice@acme.example",
          kind: "member",
          assignedAt: "2026-12-02T00:00:00.000Z",
        },
      },
    });

    // 1. Trigger naming via RPC
    const statusRes = await rpcHandlers.get(teamCollabNamingStatusRpc.name)!(
      {},
      { paseo: mock.paseo },
    );
    expect(statusRes).toMatchObject({
      daemonProviders: [{ provider: "gemini", model: "gemini-4-hydrogen" }],
    });

    const applyRes = await rpcHandlers.get(teamCollabNamingApplyWorkspaceRpc.name)!(
      {
        workspaceId: "ws_s1",
        prompt: "Fix OAuth timeout",
        forceOverwriteLocked: true,
        unlock: true,
      },
      { paseo: mock.paseo },
    );
    expect(applyRes).toMatchObject({
      applied: true,
      title: "[Alice] 修复 OAuth 回调超时",
    });

    // 2. Simulate internal naming agent lifecycle hooks -> must be completely exempted from usageLedger
    const internalAgent = {
      id: "ag_internal_naming",
      workspaceId: "ws_s1",
      parentAgentId: null,
      provider: "gemini",
      cwd: tmpDir,
      title: null,
      background: true,
      metadata: { [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_NAMING_VALUE },
    };
    for (const h of hooks.get("agent.create.after") ?? []) {
      await h(
        { agent: internalAgent },
        { paseo: mock.paseo, signal: new AbortController().signal },
      );
    }
    for (const h of hooks.get("agent.turn.before") ?? []) {
      await h(
        { agent: internalAgent, turnId: "t1" },
        { paseo: mock.paseo, signal: new AbortController().signal },
      );
    }
    for (const h of hooks.get("agent.turn.after") ?? []) {
      await h(
        { agent: internalAgent, turnId: "t1", outcome: { kind: "completed" } },
        { paseo: mock.paseo, signal: new AbortController().signal },
      );
    }

    const usageRes = (await rpcHandlers.get(teamCollabUsageQueryRpc.name)!(
      {},
      { paseo: mock.paseo },
    )) as {
      totals: { turns: number };
    };
    expect(usageRes.totals.turns).toBe(0);

    // 3. Lock & ownership sync RPCs
    const lockRes = await rpcHandlers.get(teamCollabNamingLockWorkspaceRpc.name)!(
      { workspaceId: "ws_s1", locked: true, title: "Manual Title" },
      { paseo: mock.paseo },
    );
    expect(lockRes).toMatchObject({ locked: true });
  });

  it("prevents degraded infinite retries, carries worktree create context via token, honors project override on worktree agents, and tracks skippedEmptyCount", async () => {
    const mock = createMockPaseo();
    const settings = cloneDefaultHostNamingSettings();
    settings.enabled = false;
    settings.projectOverrides = [
      {
        id: "ovr_storefront",
        projectId: "proj_1",
        projectName: "storefront",
        rootPath: "/srv/repos/storefront",
        enabled: true,
        language: "zh-CN",
        modelOverride: null,
        workspace: {
          enabled: true,
          language: "inherit",
          presetId: "action_only",
          template: "[{project}] {action}",
          extraInstructions: null,
        },
        agent: {
          enabled: true,
          inheritWorkspaceRule: false,
          language: "inherit",
          presetId: "role_action",
          template: "[{role}] {action}",
          extraInstructions: null,
          includeSubagents: false,
        },
      },
    ];

    let llmCalls = 0;
    const origCreate = mock.paseo.agents.create.bind(mock.paseo.agents);
    mock.paseo.agents.create = vi.fn(async (opts: Parameters<typeof origCreate>[0]) => {
      llmCalls += 1;
      if (opts.cwd === "/tmp/fail-degraded") {
        throw new Error("timeout");
      }
      return origCreate(opts);
    });

    const manager = new NamingManager({
      getNamingSettings: () => settings,
      getRoster: () => [],
      runWorkspaceMutation: async (_id, fn) => fn(),
      cliLocator: () => null,
      now: () => 1_700_000_000_000,
    });

    // 1. Degraded status should stop subsequent turns from retrying automatically
    mock.workspaces.set("ws_deg", {
      id: "ws_deg",
      projectId: "proj_1",
      projectDisplayName: "storefront",
      projectRootPath: "/tmp/fail-degraded",
      workspaceDirectory: "/tmp/fail-degraded",
      name: "ws_deg",
      title: "[storefront] 兜底标题",
      archivingAt: null,
      labels: [],
      metadata: {
        [TEAM_COLLAB_NAMING_META_KEY]: {
          status: "degraded",
          locked: false,
          appliedTitle: "[storefront] 兜底标题",
          namedAt: "2026-12-02T00:00:00.000Z",
        },
      },
    });
    mock.agents.set("ag_deg", {
      id: "ag_deg",
      workspaceId: "ws_deg",
      parentAgentId: null,
      provider: "gemini",
      cwd: "/tmp/fail-degraded",
      title: "[planner] 兜底代理标题",
      background: false,
      archivedAt: null,
      labels: {},
      metadata: {
        [TEAM_COLLAB_NAMING_META_KEY]: {
          status: "degraded",
          locked: false,
          appliedTitle: "[planner] 兜底代理标题",
          namedAt: "2026-12-02T00:00:00.000Z",
        },
      },
    });
    manager.handleAgentTurnPrompt({
      agent: {
        id: "ag_deg",
        workspaceId: "ws_deg",
        parentAgentId: null,
        cwd: "/tmp/fail-degraded",
        title: "[planner] 兜底代理标题",
        background: false,
        metadata: mock.agents.get("ag_deg")!.metadata,
      },
      prompt: "Another follow-up prompt",
      paseo: mock.paseo,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(llmCalls).toBe(0);

    // 2. Worktree creation: create.before reads repo path /srv/repos/storefront, create.after receives worktree path
    const beforeModified = manager.handleWorkspaceCreateBefore(
      {
        request: {
          source: { kind: "directory", path: "/srv/repos/storefront", projectId: "proj_1" },
          firstAgentContext: { prompt: "Fix OAuth timeout" },
          metadata: {},
        } as unknown as PluginHooks["workspace.create.before"]["request"],
      },
      { paseo: mock.paseo, signal: new AbortController().signal },
    );
    mock.workspaces.set("ws_wt_after", {
      id: "ws_wt_after",
      projectId: "proj_1",
      projectDisplayName: "storefront",
      projectRootPath: "/srv/repos/storefront",
      workspaceDirectory: "/srv/worktrees/ws_wt_after",
      name: "ws_wt_after",
      title: null,
      archivingAt: null,
      labels: [],
      metadata: { ...beforeModified?.metadata },
    });
    manager.handleWorkspaceCreateAfter(
      {
        workspace: {
          id: "ws_wt_after",
          name: "ws_wt_after",
          cwd: "/srv/worktrees/ws_wt_after",
          projectId: "proj_1",
          metadata: { ...beforeModified?.metadata },
        } as unknown as Parameters<NamingManager["handleWorkspaceCreateAfter"]>[0]["workspace"],
      },
      { paseo: mock.paseo, signal: new AbortController().signal },
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(mock.workspaces.get("ws_wt_after")?.title).toBe("[storefront] 修复 OAuth 回调超时");

    // 3. Worktree agent with host.enabled = false still matches project override via wsSnap.projectRootPath
    mock.agents.set("ag_wt", {
      id: "ag_wt",
      workspaceId: "ws_wt_after",
      parentAgentId: null,
      provider: "gemini",
      cwd: "/srv/worktrees/ws_wt_after",
      title: null,
      background: false,
      archivedAt: null,
      labels: {},
      metadata: { agentHarness: { role: "architect" } },
    });
    manager.handleAgentTurnPrompt({
      agent: {
        id: "ag_wt",
        workspaceId: "ws_wt_after",
        parentAgentId: null,
        cwd: "/srv/worktrees/ws_wt_after",
        title: null,
        background: false,
        metadata: { agentHarness: { role: "architect" } },
      },
      prompt: "Design OAuth callback fix",
      paseo: mock.paseo,
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(parseEntityNamingMetadata(mock.agents.get("ag_wt")?.metadata)?.appliedTitle).toBe(
      "[architect] 修复 OAuth 回调超时",
    );

    // 4. Batch rename reports skipped_empty separately from failedCount
    mock.workspaces.set("ws_empty_batch", {
      id: "ws_empty_batch",
      projectId: "proj_1",
      projectDisplayName: "storefront",
      projectRootPath: "/srv/repos/storefront",
      workspaceDirectory: "/srv/repos/storefront",
      name: "ws_empty_batch",
      title: null,
      archivingAt: null,
      labels: [],
      metadata: {},
    });
    const batchRes = await manager.batchApplyWorkspaceNaming({
      workspaceIds: ["ws_empty_batch"],
      forceOverwriteLocked: false,
      paseo: mock.paseo,
    });
    expect(batchRes.skippedEmptyCount).toBe(1);
    expect(batchRes.failedCount).toBe(0);

    manager.dispose();
  });

  it("preserves authoritative source rootPath on blank worktree creation and honors projectOverrides without bypassing via host defaults", async () => {
    const mock = createMockPaseo();
    const settings = cloneDefaultHostNamingSettings();
    settings.enabled = false;
    settings.projectOverrides = [
      {
        id: "ovr_path_only",
        projectId: null,
        projectName: null,
        rootPath: "/srv/repos/override-repo",
        enabled: true,
        language: "zh-CN",
        modelOverride: null,
        workspace: {
          enabled: true,
          language: "inherit",
          presetId: "action_only",
          template: "[ws] {action}",
          extraInstructions: null,
        },
        agent: {
          enabled: true,
          inheritWorkspaceRule: false,
          language: "inherit",
          presetId: "custom",
          template: "[{role}]",
          extraInstructions: null,
          includeSubagents: false,
        },
      },
    ];

    const manager = new NamingManager({
      getNamingSettings: () => settings,
      getRoster: () => [],
      runWorkspaceMutation: async (_id, fn) => fn(),
      cliLocator: () => null,
      now: () => 1_700_000_000_000,
    });

    // Blank worktree creation (no prompt) must carry source.path into workspaceProjectCache
    const beforeBlank = manager.handleWorkspaceCreateBefore(
      {
        request: {
          source: { kind: "directory", path: "/srv/repos/override-repo" },
          metadata: {},
        } as unknown as PluginHooks["workspace.create.before"]["request"],
      },
      { paseo: mock.paseo, signal: new AbortController().signal },
    );
    mock.workspaces.set("ws_blank_wt", {
      id: "ws_blank_wt",
      projectId: "proj_override",
      projectDisplayName: "override-repo",
      projectRootPath: "/srv/repos/override-repo",
      workspaceDirectory: "/srv/worktrees/blank-wt-1",
      name: "ws_blank_wt",
      title: null,
      archivingAt: null,
      labels: [],
      metadata: { ...beforeBlank?.metadata },
    });
    manager.handleWorkspaceCreateAfter(
      {
        workspace: {
          id: "ws_blank_wt",
          name: "ws_blank_wt",
          cwd: "/srv/worktrees/blank-wt-1",
          projectId: null,
          metadata: { ...beforeBlank?.metadata },
        } as unknown as Parameters<NamingManager["handleWorkspaceCreateAfter"]>[0]["workspace"],
      },
      { paseo: mock.paseo, signal: new AbortController().signal },
    );
    await new Promise((r) => setTimeout(r, 20));
    // Transient pending token should be cleaned up on non-applied create.after
    expect(
      mock.workspaces.get("ws_blank_wt")?.metadata["team-collab.namingPendingToken"],
    ).toBeUndefined();

    // Agent created without prompt inside that blank worktree gets deterministic override title via cached rootPath
    const agBefore = manager.handleAgentCreateBefore(
      {
        request: {
          workspaceId: "ws_blank_wt",
          config: { cwd: "/srv/worktrees/blank-wt-1" },
          metadata: { agentHarness: { role: "architect" } },
        } as unknown as PluginHooks["agent.create.before"]["request"],
      },
      { paseo: mock.paseo, signal: new AbortController().signal },
    );
    expect(agBefore?.config?.title).toBe("[architect]");

    // Reverse: host enabled + project override disabled by rootPath, uncached worktree after restart -> must NOT stamp host default synchronously
    const settings2 = cloneDefaultHostNamingSettings();
    settings2.enabled = true;
    settings2.agent.enabled = true;
    settings2.agent.template = "[{role}]";
    settings2.projectOverrides = [
      {
        id: "ovr_disable",
        projectId: null,
        projectName: null,
        rootPath: "/srv/repos/disabled-repo",
        enabled: false,
        language: "inherit",
        modelOverride: null,
        workspace: {
          enabled: null,
          language: "inherit",
          presetId: null,
          template: null,
          extraInstructions: null,
        },
        agent: {
          enabled: null,
          inheritWorkspaceRule: null,
          language: "inherit",
          presetId: null,
          template: null,
          extraInstructions: null,
          includeSubagents: null,
        },
      },
    ];
    const manager2 = new NamingManager({
      getNamingSettings: () => settings2,
      getRoster: () => [],
      runWorkspaceMutation: async (_id, fn) => fn(),
      cliLocator: () => null,
      now: () => 1_700_000_000_000,
    });
    mock.workspaces.set("ws_uncached_disabled", {
      id: "ws_uncached_disabled",
      projectId: "proj_disabled",
      projectDisplayName: "disabled-repo",
      projectRootPath: "/srv/repos/disabled-repo",
      workspaceDirectory: "/srv/worktrees/disabled-wt",
      name: "ws_uncached_disabled",
      title: null,
      archivingAt: null,
      labels: [],
      metadata: {},
    });
    mock.agents.set("ag_uncached_disabled", {
      id: "ag_uncached_disabled",
      workspaceId: "ws_uncached_disabled",
      parentAgentId: null,
      provider: "gemini",
      cwd: "/srv/worktrees/disabled-wt",
      title: null,
      background: false,
      archivedAt: null,
      labels: {},
      metadata: { agentHarness: { role: "backend" } },
    });
    const agDisabledBefore = manager2.handleAgentCreateBefore(
      {
        request: {
          agentId: "ag_uncached_disabled",
          workspaceId: "ws_uncached_disabled",
          config: { cwd: "/srv/worktrees/disabled-wt" },
          metadata: { agentHarness: { role: "backend" } },
        } as unknown as PluginHooks["agent.create.before"]["request"],
      },
      { paseo: mock.paseo, signal: new AbortController().signal },
    );
    expect(agDisabledBefore?.config?.title).toBeUndefined();
    manager2.handleAgentCreateAfter(
      {
        agent: {
          id: "ag_uncached_disabled",
          workspaceId: "ws_uncached_disabled",
          parentAgentId: null,
          cwd: "/srv/worktrees/disabled-wt",
          metadata: { agentHarness: { role: "backend" } },
        } as unknown as Parameters<NamingManager["handleAgentCreateAfter"]>[0]["agent"],
      },
      { paseo: mock.paseo, signal: new AbortController().signal },
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(parseEntityNamingMetadata(mock.agents.get("ag_uncached_disabled")?.metadata)).toBeNull();

    manager.dispose();
    manager2.dispose();
  });

  it("does not lock prompt-derived default config.title as explicit_create and skips lock when naming is disabled", () => {
    const mock = createMockPaseo();
    const settings = cloneDefaultHostNamingSettings();
    settings.enabled = true;
    settings.agent.enabled = true;
    settings.agent.template = "[{role}]";

    const manager = new NamingManager({
      getNamingSettings: () => settings,
      getRoster: () => [],
      runWorkspaceMutation: async (_id, fn) => fn(),
      cliLocator: () => null,
      now: () => 1_700_000_000_000,
    });

    const initialPrompt =
      "拿取最新版本，分析该项目的架构，应该怎样做自动化CI打包？\n\n不要完全参考本地的GitLab CI文件，那个可能已经过期";

    // 1. Workspace created with prompt-derived truncated title -> not locked, rendered by rule or deferred
    const wsBefore = manager.handleWorkspaceCreateBefore(
      {
        request: {
          title: "拿取最新版本，分析该项目的架构，应该怎样做自动化CI打包？",
          source: { kind: "worktree", cwd: "/srv/repos/ezcloud" },
          firstAgentContext: { prompt: initialPrompt },
        } as unknown as PluginHooks["workspace.create.before"]["request"],
      },
      { paseo: mock.paseo, signal: new AbortController().signal },
    );
    expect(parseEntityNamingMetadata(wsBefore?.metadata)?.locked).not.toBe(true);

    manager.handleWorkspaceCreateAfter(
      {
        workspace: {
          id: "ws_prompt_default",
          projectId: "proj_ez",
          cwd: "/srv/worktrees/snotty-manatee",
          metadata: wsBefore?.metadata ? { ...wsBefore.metadata } : {},
        } as unknown as Parameters<NamingManager["handleWorkspaceCreateAfter"]>[0]["workspace"],
      },
      { paseo: mock.paseo, signal: new AbortController().signal },
    );

    // 2. Agent created after workspace.create.after with config.title == initialPrompt -> not locked, gets deterministic rule title
    const agPromptTitle = manager.handleAgentCreateBefore(
      {
        request: {
          workspaceId: "ws_prompt_default",
          config: {
            cwd: "/srv/worktrees/snotty-manatee",
            title: initialPrompt,
          },
          metadata: { agentHarness: { role: "architect" } },
        } as unknown as PluginHooks["agent.create.before"]["request"],
      },
      { paseo: mock.paseo, signal: new AbortController().signal },
    );
    expect(agPromptTitle?.config?.title).toBe("[architect]");
    expect(parseEntityNamingMetadata(agPromptTitle?.metadata)?.locked).toBe(false);

    // 3. Explicit user title different from prompt -> still locks as explicit_create
    const agExplicit = manager.handleAgentCreateBefore(
      {
        request: {
          workspaceId: "ws_prompt_default",
          initialPrompt,
          config: {
            cwd: "/srv/worktrees/snotty-manatee",
            title: "My Custom Architect Session",
          },
          metadata: { agentHarness: { role: "architect" } },
        } as unknown as PluginHooks["agent.create.before"]["request"],
      },
      { paseo: mock.paseo, signal: new AbortController().signal },
    );
    const explicitMeta = parseEntityNamingMetadata(agExplicit?.metadata);
    expect(explicitMeta?.locked).toBe(true);
    expect(explicitMeta?.lockedReason).toBe("explicit_create");

    // 4. When naming.enabled is false (and no overrides), explicit title does not stamp manual_locked
    const disabledSettings = cloneDefaultHostNamingSettings();
    disabledSettings.enabled = false;
    const disabledManager = new NamingManager({
      getNamingSettings: () => disabledSettings,
      getRoster: () => [],
      runWorkspaceMutation: async (_id, fn) => fn(),
      cliLocator: () => null,
      now: () => 1_700_000_000_000,
    });
    const agWhenDisabled = disabledManager.handleAgentCreateBefore(
      {
        request: {
          workspaceId: "ws_prompt_default",
          config: {
            cwd: "/srv/worktrees/snotty-manatee",
            title: initialPrompt,
          },
        } as unknown as PluginHooks["agent.create.before"]["request"],
      },
      { paseo: mock.paseo, signal: new AbortController().signal },
    );
    expect(agWhenDisabled).toBeUndefined();

    // 5. When host naming is enabled but workspace naming is disabled, explicit workspace title is not locked and pendingToken is kept
    const wsDisabledSettings = cloneDefaultHostNamingSettings();
    wsDisabledSettings.enabled = true;
    wsDisabledSettings.workspace.enabled = false;
    wsDisabledSettings.agent.enabled = true;
    const wsDisabledManager = new NamingManager({
      getNamingSettings: () => wsDisabledSettings,
      getRoster: () => [],
      runWorkspaceMutation: async (_id, fn) => fn(),
      cliLocator: () => null,
      now: () => 1_700_000_000_000,
    });
    const wsWhenWsDisabled = wsDisabledManager.handleWorkspaceCreateBefore(
      {
        request: {
          title: "Explicit Workspace Title",
          source: { kind: "worktree", cwd: "/srv/repos/ezcloud" },
          firstAgentContext: { prompt: initialPrompt },
        } as unknown as PluginHooks["workspace.create.before"]["request"],
      },
      { paseo: mock.paseo, signal: new AbortController().signal },
    );
    expect(parseEntityNamingMetadata(wsWhenWsDisabled?.metadata)).toBeNull();
    expect(wsWhenWsDisabled?.metadata?.["team-collab.namingPendingToken"]).toBeTypeOf("string");

    manager.dispose();
    disabledManager.dispose();
    wsDisabledManager.dispose();
  });

  it("omits outputSchema for antigravity provider and parses JSON from assistant text", async () => {
    const settings = cloneDefaultHostNamingSettings();
    settings.enabled = true;
    settings.workspace.template = "[{owner}] {action}";

    const mock = createMockPaseo({
      daemonProviders: [{ provider: "antigravity", model: "gemini-4-hydrogen" }],
      llmResponder: async ({ outputSchema }) => {
        if (outputSchema !== undefined) {
          return {
            status: "error",
            lastMessage: null,
            error: "Provider does not support prompt.output_schema",
          };
        }
        return {
          status: "idle",
          lastMessage: '```json\n{"action":"排查登录失败"}\n```',
          error: null,
        };
      },
    });

    const manager = new NamingManager({
      getNamingSettings: () => settings,
      getRoster: () => [],
      runWorkspaceMutation: async (_id, fn) => fn(),
      cliLocator: () => null,
      raceGuardProbeDelaysMs: [],
    });

    const preview = await manager.previewNaming(
      {
        target: "workspace",
        ownerId: "alice",
        ownerName: "Alice",
        prompt: "Investigate login failure",
      },
      mock.paseo,
    );

    expect(preview.sourceKind).toBe("llm");
    expect(preview.degradedReason).toBeNull();
    expect(preview.title).toBe("[Alice] 排查登录失败");
    expect(mock.createdBgAgents).toHaveLength(1);
    expect(mock.createdBgAgents[0]?.outputSchema).toBeUndefined();
    expect("outputSchema" in (mock.createdBgAgents[0] ?? {})).toBe(false);

    // Also handle provider specs passed with slash (e.g. "antigravity/gemini-4-hydrogen")
    const slashPreview = await manager.previewNaming(
      {
        target: "workspace",
        ownerId: "alice",
        ownerName: "Alice",
        prompt: "Investigate login failure",
        settingsDraft: {
          ...settings,
          workspace: {
            ...settings.workspace,
          },
          modelOverride: {
            provider: "antigravity/gemini-4-hydrogen",
            model: null,
            thinkingOptionId: null,
          },
        },
      },
      mock.paseo,
    );

    expect(slashPreview.sourceKind).toBe("llm");
    expect(mock.createdBgAgents).toHaveLength(2);
    expect("outputSchema" in (mock.createdBgAgents[1] ?? {})).toBe(false);

    manager.dispose();
  });

  it("retries once without outputSchema when another provider rejects prompt.output_schema", async () => {
    const settings = cloneDefaultHostNamingSettings();
    settings.enabled = true;
    settings.workspace.template = "{action}";

    // 1. Rejection returned via waitForFinish error field
    const waitErrorMock = createMockPaseo({
      daemonProviders: [{ provider: "custom-acp", model: "model-v1" }],
      llmResponder: async ({ outputSchema }) => {
        if (outputSchema !== undefined) {
          return {
            status: "error",
            lastMessage: null,
            error: "Provider does not support prompt.output_schema",
          };
        }
        return {
          status: "idle",
          lastMessage: '{"action":"优化索引构建"}',
          error: null,
        };
      },
    });

    const manager = new NamingManager({
      getNamingSettings: () => settings,
      getRoster: () => [],
      runWorkspaceMutation: async (_id, fn) => fn(),
      cliLocator: () => null,
      raceGuardProbeDelaysMs: [],
    });

    const retriedFromWaitError = await manager.previewNaming(
      {
        target: "workspace",
        prompt: "Optimize index build",
      },
      waitErrorMock.paseo,
    );

    expect(retriedFromWaitError.sourceKind).toBe("llm");
    expect(retriedFromWaitError.degradedReason).toBeNull();
    expect(retriedFromWaitError.title).toBe("优化索引构建");
    expect(waitErrorMock.createdBgAgents).toHaveLength(2);
    expect(waitErrorMock.createdBgAgents[0]?.outputSchema).toBeTruthy();
    expect("outputSchema" in (waitErrorMock.createdBgAgents[1] ?? {})).toBe(false);
    expect(waitErrorMock.createdBgAgents[0]?.agentId).not.toBe(
      waitErrorMock.createdBgAgents[1]?.agentId,
    );

    // 2. Rejection thrown directly by agents.create
    const createThrowMock = createMockPaseo({
      daemonProviders: [{ provider: "custom-acp-throw", model: "model-v1" }],
      llmResponder: async () => ({
        status: "idle",
        lastMessage: '{"action":"修复缓存穿透"}',
        error: null,
      }),
    });
    const origCreateThrow = createThrowMock.paseo.agents.create.bind(createThrowMock.paseo.agents);
    createThrowMock.paseo.agents.create = async (opts) => {
      if (opts.outputSchema !== undefined) {
        createThrowMock.createdBgAgents.push(opts as unknown as Record<string, unknown>);
        throw new Error("Provider does not support prompt.output_schema");
      }
      return origCreateThrow(opts);
    };

    const retriedFromThrow = await manager.previewNaming(
      {
        target: "workspace",
        prompt: "Fix cache penetration",
      },
      createThrowMock.paseo,
    );

    expect(retriedFromThrow.sourceKind).toBe("llm");
    expect(retriedFromThrow.title).toBe("修复缓存穿透");
    expect(createThrowMock.createdBgAgents).toHaveLength(2);
    expect(createThrowMock.createdBgAgents[0]?.outputSchema).toBeTruthy();
    expect("outputSchema" in (createThrowMock.createdBgAgents[1] ?? {})).toBe(false);

    // 3. Unrelated provider error does not trigger retry without outputSchema
    const otherErrorMock = createMockPaseo({
      daemonProviders: [{ provider: "codex", model: "gpt-5.4-mini" }],
      llmResponder: async () => ({
        status: "error",
        lastMessage: null,
        error: "upstream rate limit",
      }),
    });

    const nonRetried = await manager.previewNaming(
      {
        target: "workspace",
        prompt: "Fix rate limit handling",
      },
      otherErrorMock.paseo,
    );

    expect(nonRetried.sourceKind).toBe("fallback");
    expect(nonRetried.degradedReason).toBe("upstream rate limit");
    expect(otherErrorMock.createdBgAgents).toHaveLength(1);

    manager.dispose();
  });

  it("never passes worktree paths or '/' to paseo.agents.create and reuses projectRootPath or workspaceId", async () => {
    const settings = cloneDefaultHostNamingSettings();
    settings.enabled = true;
    settings.workspace.template = "[{project}] {action}";
    settings.agent.template = "[{role}] {action}";

    // 1. When wsHandle.agents.create is unavailable (fallback to paseo.agents.create),
    //    both workspace and agent naming on a worktree use projectRootPath, never worktree path.
    const fallbackMock = createMockPaseo({
      workspaceAgentsCreate: false,
      simulateTransientWorkspace: true,
      projects: [
        {
          projectId: "proj_repo",
          projectDisplayName: "my-repo",
          projectRootPath: "/srv/repos/my-repo",
          projectKind: "git",
        },
      ],
    });
    fallbackMock.workspaces.set("ws_wt_leak", {
      id: "ws_wt_leak",
      projectId: "proj_repo",
      projectDisplayName: "my-repo",
      projectRootPath: "/srv/repos/my-repo",
      workspaceDirectory: "/Users/jerry/.paseo/worktrees/3vm2zok2/stupid-anaconda",
      name: "stupid-anaconda",
      title: null,
      archivingAt: null,
      labels: [],
      metadata: {},
    });
    fallbackMock.agents.set("ag_wt_leak", {
      id: "ag_wt_leak",
      workspaceId: "ws_wt_leak",
      parentAgentId: null,
      provider: "gemini",
      cwd: "/Users/jerry/.paseo/worktrees/3vm2zok2/stupid-anaconda",
      title: null,
      background: false,
      archivedAt: null,
      labels: {},
      metadata: { agentHarness: { role: "backend" } },
    });

    const manager = new NamingManager({
      getNamingSettings: () => settings,
      getRoster: () => [],
      runWorkspaceMutation: async (_id, fn) => fn(),
      cliLocator: () => null,
      paseoHome: "/Users/jerry/.paseo",
      raceGuardProbeDelaysMs: [],
    });

    const wsRes = await manager.applyWorkspaceNaming("ws_wt_leak", fallbackMock.paseo, {
      prompt: "Fix worktree leak",
    });
    expect(wsRes.applied).toBe(true);
    expect(fallbackMock.createdBgAgents[0]?.cwd).toBe("/srv/repos/my-repo");
    expect(fallbackMock.archivedAgentIds).toHaveLength(1);
    expect(fallbackMock.archivedWorkspaceIds).toEqual(["bg_ws_1"]);

    const agRes = await manager.applyAgentNaming("ag_wt_leak", fallbackMock.paseo, {
      prompt: "Fix worktree leak",
    });
    expect(agRes.applied).toBe(true);
    expect(fallbackMock.createdBgAgents[1]?.cwd).toBe("/srv/repos/my-repo");
    expect(fallbackMock.archivedAgentIds).toHaveLength(2);
    expect(fallbackMock.archivedWorkspaceIds).toEqual(["bg_ws_1", "bg_ws_2"]);
    expect(fallbackMock.archivedWorkspaceIds).not.toContain("ws_wt_leak");

    // 2. When wsHandle.agents.create IS available, reuse source workspaceId directly
    //    (zero calls to paseo.agents.create and NEVER archive the source workspace).
    const wsScopedMock = createMockPaseo({
      workspaceAgentsCreate: true,
      simulateTransientWorkspace: true,
    });
    wsScopedMock.workspaces.set("ws_wt_scoped", {
      id: "ws_wt_scoped",
      projectId: "proj_repo",
      projectDisplayName: "my-repo",
      projectRootPath: "/srv/repos/my-repo",
      workspaceDirectory: "/Users/jerry/.paseo/worktrees/3vm2zok2/helpful-moose",
      name: "helpful-moose",
      title: null,
      archivingAt: null,
      labels: [],
      metadata: {},
    });
    wsScopedMock.agents.set("ag_wt_scoped", {
      id: "ag_wt_scoped",
      workspaceId: "ws_wt_scoped",
      parentAgentId: null,
      provider: "gemini",
      cwd: "/Users/jerry/.paseo/worktrees/3vm2zok2/helpful-moose",
      title: null,
      background: false,
      archivedAt: null,
      labels: {},
      metadata: { agentHarness: { role: "backend" } },
    });

    await manager.applyWorkspaceNaming("ws_wt_scoped", wsScopedMock.paseo, {
      prompt: "Reuse workspace handle",
    });
    await manager.applyAgentNaming("ag_wt_scoped", wsScopedMock.paseo, {
      prompt: "Reuse workspace handle",
    });
    expect(wsScopedMock.createdBgAgents).toHaveLength(0);
    expect(wsScopedMock.createdWsAgents).toHaveLength(2);
    expect(wsScopedMock.createdWsAgents[0]?.workspaceId).toBe("ws_wt_scoped");
    expect(wsScopedMock.createdWsAgents[1]?.workspaceId).toBe("ws_wt_scoped");
    expect(wsScopedMock.archivedAgentIds).toHaveLength(2);
    expect(wsScopedMock.archivedWorkspaceIds).toEqual([]);

    // 3. Standalone worktree agent (workspaceId=null) with no safe project root refuses to call agents.create
    const orphanMock = createMockPaseo({ projects: [] });
    orphanMock.agents.set("ag_orphan_wt", {
      id: "ag_orphan_wt",
      workspaceId: null,
      parentAgentId: null,
      provider: "gemini",
      cwd: "/Users/jerry/.paseo/worktrees/3vm2zok2/snotty-manatee",
      title: null,
      background: false,
      archivedAt: null,
      labels: {},
      metadata: { agentHarness: { role: "qa" } },
    });
    const orphanRes = await manager.applyAgentNaming("ag_orphan_wt", orphanMock.paseo, {
      prompt: "Verify worktree guard",
    });
    expect(orphanRes.applied).toBe(true);
    expect(orphanRes.naming?.status).toBe("degraded");
    expect(orphanMock.createdBgAgents).toHaveLength(0);

    // 4. previewNaming without rootPath reuses registered projectRootPath instead of process.cwd() ('/')
    //    and skips agents.create cleanly when no non-root, non-worktree project exists.
    const noProjectsMock = createMockPaseo({ projects: [] });
    const noProjPreview = await manager.previewNaming(
      {
        target: "workspace",
        rootPath: "/",
        prompt: "Preview without projects",
      },
      noProjectsMock.paseo,
    );
    expect(noProjPreview.sourceKind).toBe("fallback");
    expect(noProjectsMock.createdBgAgents).toHaveLength(0);

    const wtPreview = await manager.previewNaming(
      {
        target: "workspace",
        rootPath: "/Users/jerry/.paseo/worktrees/abc/wt-preview",
        prompt: "Preview with worktree rootPath",
      },
      noProjectsMock.paseo,
    );
    expect(wtPreview.sourceKind).toBe("fallback");
    expect(noProjectsMock.createdBgAgents).toHaveLength(0);

    const registeredMock = createMockPaseo({
      simulateTransientWorkspace: true,
      projects: [
        {
          projectId: "proj_slash",
          projectDisplayName: "root",
          projectRootPath: "/",
          projectKind: "non_git",
        },
        {
          projectId: "proj_real",
          projectDisplayName: "real-app",
          projectRootPath: "/srv/repos/real-app",
          projectKind: "git",
        },
      ],
    });
    const okPreview = await manager.previewNaming(
      {
        target: "workspace",
        prompt: "Preview with registered project",
      },
      registeredMock.paseo,
    );
    expect(okPreview.sourceKind).toBe("llm");
    expect(registeredMock.createdBgAgents[0]?.cwd).toBe("/srv/repos/real-app");
    expect(registeredMock.archivedAgentIds).toHaveLength(1);
    expect(registeredMock.archivedWorkspaceIds).toEqual(["bg_ws_1"]);

    manager.dispose();
  });

  it("archives failed naming agents and transient workspaces on output_schema error, timeout, or create failure, and caches unsupported providers", async () => {
    const settings = cloneDefaultHostNamingSettings();
    settings.enabled = true;
    settings.workspace.template = "{action}";

    // 1. Provider rejects output_schema on 1st call -> cleanup failed attempt, retry without outputSchema succeeds,
    //    and 2nd naming call skips outputSchema immediately (zero failed agents spammed).
    const cacheMock = createMockPaseo({
      simulateTransientWorkspace: true,
      daemonProviders: [{ provider: "new-provider", model: "fast-1" }],
      llmResponder: async ({ outputSchema }) => {
        if (outputSchema !== undefined) {
          return {
            status: "error",
            lastMessage: null,
            error: "Provider does not support prompt.output_schema",
          };
        }
        return {
          status: "idle",
          lastMessage: '{"action":"清理孤儿工作区"}',
          error: null,
        };
      },
    });
    const manager = new NamingManager({
      getNamingSettings: () => settings,
      getRoster: () => [],
      runWorkspaceMutation: async (_id, fn) => fn(),
      cliLocator: () => null,
      raceGuardProbeDelaysMs: [],
    });

    const firstRes = await manager.previewNaming(
      {
        target: "workspace",
        rootPath: "/srv/acme/storefront",
        prompt: "Clean orphan workspaces",
      },
      cacheMock.paseo,
    );
    expect(firstRes.sourceKind).toBe("llm");
    expect(firstRes.title).toBe("清理孤儿工作区");
    expect(cacheMock.createdBgAgents).toHaveLength(2);
    expect(cacheMock.archivedAgentIds).toHaveLength(2);
    expect(cacheMock.archivedWorkspaceIds).toEqual(["bg_ws_1", "bg_ws_2"]);
    expect(cacheMock.archivedWorkspaceCalls).toEqual([
      { id: "bg_ws_1", options: { force: true } },
      { id: "bg_ws_2", options: { force: true } },
    ]);

    // Second call with same provider must omit outputSchema from the start (only 1 agent created)
    const secondRes = await manager.previewNaming(
      {
        target: "workspace",
        rootPath: "/srv/acme/storefront",
        prompt: "Second naming call",
      },
      cacheMock.paseo,
    );
    expect(secondRes.sourceKind).toBe("llm");
    expect(cacheMock.createdBgAgents).toHaveLength(3);
    expect("outputSchema" in (cacheMock.createdBgAgents[2] ?? {})).toBe(false);
    expect(cacheMock.archivedAgentIds).toHaveLength(3);
    expect(cacheMock.archivedWorkspaceIds).toEqual(["bg_ws_1", "bg_ws_2", "bg_ws_3"]);
    expect(cacheMock.archivedWorkspaceCalls).toEqual([
      { id: "bg_ws_1", options: { force: true } },
      { id: "bg_ws_2", options: { force: true } },
      { id: "bg_ws_3", options: { force: true } },
    ]);

    // 2. Timeout / rejection in waitForFinish still cleans up both agent and transient workspace in finally
    const timeoutMock = createMockPaseo({
      simulateTransientWorkspace: true,
      daemonProviders: [{ provider: "codex", model: "gpt-5.4-mini" }],
      llmResponder: async () => {
        throw new Error("waitForFinish timed out");
      },
    });
    const timeoutRes = await manager.previewNaming(
      {
        target: "workspace",
        rootPath: "/srv/acme/storefront",
        prompt: "Trigger timeout cleanup",
      },
      timeoutMock.paseo,
    );
    expect(timeoutRes.sourceKind).toBe("fallback");
    expect(timeoutRes.degradedReason).toBe("waitForFinish timed out");
    expect(timeoutMock.archivedAgentIds).toHaveLength(1);
    expect(timeoutMock.archivedWorkspaceIds).toEqual(["bg_ws_1"]);
    expect(timeoutMock.archivedWorkspaceCalls).toEqual([
      { id: "bg_ws_1", options: { force: true } },
    ]);

    // 3. If agents.create throws after creating an agent/workspace on daemon, finally recovers via agents.ref(id).refresh()
    const partialThrowMock = createMockPaseo({
      simulateTransientWorkspace: true,
    });
    const origCreate = partialThrowMock.paseo.agents.create.bind(partialThrowMock.paseo.agents);
    partialThrowMock.paseo.agents.create = async (opts) => {
      await origCreate(opts);
      throw new Error("post-create stream setup failed");
    };
    const partialRes = await manager.previewNaming(
      {
        target: "workspace",
        rootPath: "/srv/acme/storefront",
        prompt: "Trigger partial create failure cleanup",
      },
      partialThrowMock.paseo,
    );
    expect(partialRes.sourceKind).toBe("fallback");
    expect(partialThrowMock.archivedAgentIds).toHaveLength(1);
    expect(partialThrowMock.archivedWorkspaceIds).toEqual(["bg_ws_1"]);
    expect(partialThrowMock.archivedWorkspaceCalls).toEqual([
      { id: "bg_ws_1", options: { force: true } },
    ]);

    manager.dispose();
  });

  it("propagates refresh errors in lockWorkspaceTitle instead of reporting Workspace not found", async () => {
    const manager = new NamingManager({
      getNamingSettings: () => cloneDefaultHostNamingSettings(),
      getRoster: () => [],
      runWorkspaceMutation: async (_workspaceId, fn) => fn(),
    });
    const underlying = new Error("daemon RPC reset");
    const mockPaseo = {
      workspaces: {
        ref: (id: string) => ({
          id,
          current: () => null,
          refresh: async () => {
            if (id === "ws_err") {
              throw underlying;
            }
            return null;
          },
          setMetadata: async () => {},
        }),
      },
    } as unknown as Parameters<NamingManager["lockWorkspaceTitle"]>[0]["paseo"];

    await expect(
      manager.lockWorkspaceTitle({ workspaceId: "ws_err", locked: true, paseo: mockPaseo }),
    ).rejects.toMatchObject({
      message: "Failed to inspect workspace ws_err: daemon RPC reset",
      cause: underlying,
    });
    await expect(
      manager.lockWorkspaceTitle({ workspaceId: "ws_missing", locked: true, paseo: mockPaseo }),
    ).rejects.toThrow("Workspace not found: ws_missing");
    manager.dispose();
  });
});
