import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_OWNER_META_KEY,
  TEAM_COLLAB_PENDING_TEAM_META_KEY,
  teamCollabHandoffAnnotateRpc,
  teamCollabHandoffClaimRpc,
  teamCollabHandoffCreateRpc,
  teamCollabHandoffDetailRpc,
  teamCollabHandoffResolveAnnotationRpc,
  teamCollabMemberUpsertRpc,
  teamCollabSidebarSnapshotRpc,
  teamCollabTriageSnapshotRpc,
  teamCollabWorkspaceAssignRpc,
  type TeamCollabSettings,
} from "../shared/contracts.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Init",
      GIT_AUTHOR_EMAIL: "init@team.local",
      GIT_COMMITTER_NAME: "Init",
      GIT_COMMITTER_EMAIL: "init@team.local",
    },
  }).trim();
}

describe("end-to-end handoff workflow RPCs (index.server integration)", () => {
  let tempRoot: string;
  let dataDir: string;
  let mainRepo: string;
  let worktreeDir: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-workflow-"));
    dataDir = path.join(tempRoot, "plugin-data", "team-collab");
    mainRepo = path.join(tempRoot, "repo-main");
    worktreeDir = path.join(tempRoot, "wt-refund");
    fs.mkdirSync(mainRepo, { recursive: true });
    git(mainRepo, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(mainRepo, ".gitignore"), "dist/\n", "utf8");
    fs.writeFileSync(path.join(mainRepo, "refund.ts"), "export const refund = () => 1;\n", "utf8");
    git(mainRepo, ["add", ".gitignore", "refund.ts"]);
    git(mainRepo, ["commit", "-m", "chore: initial commit"]);
    git(mainRepo, ["worktree", "add", "-b", "feat/refund", worktreeDir]);
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  function setupPluginHarness() {
    const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const notifications: Array<{ title: string; body?: string; key?: string }> = [];

    const workspaces = new Map<
      string,
      {
        id: string;
        name: string;
        cwd: string;
        branch: string;
        labels: string[];
        metadata: Record<string, unknown>;
      }
    >([
      [
        "ws_refund",
        {
          id: "ws_refund",
          name: "Refund Feature",
          cwd: worktreeDir,
          branch: "feat/refund",
          labels: ["WT"],
          metadata: {},
        },
      ],
    ]);

    const agents = new Map<
      string,
      {
        id: string;
        workspaceId: string;
        cwd: string;
        title: string;
        provider: string;
        status: "idle" | "running" | "closed";
        activeTurn: { id: string } | null;
        metadata: Record<string, unknown>;
        reloadCount: number;
        stopCount: number;
      }
    >([
      [
        "ag_main",
        {
          id: "ag_main",
          workspaceId: "ws_refund",
          cwd: worktreeDir,
          title: "Refund Backend Session",
          provider: "claude",
          status: "idle",
          activeTurn: null,
          metadata: {
            "agent-harness": { role: "backend", phase: "implement", currentTier: "T2" },
          },
          reloadCount: 0,
          stopCount: 0,
        },
      ],
    ]);

    const paseo = {
      hosts: {
        list: async () => ({ self: { serverId: "srv_local" } }),
      },
      workspaces: {
        list: async () => ({
          entries: Array.from(workspaces.values()).map((ws) => ({
            id: ws.id,
            name: ws.name,
            workspaceDirectory: ws.cwd,
            projectRootPath: ws.cwd,
            workspaceKind: "worktree",
            branch: ws.branch,
            archivingAt: null,
            background: false,
            labels: ws.labels,
            metadata: ws.metadata,
          })),
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: (idOrObj: string | { id: string }) => {
          const id = typeof idOrObj === "string" ? idOrObj : idOrObj.id;
          const getSnap = () => {
            const ws = workspaces.get(id);
            if (!ws) return null;
            return {
              id: ws.id,
              name: ws.name,
              workspaceDirectory: ws.cwd,
              projectRootPath: ws.cwd,
              workspaceKind: "worktree",
              branch: ws.branch,
              archivingAt: null,
              background: false,
              labels: ws.labels,
              metadata: ws.metadata,
            };
          };
          return {
            id,
            current: () => getSnap(),
            refresh: async () => getSnap(),
            setMetadata: async (patch: Record<string, unknown>) => {
              const ws = workspaces.get(id);
              if (!ws) throw new Error(`Workspace ${id} not found`);
              for (const [k, v] of Object.entries(patch)) {
                if (v === null) delete ws.metadata[k];
                else ws.metadata[k] = v;
              }
            },
            setLabel: async (name: string, options: { assigned: boolean }) => {
              const ws = workspaces.get(id);
              if (!ws) throw new Error(`Workspace ${id} not found`);
              const set = new Set(ws.labels);
              if (options.assigned) set.add(name);
              else set.delete(name);
              ws.labels = Array.from(set);
            },
          };
        },
      },
      agents: {
        list: async () => ({
          entries: Array.from(agents.values()).map((ag) => ({
            agent: {
              id: ag.id,
              workspaceId: ag.workspaceId,
              cwd: ag.cwd,
              title: ag.title,
              provider: ag.provider,
              status: ag.status,
              activeTurn: ag.activeTurn,
              requiresAttention: false,
              attentionReason: null,
              lastActivityAt: "2026-11-29T01:00:00.000Z",
              pendingPermissions: [],
              metadata: ag.metadata,
            },
          })),
        }),
        ref: (idOrObj: string | { id: string }) => {
          const id = typeof idOrObj === "string" ? idOrObj : idOrObj.id;
          const getSnap = () => {
            const ag = agents.get(id);
            if (!ag) return null;
            return {
              id: ag.id,
              workspaceId: ag.workspaceId,
              cwd: ag.cwd,
              title: ag.title,
              provider: ag.provider,
              status: ag.status,
              activeTurn: ag.activeTurn,
              metadata: ag.metadata,
            };
          };
          return {
            id,
            current: () => getSnap(),
            refresh: async () => {
              const snap = getSnap();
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
            stop: async () => {
              const ag = agents.get(id);
              if (!ag) return;
              ag.stopCount += 1;
              ag.status = "idle";
              ag.activeTurn = null;
            },
            reload: async () => {
              const ag = agents.get(id);
              if (ag) ag.reloadCount += 1;
              return { agent: getSnap(), project: null };
            },
          };
        },
      },
    };

    const settings: TeamCollabSettings = { ...DEFAULT_TEAM_COLLAB_SETTINGS };
    const fakeServer: PluginServerContext = {
      registerSettings: () => ({
        subscribe: () => () => {},
        read: async () => ({ status: "ready", values: settings }),
      }),
      handle: (
        rpc: { name: string },
        handler: (input: unknown, ctx: unknown) => Promise<unknown>,
      ) => {
        rpcHandlers.set(rpc.name, handler);
        return () => {};
      },
      addHook: () => () => {},
      notifications: {
        send: async (msg: { title: string; body?: string; key?: string }) => {
          notifications.push({ title: msg.title, body: msg.body, key: msg.key });
          return { status: "sent" as const, notificationId: `n_${notifications.length}` };
        },
      },
    } as unknown as PluginServerContext;

    const dispose = contribute(fakeServer, {
      dataDir,
      paseoHome: tempRoot,
      hostDiscovery: {
        homeDir: path.join(tempRoot, "no-home"),
        hostTeaConfigPaths: [],
      },
      claudeProjectsDirs: [path.join(tempRoot, "no-claude")],
    });

    const invoke = async <TInput, TOutput>(
      rpc: {
        name: string;
        input: { parse: (v: unknown) => TInput };
        output: { parse: (v: unknown) => TOutput };
      },
      rawInput: unknown,
    ): Promise<TOutput> => {
      const handler = rpcHandlers.get(rpc.name);
      if (!handler) {
        throw new Error(`RPC handler not registered: ${rpc.name}`);
      }
      const parsedIn = rpc.input.parse(rawInput);
      const rawOut = await handler(parsedIn, { paseo });
      return rpc.output.parse(rawOut);
    };

    return { invoke, workspaces, agents, notifications, dispose };
  }

  it("executes full multi-hop workflow (be -> @team:qa -> annotate -> return @team:be -> concurrent claim -> resolve) with clean git worktree and triage sync", async () => {
    const { invoke, workspaces, agents, notifications, dispose } = setupPluginHarness();
    try {
      // Seed roster: Alice (be), Dave (be), Carol (qa)
      await invoke(teamCollabMemberUpsertRpc, {
        member: {
          id: "alice",
          name: "Alice",
          email: "alice@team.local",
          teams: ["be"],
          enabled: true,
        },
        credentials: { giteaToken: "alice_tok_1234", giteaUrl: "https://git.team.local" },
      });
      await invoke(teamCollabMemberUpsertRpc, {
        member: {
          id: "dave",
          name: "Dave",
          email: "dave@team.local",
          teams: ["be"],
          enabled: true,
        },
        credentials: { giteaToken: "dave_tok_5678", giteaUrl: "https://git.team.local" },
      });
      await invoke(teamCollabMemberUpsertRpc, {
        member: {
          id: "carol",
          name: "Carol",
          email: "carol@team.local",
          teams: ["qa"],
          enabled: true,
        },
        credentials: { giteaToken: "carol_tok_9012", giteaUrl: "https://git.team.local" },
      });

      // 1. Alice claims workspace initially
      await invoke(teamCollabWorkspaceAssignRpc, { workspaceId: "ws_refund", memberId: "alice" });
      expect(git(worktreeDir, ["config", "--worktree", "--get", "user.email"])).toBe(
        "alice@team.local",
      );

      // 2. If session is running, handoff is blocked unless interruptRunning=true
      agents.get("ag_main")!.status = "running";
      agents.get("ag_main")!.activeTurn = { id: "turn_busy" };
      const blocked = await invoke(teamCollabHandoffCreateRpc, {
        workspaceId: "ws_refund",
        targetKind: "team",
        targetTeamId: "qa",
        note: "Ready for QA",
        actorMemberId: "alice",
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.blockedByRunningAgents).toEqual([
        { agentId: "ag_main", title: "Refund Backend Session" },
      ]);

      // 3. Alice confirms interruptRunning=true -> interrupts running session and hands off to @team:qa
      const hop1 = await invoke(teamCollabHandoffCreateRpc, {
        workspaceId: "ws_refund",
        targetKind: "team",
        targetTeamId: "qa",
        note: "Please verify refund edge cases with token ghp_1234567890abcdef1234567890abcdef",
        checklist: [{ id: "chk_1", text: "Test zero amount", done: false }],
        actorMemberId: "alice",
        interruptRunning: true,
      });
      expect(hop1.ok).toBe(true);
      expect(hop1.owner).toBeNull();
      expect(hop1.pendingTeam?.teamId).toBe("qa");
      expect(hop1.event?.seq).toBe(1);
      expect(hop1.mirrorSynced).toBe(true);
      expect(agents.get("ag_main")!.stopCount).toBe(1);
      expect(workspaces.get("ws_refund")!.labels).toEqual(["WT", "@team:qa"]);
      expect(() => git(worktreeDir, ["config", "--worktree", "--get", "user.email"])).toThrow();
      expect(git(worktreeDir, ["status", "--porcelain"])).toBe("");
      expect(fs.readFileSync(path.join(worktreeDir, ".gitignore"), "utf8")).toBe("dist/\n");

      // 4. Carol (qa) adds 2 action_required annotations WITHOUT claiming personal Git credentials
      const ann1 = await invoke(teamCollabHandoffAnnotateRpc, {
        workspaceId: "ws_refund",
        anchorType: "file",
        anchorKey: "refund.ts",
        kind: "action_required",
        body: "Reject negative amount (token sk-ant-secret123456789012)",
        authorId: "carol",
      });
      expect(ann1.openAnnotationCount).toBe(1);
      expect(ann1.openActionRequiredCount).toBe(1);
      expect(ann1.mirrorSynced).toBe(true);

      const ann2 = await invoke(teamCollabHandoffAnnotateRpc, {
        workspaceId: "ws_refund",
        anchorType: "section",
        anchorKey: "note",
        kind: "action_required",
        body: "Add idempotency key check",
        authorId: "carol",
      });
      expect(ann2.openAnnotationCount).toBe(2);
      expect(ann2.openActionRequiredCount).toBe(2);

      // Verify detail RPC suggests returning to Alice (be)
      const detailForCarol = await invoke(teamCollabHandoffDetailRpc, {
        workspaceId: "ws_refund",
        actorMemberId: "carol",
      });
      expect(detailForCarol.suggestedReturnTarget).toEqual({
        targetKind: "member",
        memberId: "alice",
        memberName: "Alice",
        teamId: "be",
        sourceHandoffId: hop1.event!.handoffId,
      });

      // 5. Carol returns to @team:be (even if actionKind omitted, open action_required promotes status to changes_requested)
      const hop2 = await invoke(teamCollabHandoffCreateRpc, {
        workspaceId: "ws_refund",
        targetKind: "team",
        targetTeamId: "be",
        note: "Please address the 2 blocking annotations",
        actorMemberId: "carol",
        expectedHandoffId: hop1.event!.handoffId,
      });
      expect(hop2.ok).toBe(true);
      expect(hop2.event?.seq).toBe(2);
      expect(hop2.event?.actionKind).toBe("return_changes");
      expect(hop2.event?.status).toBe("changes_requested");
      expect(hop2.pendingTeam?.teamId).toBe("be");
      expect(hop2.pendingTeam?.status).toBe("changes_requested");
      expect(notifications.length).toBeGreaterThanOrEqual(2);

      // Verify .paseo/HANDOFF.md contains redacted annotations & git status remains clean
      const mirrorPath = path.join(worktreeDir, ".paseo", "HANDOFF.md");
      const mirrorText = fs.readFileSync(mirrorPath, "utf8");
      expect(mirrorText).toContain("[ACTION_REQUIRED] [file: refund.ts] (@carol · qa):");
      expect(mirrorText).not.toContain("ghp_1234567890abcdef1234567890abcdef");
      expect(mirrorText).not.toContain("sk-ant-secret123456789012");
      expect(git(worktreeDir, ["status", "--porcelain"])).toBe("");

      // 6. Both Alice and Dave (be) see the returned workspace at priority 25 in triage snapshot
      const aliceTriage = await invoke(teamCollabTriageSnapshotRpc, {
        memberId: "alice",
        includeIdle: false,
      });
      const daveTriage = await invoke(teamCollabTriageSnapshotRpc, {
        memberId: "dave",
        includeIdle: false,
      });
      expect(aliceTriage.items.find((i) => i.workspaceId === "ws_refund")?.stage).toBe("handoff");
      expect(daveTriage.items.find((i) => i.workspaceId === "ws_refund")?.stage).toBe("handoff");

      // Sidebar snapshot also carries enriched handoff brief with open annotation counts
      const sidebar = await invoke(teamCollabSidebarSnapshotRpc, {});
      expect(sidebar.handoffs?.find((h) => h.workspaceId === "ws_refund")).toMatchObject({
        workspaceId: "ws_refund",
        status: "changes_requested",
        pendingTeamId: "be",
        openAnnotationCount: 2,
        openActionRequiredCount: 2,
        hopCount: 2,
      });

      // 7. Dave and Alice concurrently attempt to claim -> first succeeds, second gets already_claimed conflict
      const [claimDave, claimAlice] = await Promise.all([
        invoke(teamCollabHandoffClaimRpc, {
          workspaceId: "ws_refund",
          memberId: "dave",
          expectedHandoffId: hop2.event!.handoffId,
        }),
        invoke(teamCollabHandoffClaimRpc, {
          workspaceId: "ws_refund",
          memberId: "alice",
          expectedHandoffId: hop2.event!.handoffId,
        }),
      ]);
      expect(claimDave.claimed).toBe(true);
      expect(claimDave.owner?.id).toBe("dave");
      expect(claimDave.pendingTeam).toBeNull();
      expect(claimDave.event?.seq).toBe(3);
      expect(claimAlice.claimed).toBe(false);
      expect(claimAlice.conflict?.reason).toBe("already_claimed");
      expect(claimAlice.conflict?.currentOwner?.id).toBe("dave");

      // Worktree Git credentials switched to Dave, and pending-team metadata cleared
      expect(git(worktreeDir, ["config", "--worktree", "--get", "user.email"])).toBe(
        "dave@team.local",
      );
      expect(
        workspaces.get("ws_refund")!.metadata[TEAM_COLLAB_PENDING_TEAM_META_KEY],
      ).toBeUndefined();
      expect(workspaces.get("ws_refund")!.metadata[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({
        id: "dave",
      });

      // Alice refreshing triage no longer sees the pending-team handoff blocker
      const aliceAfterClaim = await invoke(teamCollabTriageSnapshotRpc, {
        memberId: "alice",
        includeIdle: false,
      });
      expect(aliceAfterClaim.items.some((i) => i.workspaceId === "ws_refund")).toBe(false);

      // 8. Dave resolves ann1 -> open count drops and resolved item removed from HANDOFF.md Open Annotations
      const resolved = await invoke(teamCollabHandoffResolveAnnotationRpc, {
        workspaceId: "ws_refund",
        annotationId: ann1.annotation.annotationId,
        status: "resolved",
        actorId: "dave",
        resolutionNote: "Added guard for negative amount",
      });
      expect(resolved.openAnnotationCount).toBe(1);
      expect(resolved.openActionRequiredCount).toBe(1);
      expect(resolved.mirrorSynced).toBe(true);

      const mirrorAfterResolve = fs.readFileSync(mirrorPath, "utf8");
      expect(mirrorAfterResolve).not.toContain("Reject negative amount");
      expect(mirrorAfterResolve).toContain("Add idempotency key check");
      expect(git(worktreeDir, ["status", "--porcelain"])).toBe("");

      // 9. Detail RPC reflects all 3 hops and both annotations
      const finalDetail = await invoke(teamCollabHandoffDetailRpc, {
        workspaceId: "ws_refund",
        actorMemberId: "dave",
      });
      expect(finalDetail.events.map((e) => e.seq)).toEqual([3, 2, 1]);
      expect(finalDetail.annotations).toHaveLength(2);
      expect(finalDetail.openAnnotationCount).toBe(1);
      expect(finalDetail.openActionRequiredCount).toBe(1);
    } finally {
      dispose();
    }
  });

  it("handles direct member handoff, rejects stale expectedHandoffId conflicts, and preserves sqlite state when .paseo is a symlink", async () => {
    const { invoke, dispose } = setupPluginHarness();
    try {
      await invoke(teamCollabMemberUpsertRpc, {
        member: {
          id: "alice",
          name: "Alice",
          email: "alice@team.local",
          teams: ["be"],
          enabled: true,
        },
        credentials: {},
      });
      await invoke(teamCollabMemberUpsertRpc, {
        member: { id: "bob", name: "Bob", email: "bob@team.local", teams: ["fe"], enabled: true },
        credentials: {},
      });
      await invoke(teamCollabMemberUpsertRpc, {
        member: {
          id: "carol",
          name: "Carol",
          email: "carol@team.local",
          teams: ["qa"],
          enabled: true,
        },
        credentials: {},
      });

      await invoke(teamCollabWorkspaceAssignRpc, { workspaceId: "ws_refund", memberId: "alice" });

      // Direct member handoff to Bob
      const h1 = await invoke(teamCollabHandoffCreateRpc, {
        workspaceId: "ws_refund",
        targetKind: "member",
        targetMemberId: "bob",
        note: "Please review frontend integration",
        actorMemberId: "alice",
      });
      expect(h1.ok).toBe(true);
      expect(h1.owner?.id).toBe("bob");
      expect(h1.pendingTeam).toBeNull();

      // Bob sees direct handoff in triage
      const bobTriage = await invoke(teamCollabTriageSnapshotRpc, {
        memberId: "bob",
        includeIdle: false,
      });
      expect(bobTriage.items.find((i) => i.workspaceId === "ws_refund")?.stage).toBe("handoff");

      // Concurrent handoff with same expectedHandoffId -> one succeeds, one gets handoff_changed conflict
      const [r1, r2] = await Promise.all([
        invoke(teamCollabHandoffCreateRpc, {
          workspaceId: "ws_refund",
          targetKind: "member",
          targetMemberId: "carol",
          actorMemberId: "bob",
          expectedHandoffId: h1.event!.handoffId,
        }),
        invoke(teamCollabHandoffCreateRpc, {
          workspaceId: "ws_refund",
          targetKind: "member",
          targetMemberId: "alice",
          actorMemberId: "bob",
          expectedHandoffId: h1.event!.handoffId,
        }),
      ]);
      expect(r1.ok).toBe(true);
      expect(r1.owner?.id).toBe("carol");
      expect(r2.ok).toBe(false);
      expect(r2.conflict?.reason).toBe("handoff_changed");

      // Replace .paseo with a symlink pointing outside worktree -> annotation still persists with mirrorSynced: false
      fs.rmSync(path.join(worktreeDir, ".paseo"), { recursive: true, force: true });
      const outside = path.join(tempRoot, "evil-outside");
      fs.mkdirSync(outside, { recursive: true });
      fs.symlinkSync(outside, path.join(worktreeDir, ".paseo"));

      const ann = await invoke(teamCollabHandoffAnnotateRpc, {
        workspaceId: "ws_refund",
        anchorType: "general",
        anchorKey: "review",
        kind: "note",
        body: "Saved in sqlite even when mirror is blocked by symlink",
        authorId: "carol",
      });
      expect(ann.mirrorSynced).toBe(false);
      expect(ann.openAnnotationCount).toBe(1);
      expect(fs.existsSync(path.join(outside, "HANDOFF.md"))).toBe(false);

      const detail = await invoke(teamCollabHandoffDetailRpc, {
        workspaceId: "ws_refund",
      });
      expect(detail.annotations).toHaveLength(1);
    } finally {
      dispose();
    }
  });

  it("serializes concurrent annotations, claim, and follow-up handoffs in one workspace lane and advances committed handoff version on claim", async () => {
    const { invoke, dispose } = setupPluginHarness();
    try {
      await invoke(teamCollabMemberUpsertRpc, {
        member: {
          id: "alice",
          name: "Alice",
          email: "alice@team.local",
          teams: ["be"],
          enabled: true,
        },
        credentials: {},
      });
      await invoke(teamCollabMemberUpsertRpc, {
        member: { id: "bob", name: "Bob", email: "bob@team.local", teams: ["fe"], enabled: true },
        credentials: {},
      });
      await invoke(teamCollabMemberUpsertRpc, {
        member: {
          id: "carol",
          name: "Carol",
          email: "carol@team.local",
          teams: ["qa"],
          enabled: true,
        },
        credentials: {},
      });

      await invoke(teamCollabWorkspaceAssignRpc, { workspaceId: "ws_refund", memberId: "alice" });

      // 1. Hand off to @team:qa
      const hop1 = await invoke(teamCollabHandoffCreateRpc, {
        workspaceId: "ws_refund",
        targetKind: "team",
        targetTeamId: "qa",
        note: "Initial handoff to QA",
        actorMemberId: "alice",
      });
      expect(hop1.ok).toBe(true);
      const poolHandoffId = hop1.event!.handoffId;

      // 2. Concurrent annotations on the same workspace must be serialized so mirror never loses any open annotation
      const [a1, a2, a3] = await Promise.all([
        invoke(teamCollabHandoffAnnotateRpc, {
          workspaceId: "ws_refund",
          anchorType: "file",
          anchorKey: "refund.ts",
          kind: "action_required",
          body: "Concurrent note alpha",
          authorId: "carol",
        }),
        invoke(teamCollabHandoffAnnotateRpc, {
          workspaceId: "ws_refund",
          anchorType: "section",
          anchorKey: "summary",
          kind: "question",
          body: "Concurrent note beta",
          authorId: "carol",
        }),
        invoke(teamCollabHandoffAnnotateRpc, {
          workspaceId: "ws_refund",
          anchorType: "general",
          anchorKey: "qa",
          kind: "note",
          body: "Concurrent note gamma",
          authorId: "bob",
        }),
      ]);
      expect(a1.mirrorSynced).toBe(true);
      expect(a2.mirrorSynced).toBe(true);
      expect(a3.mirrorSynced).toBe(true);

      const mirrorPath = path.join(worktreeDir, ".paseo", "HANDOFF.md");
      const mirrorAfterAnnotate = fs.readFileSync(mirrorPath, "utf8");
      expect(mirrorAfterAnnotate).toContain("Concurrent note alpha");
      expect(mirrorAfterAnnotate).toContain("Concurrent note beta");
      expect(mirrorAfterAnnotate).toContain("Concurrent note gamma");

      // 3. Carol claims from @team:qa -> advances committed handoff version to claim event's handoffId
      const claimRes = await invoke(teamCollabHandoffClaimRpc, {
        workspaceId: "ws_refund",
        memberId: "carol",
        expectedHandoffId: poolHandoffId,
      });
      expect(claimRes.claimed).toBe(true);
      expect(claimRes.event?.handoffId).toBeTruthy();
      expect(claimRes.event?.handoffId).not.toBe(poolHandoffId);

      // 4. Immediate follow-up handoff using the STALE pre-claim handoffId must be rejected with handoff_changed
      const staleFollowUp = await invoke(teamCollabHandoffCreateRpc, {
        workspaceId: "ws_refund",
        targetKind: "team",
        targetTeamId: "be",
        actorMemberId: "carol",
        expectedHandoffId: poolHandoffId,
      });
      expect(staleFollowUp.ok).toBe(false);
      expect(staleFollowUp.conflict?.reason).toBe("handoff_changed");
      expect(staleFollowUp.conflict?.currentHandoffId).toBe(claimRes.event!.handoffId);

      // 5. Concurrent follow-up handoffs with the fresh post-claim handoffId: only one succeeds, other conflicts
      const [fresh1, fresh2] = await Promise.all([
        invoke(teamCollabHandoffCreateRpc, {
          workspaceId: "ws_refund",
          targetKind: "team",
          targetTeamId: "be",
          actorMemberId: "carol",
          expectedHandoffId: claimRes.event!.handoffId,
        }),
        invoke(teamCollabHandoffCreateRpc, {
          workspaceId: "ws_refund",
          targetKind: "member",
          targetMemberId: "bob",
          actorMemberId: "carol",
          expectedHandoffId: claimRes.event!.handoffId,
        }),
      ]);
      expect(fresh1.ok).toBe(true);
      expect(fresh2.ok).toBe(false);
      expect(fresh2.conflict?.reason).toBe("handoff_changed");

      // 6. Resolve annotation concurrently with another annotation and verify final mirror matches sqlite
      const [resAlpha, addDelta] = await Promise.all([
        invoke(teamCollabHandoffResolveAnnotationRpc, {
          workspaceId: "ws_refund",
          annotationId: a1.annotation.annotationId,
          status: "resolved",
          actorId: "alice",
          resolutionNote: "Fixed alpha",
        }),
        invoke(teamCollabHandoffAnnotateRpc, {
          workspaceId: "ws_refund",
          anchorType: "general",
          anchorKey: "followup",
          kind: "note",
          body: "Concurrent note delta",
          authorId: "alice",
        }),
      ]);
      expect(resAlpha.mirrorSynced).toBe(true);
      expect(addDelta.mirrorSynced).toBe(true);

      const finalMirror = fs.readFileSync(mirrorPath, "utf8");
      expect(finalMirror).not.toContain("Concurrent note alpha");
      expect(finalMirror).toContain("Concurrent note beta");
      expect(finalMirror).toContain("Concurrent note gamma");
      expect(finalMirror).toContain("Concurrent note delta");
    } finally {
      dispose();
    }
  });
});
