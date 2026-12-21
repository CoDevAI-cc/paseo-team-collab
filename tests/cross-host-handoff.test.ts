import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.js";
import {
  CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_COLOR_META_KEY,
  TEAM_COLLAB_DISPATCHED_BOT_META_KEY,
  TEAM_COLLAB_ICON_META_KEY,
  TEAM_COLLAB_LINEAGE_ID_META_KEY,
  TEAM_COLLAB_MIGRATED_TO_META_KEY,
  TEAM_COLLAB_NOTE_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  decodeCrossHostChunkFrame,
  parseWorkspaceDispatchedBotMetadata,
  teamCollabHandoffCrossHostProbeRpc,
  teamCollabHandoffCrossHostUnlockRpc,
  teamCollabHandoffDetailRpc,
  teamCollabSidebarSnapshotRpc,
  type TeamCollabPolicies,
} from "../shared/contracts.js";
import { AttributionGuard } from "../server/attribution-guard.js";
import { CrossHostHandoffCoordinator } from "../server/cross-host-handoff.js";
import { GitConfigurator } from "../server/git-configurator.js";
import { CacheWarmthInspector } from "../server/cache-warmth.js";
import { SecretStore } from "../server/secret-store.js";
import { TriageMonitor } from "../server/triage-monitor.js";
import { UsageLedger } from "../server/usage-ledger.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Test Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Test Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
    },
  }).trim();
}

describe("CrossHostHandoffCoordinator", () => {
  let tempRoot: string;
  let dataDir: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cross-host-coord-"));
    dataDir = path.join(tempRoot, "plugin-data", "team-collab");
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("initializes tmp directory with 0700 permissions and cleans up expired >10m temp entries on startup", () => {
    const tmpDir = path.join(dataDir, "tmp");
    const staleDir = path.join(tmpDir, "exports", "exp_stale");
    const freshDir = path.join(tmpDir, "exports", "exp_fresh");
    fs.mkdirSync(staleDir, { recursive: true });
    fs.mkdirSync(freshDir, { recursive: true });
    const staleFile = path.join(staleDir, "package.tar.gz");
    const freshFile = path.join(freshDir, "package.tar.gz");
    fs.writeFileSync(staleFile, "stale");
    fs.writeFileSync(freshFile, "fresh");
    const oldTime = new Date(Date.now() - 11 * 60_000);
    fs.utimesSync(staleFile, oldTime, oldTime);
    fs.utimesSync(staleDir, oldTime, oldTime);

    const secretStore = new SecretStore({ dataDir });
    const gitConfigurator = new GitConfigurator({ secretStore });
    const policies: TeamCollabPolicies = { ...DEFAULT_TEAM_COLLAB_SETTINGS };
    const usageLedger = new UsageLedger({ dataDir });
    const attributionGuard = new AttributionGuard({
      secretStore,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const triageMonitor = new TriageMonitor({
      usageLedger,
      cacheWarmth: new CacheWarmthInspector(),
      getPolicies: () => policies,
    });

    new CrossHostHandoffCoordinator({
      secretStore,
      usageLedger,
      attributionGuard,
      triageMonitor,
      getPolicies: () => policies,
      getRosterMembers: () => [],
      resolveHostIdentity: async () => ({
        hostId: "host_a",
        hostLabel: "Host A",
        connectedHostIds: [],
      }),
    });

    expect(fs.statSync(tmpDir).mode & 0o777).toBe(0o700);
    expect(fs.existsSync(staleDir)).toBe(false);
    expect(fs.existsSync(freshFile)).toBe(true);
    usageLedger.close();
  });

  it("handles probe, preflight (with repo_mismatch & dual matching), async export job, and PCH1 binary + Base64 chunking <= 2 MiB", async () => {
    const bareOrigin = path.join(tempRoot, "origin.git");
    fs.mkdirSync(bareOrigin, { recursive: true });
    git(bareOrigin, ["init", "--bare", "-b", "main"]);

    const srcRepo = path.join(tempRoot, "src-repo");
    git(tempRoot, ["clone", bareOrigin, "src-repo"]);
    fs.writeFileSync(path.join(srcRepo, "README.md"), "hello\n");
    git(srcRepo, ["add", "README.md"]);
    git(srcRepo, ["commit", "-m", "init"]);
    git(srcRepo, ["push", "-u", "origin", "main"]);
    git(srcRepo, ["checkout", "-b", "feat/chunked"]);
    // Create a ~2.3 MiB untracked file so archive exceeds 1 chunk (or 2+ chunks with smaller chunkSizeBytes)
    fs.writeFileSync(path.join(srcRepo, "payload.txt"), "A".repeat(400_000));

    const otherRepo = path.join(tempRoot, "other-repo");
    fs.mkdirSync(otherRepo, { recursive: true });
    git(otherRepo, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(otherRepo, "other.txt"), "other\n");
    git(otherRepo, ["add", "other.txt"]);
    git(otherRepo, ["commit", "-m", "other"]);

    const secretStore = new SecretStore({ dataDir });
    secretStore.upsertMember(
      { id: "alice", name: "Alice", email: "alice@corp.local", teams: ["be"], enabled: true },
      {},
    );
    const gitConfigurator = new GitConfigurator({ secretStore });
    const policies: TeamCollabPolicies = { ...DEFAULT_TEAM_COLLAB_SETTINGS };
    const usageLedger = new UsageLedger({
      dataDir,
      getRosterMembers: () => secretStore.getEffectiveRoster([]),
    });
    const attributionGuard = new AttributionGuard({
      secretStore,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const triageMonitor = new TriageMonitor({
      usageLedger,
      cacheWarmth: new CacheWarmthInspector(),
      getPolicies: () => policies,
    });

    const coord = new CrossHostHandoffCoordinator({
      secretStore,
      usageLedger,
      attributionGuard,
      triageMonitor,
      getPolicies: () => policies,
      getRosterMembers: () => secretStore.getEffectiveRoster([]),
      resolveHostIdentity: async () => ({
        hostId: "host_a",
        hostLabel: "Host A",
        connectedHostIds: ["host_b"],
      }),
    });

    const wsMap = new Map<
      string,
      {
        id: string;
        cwd: string;
        projectKind: string;
        workspaceKind: string;
        metadata: Record<string, unknown>;
      }
    >([
      [
        "ws_src",
        { id: "ws_src", cwd: srcRepo, projectKind: "git", workspaceKind: "worktree", metadata: {} },
      ],
      [
        "ws_nongit",
        {
          id: "ws_nongit",
          cwd: tempRoot,
          projectKind: "non_git",
          workspaceKind: "directory",
          metadata: {},
        },
      ],
    ]);
    const mockPaseo = {
      projects: {
        list: async () => ({
          requestId: "r1",
          projects: [
            {
              projectId: "proj_other",
              projectDisplayName: "Other",
              projectRootPath: otherRepo,
              projectKind: "git",
            },
            {
              projectId: "proj_match",
              projectDisplayName: "Match",
              projectRootPath: srcRepo,
              projectKind: "git",
            },
          ],
        }),
      },
      workspaces: {
        list: async () => ({
          requestId: "r2",
          entries: Array.from(wsMap.values()).map((w) => ({
            id: w.id,
            projectId: "proj_match",
            projectDisplayName: "Match",
            projectRootPath: w.cwd,
            workspaceDirectory: w.cwd,
            projectKind: w.projectKind,
            workspaceKind: w.workspaceKind,
            name: w.id,
            metadata: w.metadata,
            archivingAt: null,
            status: "active",
            statusEnteredAt: null,
            activityAt: null,
            scripts: [],
            gitRuntime: null,
            githubRuntime: null,
          })),
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: (id: string) => {
          const w = wsMap.get(id);
          return {
            id,
            current: () =>
              w
                ? {
                    id: w.id,
                    workspaceDirectory: w.cwd,
                    projectRootPath: w.cwd,
                    projectKind: w.projectKind,
                    workspaceKind: w.workspaceKind,
                    metadata: w.metadata,
                  }
                : null,
            refresh: async () =>
              w
                ? {
                    id: w.id,
                    workspaceDirectory: w.cwd,
                    projectRootPath: w.cwd,
                    projectKind: w.projectKind,
                    workspaceKind: w.workspaceKind,
                    metadata: w.metadata,
                  }
                : null,
          };
        },
      },
      agents: { list: async () => ({ entries: [] }) },
      terminals: { list: async () => ({ entries: [], requestId: "t1" }) },
    } as unknown as Parameters<CrossHostHandoffCoordinator["probe"]>[1];

    // 1. Probe non-git vs valid git
    const nonGitProbe = await coord.probe({ workspaceId: "ws_nongit" }, mockPaseo);
    expect(nonGitProbe.ok).toBe(false);
    expect(nonGitProbe.errorCode).toBe("not_git_repository");

    const okProbe = await coord.probe({ workspaceId: "ws_src" }, mockPaseo);
    expect(okProbe.ok).toBe(true);
    expect(okProbe.eligible).toBe(true);
    expect(okProbe.chunkSizeBytes).toBe(CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES);
    expect(okProbe.fingerprint?.currentBranch).toBe("feat/chunked");

    // 2. Preflight mismatch vs match
    const mismatchPreflight = await coord.preflight(
      {
        sourceFingerprint: okProbe.fingerprint!,
        targetProjectId: "proj_other",
      },
      mockPaseo,
    );
    expect(mismatchPreflight.ok).toBe(false);
    expect(mismatchPreflight.errorCode).toBe("repo_mismatch");

    const okPreflight = await coord.preflight(
      {
        sourceFingerprint: okProbe.fingerprint!,
        sourceMemberId: "alice",
      },
      mockPaseo,
    );
    expect(okPreflight.ok).toBe(true);
    expect(okPreflight.recommendedProjectId).toBe("proj_match");
    expect(okPreflight.suggestedTargetMemberId).toBe("alice");
    expect(okPreflight.targetKnownBranchShas).toContain(okProbe.fingerprint!.headSha);
    expect(okPreflight.targetHeadSha).toBe(okProbe.fingerprint!.headSha);

    const newProjPreflight = await coord.preflight(
      {
        sourceFingerprint: okProbe.fingerprint!,
        newProjectPath: path.join(tempRoot, "brand-new-clone"),
      },
      mockPaseo,
    );
    expect(newProjPreflight.ok).toBe(true);
    expect(newProjPreflight.targetKnownBranchShas).toEqual([]);
    expect(newProjPreflight.targetHeadSha).toBeNull();

    // 3. Export start -> job status -> pull chunks (PCH1 binary + Base64) -> stage
    const exportStart = await coord.startExport(
      {
        workspaceId: "ws_src",
        chunkSizeBytes: 2048,
        interruptRunning: false,
      },
      mockPaseo,
    );
    expect(exportStart.ok).toBe(true);
    expect(exportStart.jobId).toBeTruthy();

    let jobStatus = await coord.getJobStatus({ jobId: exportStart.jobId! });
    for (
      let i = 0;
      i < 40 && (jobStatus.status === "queued" || jobStatus.status === "running");
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 25));
      jobStatus = await coord.getJobStatus({ jobId: exportStart.jobId! });
    }
    expect(jobStatus.status).toBe("succeeded");
    expect(jobStatus.manifest).toBeTruthy();
    const manifest = jobStatus.manifest!;
    expect(manifest.totalChunks).toBeGreaterThanOrEqual(1);

    // Pull chunk 0 as PCH1 binary and stage via stageArchiveChunkBin, and remaining via Base64
    for (let idx = 0; idx < manifest.totalChunks; idx += 1) {
      if (idx === 0) {
        const frame = await coord.pullArchiveChunkBin({
          exportId: manifest.exportId,
          transferId: manifest.transferId,
          chunkIndex: idx,
        });
        expect(frame).toBeInstanceOf(Uint8Array);
        const decoded = decodeCrossHostChunkFrame(frame);
        expect(decoded.header.transferId).toBe(manifest.transferId);
        const stageRes = await coord.stageArchiveChunkBin(frame);
        expect(stageRes.ok).toBe(true);
        if (manifest.totalChunks === 1) {
          expect(stageRes.complete).toBe(true);
        }
      } else {
        const pulled = await coord.pullArchiveChunk({
          exportId: manifest.exportId,
          chunkIndex: idx,
          encoding: "base64",
        });
        expect(pulled.ok).toBe(true);
        const stageRes = await coord.stageArchiveChunk({
          transferId: manifest.transferId,
          chunkIndex: idx,
          totalChunks: manifest.totalChunks,
          chunkSha256: pulled.chunkSha256!,
          chunkBase64: pulled.chunkBase64!,
          expectedArchiveSha256: manifest.archiveSha256 ?? undefined,
          expectedArchiveSizeBytes: manifest.archiveSizeBytes,
        });
        expect(stageRes.ok).toBe(true);
        if (idx === manifest.totalChunks - 1) {
          expect(stageRes.complete).toBe(true);
        }
      }
    }

    usageLedger.close();
  });

  it("handles TOCTOU source_modified_during_transfer, commit_source lock & archiveSource, manual unlock, reuse_lineage vs Terminal PTY fallback, and rollback on failure", async () => {
    const bareOrigin = path.join(tempRoot, "origin2.git");
    fs.mkdirSync(bareOrigin, { recursive: true });
    git(bareOrigin, ["init", "--bare", "-b", "main"]);

    const repoA = path.join(tempRoot, "repo-a");
    git(tempRoot, ["clone", bareOrigin, "repo-a"]);
    fs.writeFileSync(path.join(repoA, "app.ts"), "export const x = 1;\n");
    git(repoA, ["add", "app.ts"]);
    git(repoA, ["commit", "-m", "c1"]);
    const c1 = git(repoA, ["rev-parse", "HEAD"]);
    git(repoA, ["push", "-u", "origin", "main"]);

    const wtA = path.join(tempRoot, "wt-a");
    git(repoA, ["worktree", "add", "-b", "feat/round", wtA, c1]);
    fs.writeFileSync(path.join(wtA, "feat.ts"), "export const f = 1;\n");
    git(wtA, ["add", "feat.ts"]);
    git(wtA, ["commit", "-m", "c2"]);
    const c2 = git(wtA, ["rev-parse", "HEAD"]);

    // Host B clone
    const repoB = path.join(tempRoot, "repo-b");
    git(tempRoot, ["clone", bareOrigin, "repo-b"]);
    git(repoB, ["checkout", "--detach", "HEAD"]);

    const dataDirA = path.join(tempRoot, "host-a-data");
    const dataDirB = path.join(tempRoot, "host-b-data");
    const storeA = new SecretStore({ dataDir: dataDirA });
    const storeB = new SecretStore({ dataDir: dataDirB });
    storeA.upsertMember(
      { id: "alice", name: "Alice", email: "alice@a.local", teams: ["be"], enabled: true },
      {},
    );
    storeB.upsertMember(
      { id: "carol", name: "Carol", email: "carol@b.local", teams: ["qa"], enabled: true },
      {},
    );

    const policies: TeamCollabPolicies = { ...DEFAULT_TEAM_COLLAB_SETTINGS };
    const ledgerA = new UsageLedger({
      dataDir: dataDirA,
      getRosterMembers: () => storeA.getEffectiveRoster([]),
    });
    const ledgerB = new UsageLedger({
      dataDir: dataDirB,
      getRosterMembers: () => storeB.getEffectiveRoster([]),
    });
    const guardA = new AttributionGuard({
      secretStore: storeA,
      gitConfigurator: new GitConfigurator({ secretStore: storeA }),
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const guardB = new AttributionGuard({
      secretStore: storeB,
      gitConfigurator: new GitConfigurator({ secretStore: storeB }),
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const triageA = new TriageMonitor({
      usageLedger: ledgerA,
      cacheWarmth: new CacheWarmthInspector(),
      getPolicies: () => policies,
    });
    const triageB = new TriageMonitor({
      usageLedger: ledgerB,
      cacheWarmth: new CacheWarmthInspector(),
      getPolicies: () => policies,
    });

    const coordA = new CrossHostHandoffCoordinator({
      secretStore: storeA,
      usageLedger: ledgerA,
      attributionGuard: guardA,
      triageMonitor: triageA,
      getPolicies: () => policies,
      getRosterMembers: () => storeA.getEffectiveRoster([]),
      resolveHostIdentity: async () => ({
        hostId: "host_a",
        hostLabel: "Host A",
        connectedHostIds: ["host_b"],
      }),
      jobPollIntervalMs: 15,
    });
    const coordB = new CrossHostHandoffCoordinator({
      secretStore: storeB,
      usageLedger: ledgerB,
      attributionGuard: guardB,
      triageMonitor: triageB,
      getPolicies: () => policies,
      getRosterMembers: () => storeB.getEffectiveRoster([]),
      resolveHostIdentity: async () => ({
        hostId: "host_b",
        hostLabel: "Host B",
        connectedHostIds: ["host_a"],
      }),
      jobPollIntervalMs: 15,
    });

    let globalWtCounter = 0;
    const createMockPaseo = (
      workspaces: Map<
        string,
        {
          id: string;
          projectId: string;
          cwd: string;
          branch?: string;
          metadata: Record<string, unknown>;
          archived?: boolean;
        }
      >,
      projects: Array<{
        projectId: string;
        projectDisplayName: string;
        projectRootPath: string;
        projectKind: string;
      }>,
      terminals: Array<{ id: string; workspaceId: string }> = [],
      failOnCreateWorkspace = false,
    ) => {
      const makeHandle = (id: string) => ({
        id,
        get projectId() {
          return workspaces.get(id)?.projectId ?? null;
        },
        get directory() {
          return workspaces.get(id)?.cwd ?? null;
        },
        current: () => {
          const w = workspaces.get(id);
          return w
            ? {
                id: w.id,
                projectId: w.projectId,
                projectKind: "git",
                workspaceKind: "worktree",
                workspaceDirectory: w.cwd,
                projectRootPath: w.cwd,
                branch: w.branch,
                metadata: w.metadata,
                archivingAt: w.archived ? "2026-11-30T00:00:00.000Z" : null,
              }
            : null;
        },
        refresh: async () => makeHandle(id).current(),
        setMetadata: async (patch: Record<string, unknown>) => {
          const w = workspaces.get(id);
          if (!w) return;
          for (const [k, v] of Object.entries(patch)) {
            if (v === null) delete w.metadata[k];
            else w.metadata[k] = v;
          }
        },
        setLabel: async () => ({ labels: [] }),
      });

      return {
        projects: { list: async () => ({ requestId: "p1", projects }) },
        workspaces: {
          list: async () => ({
            requestId: "w1",
            entries: Array.from(workspaces.values())
              .filter((w) => !w.archived)
              .map((w) => ({
                id: w.id,
                projectId: w.projectId,
                projectDisplayName: "Repo",
                projectRootPath: w.cwd,
                workspaceDirectory: w.cwd,
                projectKind: "git",
                workspaceKind: "worktree",
                name: w.id,
                branch: w.branch,
                metadata: w.metadata,
                archivingAt: null,
              })),
            pageInfo: { hasMore: false, nextCursor: null },
          }),
          ref: (id: string) => makeHandle(id),
          create: async (opts: {
            source: { cwd: string; projectId?: string; refName?: string };
            title?: string;
            metadata?: Record<string, unknown>;
          }) => {
            if (failOnCreateWorkspace) {
              throw new Error("Simulated workspaces.create failure");
            }
            globalWtCounter += 1;
            const wsId = `ws_created_${globalWtCounter}`;
            const wtPath = path.join(path.dirname(opts.source.cwd), `wt_${globalWtCounter}`);
            git(opts.source.cwd, ["worktree", "add", wtPath, opts.source.refName!]);
            workspaces.set(wsId, {
              id: wsId,
              projectId: opts.source.projectId ?? "proj_new",
              cwd: wtPath,
              branch: opts.source.refName,
              metadata: { ...opts.metadata },
            });
            return makeHandle(wsId);
          },
          archive: async (wsId: string) => {
            const w = workspaces.get(wsId);
            if (w) w.archived = true;
            return {
              requestId: "arch",
              workspaceId: wsId,
              archivedAt: new Date().toISOString(),
              error: null,
            };
          },
        },
        agents: { list: async () => ({ entries: [] }) },
        terminals: {
          list: async (opts?: { workspaceId?: string }) => ({
            requestId: "t1",
            entries: opts?.workspaceId
              ? terminals.filter((t) => t.workspaceId === opts.workspaceId)
              : terminals,
          }),
        },
      } as unknown as Parameters<CrossHostHandoffCoordinator["startImport"]>[1];
    };

    const wsMapA = new Map<
      string,
      {
        id: string;
        projectId: string;
        cwd: string;
        branch?: string;
        metadata: Record<string, unknown>;
        archived?: boolean;
      }
    >([
      [
        "ws_a",
        {
          id: "ws_a",
          projectId: "proj_a",
          cwd: wtA,
          branch: "feat/round",
          metadata: {
            [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_rt_1",
            [TEAM_COLLAB_OWNER_META_KEY]: {
              id: "alice",
              name: "Alice",
              email: "alice@a.local",
              kind: "member",
              assignedAt: "2026-11-30T00:00:00.000Z",
            },
            [TEAM_COLLAB_NOTE_META_KEY]: "Carry note",
            [TEAM_COLLAB_ICON_META_KEY]: "Rocket",
            [TEAM_COLLAB_COLOR_META_KEY]: "blue",
          },
        },
      ],
    ]);
    const paseoA = createMockPaseo(wsMapA, [
      {
        projectId: "proj_a",
        projectDisplayName: "Repo A",
        projectRootPath: repoA,
        projectKind: "git",
      },
    ]);

    const wsMapB = new Map<
      string,
      {
        id: string;
        projectId: string;
        cwd: string;
        branch?: string;
        metadata: Record<string, unknown>;
        archived?: boolean;
      }
    >();
    const paseoB = createMockPaseo(wsMapB, [
      {
        projectId: "proj_b",
        projectDisplayName: "Repo B",
        projectRootPath: repoB,
        projectKind: "git",
      },
    ]);

    // 1. Export from A -> Stage on B -> Import on B
    const expA = await coordA.startExport(
      {
        workspaceId: "ws_a",
        transferId: "xfr_ab",
        chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
        interruptRunning: false,
      },
      paseoA,
    );
    expect(expA.ok).toBe(true);
    let expJob = await coordA.getJobStatus({ jobId: expA.jobId! });
    for (let i = 0; i < 40 && expJob.status !== "succeeded"; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      expJob = await coordA.getJobStatus({ jobId: expA.jobId! });
    }
    const manifestAB = expJob.manifest!;
    for (let i = 0; i < manifestAB.totalChunks; i += 1) {
      const frame = await coordA.pullArchiveChunkBin({
        exportId: manifestAB.exportId,
        chunkIndex: i,
      });
      await coordB.stageArchiveChunkBin(frame);
    }

    const impB = await coordB.startImport(
      {
        transferId: "xfr_ab",
        manifest: manifestAB,
        targetMode: "existing_project",
        targetProjectId: "proj_b",
        collaboration: {
          lineageId: "lin_rt_1",
          sourceHostId: "host_a",
          sourceHostLabel: "Host A",
          sourceWorkspaceId: "ws_a",
          note: "Carry note",
          icon: "Rocket",
          color: "blue",
          checklist: [],
          actorMemberId: "alice",
          actorMemberName: "Alice",
          targetKind: "member",
          targetMemberId: "carol",
          events: [],
          annotations: [],
        },
      },
      paseoB,
    );
    expect(impB.ok).toBe(true);
    let impJob = await coordB.getJobStatus({ jobId: impB.jobId! });
    for (let i = 0; i < 40 && (impJob.status === "queued" || impJob.status === "running"); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      impJob = await coordB.getJobStatus({ jobId: impB.jobId! });
    }
    expect(impJob.status).toBe("succeeded");
    expect(impJob.importResult?.targetCommitSha).toBe(c2);
    expect(impJob.importResult?.mirrorSynced).toBe(true);
    const createdWsB = wsMapB.get(impJob.importResult!.targetWorkspaceId)!;
    expect(createdWsB.metadata[TEAM_COLLAB_LINEAGE_ID_META_KEY]).toBe("lin_rt_1");
    expect(createdWsB.metadata[TEAM_COLLAB_NOTE_META_KEY]).toBe("Carry note");
    expect(fs.existsSync(path.join(createdWsB.cwd, ".paseo", "HANDOFF.md"))).toBe(true);

    // Idempotent duplicate startImport returns succeeded without creating a second workspace
    const dupImpB = await coordB.startImport(
      {
        transferId: "xfr_ab",
        manifest: manifestAB,
        targetMode: "existing_project",
        targetProjectId: "proj_b",
        collaboration: {
          lineageId: "lin_rt_1",
          sourceHostId: "host_a",
          sourceWorkspaceId: "ws_a",
          checklist: [],
          targetKind: "member",
          targetMemberId: "carol",
          events: [],
          annotations: [],
        },
      },
      paseoB,
    );
    expect(dupImpB.ok).toBe(true);
    expect(wsMapB.size).toBe(1);

    // 2. TOCTOU protection on commitSource
    fs.writeFileSync(path.join(wtA, "tamper.txt"), "edited during transfer\n");
    const toctouRes = await coordA.commitSource(
      {
        workspaceId: "ws_a",
        transferId: "xfr_ab",
        lineageId: "lin_rt_1",
        expectedSourceDigest: manifestAB.sourceDigest,
        targetHostId: "host_b",
        targetHostLabel: "Host B",
        targetWorkspaceId: createdWsB.id,
        targetBranch: "feat/round",
        targetCommitSha: c2,
        archiveSource: false,
      },
      paseoA,
    );
    expect(toctouRes.ok).toBe(false);
    expect(toctouRes.errorCode).toBe("source_modified_during_transfer");
    fs.rmSync(path.join(wtA, "tamper.txt"));

    // Clean commitSource locks ws_a with migrated-to
    const commitOk = await coordA.commitSource(
      {
        workspaceId: "ws_a",
        transferId: "xfr_ab",
        lineageId: "lin_rt_1",
        expectedSourceDigest: manifestAB.sourceDigest,
        targetHostId: "host_b",
        targetHostLabel: "Host B",
        targetWorkspaceId: createdWsB.id,
        targetBranch: "feat/round",
        targetCommitSha: c2,
        archiveSource: false,
      },
      paseoA,
    );
    expect(commitOk.ok).toBe(true);
    expect(wsMapA.get("ws_a")!.metadata[TEAM_COLLAB_MIGRATED_TO_META_KEY]).toBeTruthy();

    // 3. Round-trip B -> A with Terminal PTY on ws_a blocks reuse -> suffix branch!
    fs.writeFileSync(path.join(createdWsB.cwd, "from_b.ts"), "export const b = 2;\n");
    git(createdWsB.cwd, ["add", "from_b.ts"]);
    git(createdWsB.cwd, ["commit", "-m", "c3 on B"]);
    const c3 = git(createdWsB.cwd, ["rev-parse", "HEAD"]);

    const expB = await coordB.startExport(
      {
        workspaceId: createdWsB.id,
        transferId: "xfr_ba_term",
        chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
        interruptRunning: false,
      },
      paseoB,
    );
    let expJobB = await coordB.getJobStatus({ jobId: expB.jobId! });
    for (let i = 0; i < 40 && expJobB.status !== "succeeded"; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      expJobB = await coordB.getJobStatus({ jobId: expB.jobId! });
    }
    const manifestBA = expJobB.manifest!;
    for (let i = 0; i < manifestBA.totalChunks; i += 1) {
      const frame = await coordB.pullArchiveChunkBin({
        exportId: manifestBA.exportId,
        chunkIndex: i,
      });
      await coordA.stageArchiveChunkBin(frame);
    }

    // With active terminal on ws_a -> suffix
    const paseoAWithTerm = createMockPaseo(
      wsMapA,
      [
        {
          projectId: "proj_a",
          projectDisplayName: "Repo A",
          projectRootPath: repoA,
          projectKind: "git",
        },
      ],
      [{ id: "term_1", workspaceId: "ws_a" }],
    );
    const impWithTerm = await coordA.startImport(
      {
        transferId: "xfr_ba_term",
        manifest: manifestBA,
        targetMode: "existing_project",
        targetProjectId: "proj_a",
        collaboration: {
          lineageId: "lin_rt_1",
          sourceHostId: "host_b",
          sourceWorkspaceId: createdWsB.id,
          checklist: [],
          targetKind: "member",
          targetMemberId: "alice",
          events: [],
          annotations: [],
        },
      },
      paseoAWithTerm,
    );
    let jobTerm = await coordA.getJobStatus({ jobId: impWithTerm.jobId! });
    for (
      let i = 0;
      i < 40 && (jobTerm.status === "queued" || jobTerm.status === "running");
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 20));
      jobTerm = await coordA.getJobStatus({ jobId: impWithTerm.jobId! });
    }
    expect(jobTerm.status).toBe("succeeded");
    expect(jobTerm.importResult?.branchResolution).toBe("suffix");
    expect(jobTerm.importResult?.reusedWorkspace).toBe(false);

    // Without terminal -> clean reuse of ws_a unlocking migrated-to!
    for (let i = 0; i < manifestBA.totalChunks; i += 1) {
      const frame = await coordB.pullArchiveChunkBin({
        exportId: manifestBA.exportId,
        transferId: "xfr_ba_reuse",
        chunkIndex: i,
      });
      await coordA.stageArchiveChunkBin(frame);
    }
    const impReuse = await coordA.startImport(
      {
        transferId: "xfr_ba_reuse",
        manifest: { ...manifestBA, transferId: "xfr_ba_reuse" },
        targetMode: "existing_project",
        targetProjectId: "proj_a",
        collaboration: {
          lineageId: "lin_rt_1",
          sourceHostId: "host_b",
          sourceWorkspaceId: createdWsB.id,
          checklist: [],
          targetKind: "member",
          targetMemberId: "alice",
          events: [],
          annotations: [],
        },
      },
      paseoA,
    );
    let jobReuse = await coordA.getJobStatus({ jobId: impReuse.jobId! });
    for (
      let i = 0;
      i < 40 && (jobReuse.status === "queued" || jobReuse.status === "running");
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 20));
      jobReuse = await coordA.getJobStatus({ jobId: impReuse.jobId! });
    }
    expect(jobReuse.status).toBe("succeeded");
    expect(jobReuse.importResult?.branchResolution).toBe("reuse_lineage");
    expect(jobReuse.importResult?.reusedWorkspace).toBe(true);
    expect(wsMapA.get("ws_a")!.metadata[TEAM_COLLAB_MIGRATED_TO_META_KEY]).toBeUndefined();
    expect(git(wtA, ["rev-parse", "HEAD"])).toBe(c3);

    // 4. Manual unlock + Rollback when workspaces.create fails
    await guardA.lockWorkspaceForMigrationUnlocked(
      {
        workspaceId: "ws_a",
        lineageId: "lin_rt_1",
        migratedTo: {
          targetHostId: "host_b",
          targetHostLabel: "Host B",
          targetWorkspaceId: createdWsB.id,
          targetBranch: "feat/round",
          targetCommitSha: c3,
          lineageId: "lin_rt_1",
          transferId: "xfr_lock",
          migratedAt: new Date().toISOString(),
        },
      },
      paseoA,
    );
    const unlockRes = await coordA.unlock({ workspaceId: "ws_a" }, paseoA);
    expect(unlockRes.ok).toBe(true);
    expect(unlockRes.unlocked).toBe(true);
    expect(wsMapA.get("ws_a")!.metadata[TEAM_COLLAB_MIGRATED_TO_META_KEY]).toBeUndefined();

    // Rollback check on new_project failure
    const failingPaseo = createMockPaseo(new Map(), [], [], true);
    for (let i = 0; i < manifestBA.totalChunks; i += 1) {
      const frame = await coordB.pullArchiveChunkBin({
        exportId: manifestBA.exportId,
        transferId: "xfr_fail_rb",
        chunkIndex: i,
      });
      await coordA.stageArchiveChunkBin(frame);
    }
    const failNewPath = path.join(tempRoot, "rolled-back-clone");
    const impFail = await coordA.startImport(
      {
        transferId: "xfr_fail_rb",
        manifest: { ...manifestBA, transferId: "xfr_fail_rb" },
        targetMode: "new_project",
        newProjectPath: failNewPath,
        collaboration: {
          lineageId: "lin_rb",
          sourceHostId: "host_b",
          sourceWorkspaceId: createdWsB.id,
          checklist: [],
          targetKind: "member",
          targetMemberId: "alice",
          events: [],
          annotations: [],
        },
      },
      failingPaseo,
    );
    let jobFail = await coordA.getJobStatus({ jobId: impFail.jobId! });
    for (
      let i = 0;
      i < 40 && (jobFail.status === "queued" || jobFail.status === "running");
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 20));
      jobFail = await coordA.getJobStatus({ jobId: impFail.jobId! });
    }
    expect(jobFail.status).toBe("failed");
    expect(fs.existsSync(failNewPath)).toBe(false);

    ledgerA.close();
    ledgerB.close();
  });

  it("orchestrates direct transfer via paseo.hosts.client with dispose(), reconciles DAEMON_CONNECTION_LOST via cross_host_status, and exposes all RPCs via index.server.ts", async () => {
    const repoSrc = path.join(tempRoot, "direct-src");
    fs.mkdirSync(repoSrc, { recursive: true });
    git(repoSrc, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoSrc, "index.ts"), "console.log('hi');\n");
    git(repoSrc, ["add", "index.ts"]);
    git(repoSrc, ["commit", "-m", "init"]);
    const headSha = git(repoSrc, ["rev-parse", "HEAD"]);

    const store = new SecretStore({ dataDir });
    store.upsertMember(
      { id: "alice", name: "Alice", email: "alice@a.local", teams: ["be"], enabled: true },
      {},
    );
    const policies: TeamCollabPolicies = { ...DEFAULT_TEAM_COLLAB_SETTINGS };
    const ledger = new UsageLedger({
      dataDir,
      getRosterMembers: () => store.getEffectiveRoster([]),
    });
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator: new GitConfigurator({ secretStore: store }),
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const triage = new TriageMonitor({
      usageLedger: ledger,
      cacheWarmth: new CacheWarmthInspector(),
      getPolicies: () => policies,
    });

    const coord = new CrossHostHandoffCoordinator({
      secretStore: store,
      usageLedger: ledger,
      attributionGuard: guard,
      triageMonitor: triage,
      getPolicies: () => policies,
      getRosterMembers: () => store.getEffectiveRoster([]),
      resolveHostIdentity: async () => ({
        hostId: "host_a",
        hostLabel: "Host A",
        connectedHostIds: ["host_b"],
      }),
      jobPollIntervalMs: 10,
    });

    const disposedCount = vi.fn();
    let pollCalls = 0;
    const remoteImportResult = {
      transferId: "xfr_direct_1",
      lineageId: "lin_direct",
      targetHostId: "host_b",
      targetHostLabel: "Host B",
      targetProjectId: "proj_b",
      targetWorkspaceId: "ws_b_new",
      targetWorkspacePath: "/tmp/ws_b_new",
      targetBranch: "main",
      targetCommitSha: headSha,
      branchResolution: "create" as const,
      reusedWorkspace: false,
      createdNewProject: false,
      mirrorSynced: true,
      launchedAgentId: null,
      completedAt: new Date().toISOString(),
    };

    const mockRemoteClient = {
      dispose: async () => {
        disposedCount();
      },
      plugins: {
        invoke: async (_pluginId: string, method: string, input: unknown) => {
          if (method === "team_collab.handoff.cross_host_probe.request") {
            return {
              ok: true,
              supported: true,
              chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
              supportsBinaryPayloads: true,
            };
          }
          if (method === "team_collab.handoff.cross_host_preflight.request") {
            return {
              ok: true,
              matchedProjects: [],
              recommendedProjectId: "proj_b",
              targetMembers: [],
              targetTeams: [],
            };
          }
          if (method === "team_collab.handoff.cross_host_archive_chunk_stage_bin.request") {
            expect(input).toBeInstanceOf(Uint8Array);
            // Simulate binary unsupported on target -> verify seamless fallback to Base64
            throw new Error("Binary payloads unsupported on remote");
          }
          if (method === "team_collab.handoff.cross_host_archive_chunk_stage.request") {
            return {
              ok: true,
              transferId: "xfr_direct_1",
              chunkIndex: 0,
              receivedChunks: 1,
              totalChunks: 1,
              complete: true,
            };
          }
          if (method === "team_collab.handoff.cross_host_import_start.request") {
            return { ok: true, jobId: "job_remote_1", transferId: "xfr_direct_1" };
          }
          if (method === "team_collab.handoff.cross_host_job_status.request") {
            pollCalls += 1;
            if (pollCalls === 1) {
              const err = new Error("Connection lost during poll") as Error & {
                code?: string;
                outcome?: string;
              };
              err.code = "DAEMON_CONNECTION_LOST";
              err.outcome = "unknown";
              throw err;
            }
            return {
              ok: true,
              found: true,
              jobId: "job_remote_1",
              status: "succeeded",
              importResult: remoteImportResult,
            };
          }
          if (method === "team_collab.handoff.cross_host_status.request") {
            return {
              ok: true,
              found: true,
              transferId: "xfr_direct_1",
              status: "succeeded",
              importResult: remoteImportResult,
            };
          }
          throw new Error(`Unexpected remote method: ${method}`);
        },
      },
    };

    const wsState = {
      id: "ws_direct",
      cwd: repoSrc,
      metadata: { [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_direct" } as Record<string, unknown>,
      archived: false,
    };
    const mockPaseo = {
      hosts: {
        list: async () => ({
          self: { serverId: "host_a", label: "Host A" },
          hosts: [{ serverId: "host_b", label: "Host B", status: "online" }],
        }),
        client: async () => mockRemoteClient,
      },
      workspaces: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({
          id: "ws_direct",
          current: () => ({
            id: wsState.id,
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: wsState.cwd,
            projectRootPath: wsState.cwd,
            metadata: wsState.metadata,
          }),
          refresh: async () => ({
            id: wsState.id,
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: wsState.cwd,
            projectRootPath: wsState.cwd,
            metadata: wsState.metadata,
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete wsState.metadata[k];
              else wsState.metadata[k] = v;
            }
          },
          setLabel: async () => ({ labels: [] }),
        }),
        archive: async () => {
          wsState.archived = true;
          return {
            requestId: "a",
            workspaceId: "ws_direct",
            archivedAt: new Date().toISOString(),
            error: null,
          };
        },
      },
      agents: { list: async () => ({ entries: [] }) },
    } as unknown as Parameters<CrossHostHandoffCoordinator["startTransfer"]>[1];

    const startRes = await coord.startTransfer(
      {
        workspaceId: "ws_direct",
        transferId: "xfr_direct_1",
        targetHostId: "host_b",
        targetHostLabel: "Host B",
        targetMode: "existing_project",
        targetProjectId: "proj_b",
        targetKind: "team",
        targetTeamId: "qa",
        archiveSource: true,
        interruptRunning: false,
      },
      mockPaseo,
    );
    expect(startRes.ok).toBe(true);

    let xfrJob = await coord.getJobStatus({ jobId: startRes.jobId! });
    for (let i = 0; i < 60 && (xfrJob.status === "queued" || xfrJob.status === "running"); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      xfrJob = await coord.getJobStatus({ jobId: startRes.jobId! });
    }
    expect(xfrJob.status).toBe("succeeded");
    expect(xfrJob.transferResult?.sourceCommitted).toBe(true);
    expect(xfrJob.transferResult?.sourceArchived).toBe(true);
    expect(wsState.archived).toBe(true);
    expect(disposedCount).toHaveBeenCalledTimes(2); // initial client + reconciled client

    ledger.close();

    // Verify full index.server.ts RPC wiring
    const rpcHandlers = new Map<
      string,
      (input: unknown, ctx: { paseo: unknown }) => Promise<unknown>
    >();
    const mockServer = {
      registerSettings: () => ({
        read: async () => ({
          status: "ready",
          revision: "1",
          values: DEFAULT_TEAM_COLLAB_SETTINGS,
        }),
        subscribe: () => () => {},
      }),
      handle: (
        rpc: { name: string },
        handler: (input: unknown, ctx: { paseo: unknown }) => Promise<unknown>,
      ) => {
        rpcHandlers.set(rpc.name, handler);
      },
      addHook: () => () => {},
      notifications: { send: async () => ({ id: "n1" }) },
    } as unknown as PluginServerContext;

    const cleanup = contribute(mockServer, { dataDir: path.join(tempRoot, "plugin-integ") });
    try {
      expect(rpcHandlers.has(teamCollabHandoffCrossHostProbeRpc.name)).toBe(true);
      expect(rpcHandlers.has(teamCollabHandoffCrossHostUnlockRpc.name)).toBe(true);
      const probeOut = (await rpcHandlers.get(teamCollabHandoffCrossHostProbeRpc.name)!(
        {},
        { paseo: mockPaseo },
      )) as {
        supported: boolean;
        hostId: string;
        connectedHostIds: string[];
      };
      expect(probeOut.supported).toBe(true);
      expect(probeOut.hostId).toBe("host_a");
      expect(probeOut.connectedHostIds).toEqual(["host_b"]);

      const snapOut = (await rpcHandlers.get(teamCollabSidebarSnapshotRpc.name)!(
        {},
        {
          paseo: {
            ...mockPaseo,
            workspaces: {
              ...mockPaseo.workspaces,
              list: async () => ({
                entries: [
                  {
                    id: "ws_migrated_view",
                    projectKind: "git",
                    workspaceKind: "worktree",
                    workspaceDirectory: repoSrc,
                    projectRootPath: repoSrc,
                    metadata: {
                      [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_direct",
                      [TEAM_COLLAB_MIGRATED_TO_META_KEY]:
                        wsState.metadata[TEAM_COLLAB_MIGRATED_TO_META_KEY],
                    },
                  },
                ],
                pageInfo: { hasMore: false, nextCursor: null },
              }),
            },
          },
        },
      )) as {
        handoffs?: Array<{
          workspaceId: string;
          lineageId?: string | null;
          migratedTo?: { targetHostId: string } | null;
        }>;
      };
      expect(
        snapOut.handoffs?.find((h) => h.workspaceId === "ws_migrated_view")?.migratedTo
          ?.targetHostId,
      ).toBe("host_b");
      expect(snapOut.handoffs?.find((h) => h.workspaceId === "ws_migrated_view")?.lineageId).toBe(
        "lin_direct",
      );
      expect(rpcHandlers.has(teamCollabHandoffDetailRpc.name)).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("passes preflight targetKnownBranchShas and targetHeadSha into startExport to activate fastPath without chunk transfers", async () => {
    const repoSrc = path.join(tempRoot, "fp-src");
    fs.mkdirSync(repoSrc, { recursive: true });
    git(repoSrc, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoSrc, "app.ts"), "export const a = 1;\n");
    git(repoSrc, ["add", "app.ts"]);
    git(repoSrc, ["commit", "-m", "init"]);
    const headSha = git(repoSrc, ["rev-parse", "HEAD"]);

    const store = new SecretStore({ dataDir });
    const policies: TeamCollabPolicies = { ...DEFAULT_TEAM_COLLAB_SETTINGS };
    const ledger = new UsageLedger({ dataDir });
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator: new GitConfigurator({ secretStore: store }),
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const triage = new TriageMonitor({
      usageLedger: ledger,
      cacheWarmth: new CacheWarmthInspector(),
      getPolicies: () => policies,
    });
    const coord = new CrossHostHandoffCoordinator({
      secretStore: store,
      usageLedger: ledger,
      attributionGuard: guard,
      triageMonitor: triage,
      getPolicies: () => policies,
      getRosterMembers: () => [],
      resolveHostIdentity: async () => ({
        hostId: "host_a",
        hostLabel: "Host A",
        connectedHostIds: ["host_b"],
      }),
      jobPollIntervalMs: 5,
    });

    const stageCalls: string[] = [];
    const mockRemoteClient = {
      dispose: async () => {},
      plugins: {
        invoke: async (_pluginId: string, method: string, input: unknown) => {
          if (method === "team_collab.handoff.cross_host_probe.request") {
            return {
              ok: true,
              supported: true,
              chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
              supportsBinaryPayloads: true,
            };
          }
          if (method === "team_collab.handoff.cross_host_preflight.request") {
            return {
              ok: true,
              matchedProjects: [],
              recommendedProjectId: "proj_b",
              targetKnownBranchShas: [headSha],
              targetHeadSha: headSha,
              targetMembers: [],
              targetTeams: [],
            };
          }
          if (
            method === "team_collab.handoff.cross_host_archive_chunk_stage_bin.request" ||
            method === "team_collab.handoff.cross_host_archive_chunk_stage.request"
          ) {
            stageCalls.push(method);
            return { ok: true };
          }
          if (method === "team_collab.handoff.cross_host_import_start.request") {
            const payload = input as { manifest: { fastPath: boolean; totalChunks: number } };
            expect(payload.manifest.fastPath).toBe(true);
            expect(payload.manifest.totalChunks).toBe(0);
            return { ok: true, jobId: "job_fp", transferId: "xfr_fp" };
          }
          if (method === "team_collab.handoff.cross_host_job_status.request") {
            return {
              ok: true,
              found: true,
              jobId: "job_fp",
              status: "succeeded",
              importResult: {
                transferId: "xfr_fp",
                lineageId: "lin_fp",
                targetHostId: "host_b",
                targetHostLabel: "Host B",
                targetProjectId: "proj_b",
                targetWorkspaceId: "ws_b",
                targetWorkspacePath: "/tmp/ws_b",
                targetBranch: "main",
                targetCommitSha: headSha,
                branchResolution: "create",
                reusedWorkspace: false,
                createdNewProject: false,
                mirrorSynced: true,
                launchedAgentId: null,
                completedAt: new Date().toISOString(),
              },
            };
          }
          throw new Error(`Unexpected method: ${method}`);
        },
      },
    };

    const wsMeta: Record<string, unknown> = { [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_fp" };
    const mockPaseo = {
      hosts: { client: async () => mockRemoteClient },
      workspaces: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({
          id: "ws_fp",
          current: () => ({
            id: "ws_fp",
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: repoSrc,
            projectRootPath: repoSrc,
            metadata: wsMeta,
          }),
          refresh: async () => ({
            id: "ws_fp",
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: repoSrc,
            projectRootPath: repoSrc,
            metadata: wsMeta,
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            Object.assign(wsMeta, patch);
          },
          setLabel: async () => ({ labels: [] }),
        }),
      },
      agents: { list: async () => ({ entries: [] }) },
    } as unknown as Parameters<CrossHostHandoffCoordinator["startTransfer"]>[1];

    const startRes = await coord.startTransfer(
      {
        workspaceId: "ws_fp",
        transferId: "xfr_fp",
        targetHostId: "host_b",
        targetHostLabel: "Host B",
        targetMode: "existing_project",
        targetProjectId: "proj_b",
        targetKind: "team",
        targetTeamId: "qa",
        archiveSource: false,
        interruptRunning: false,
      },
      mockPaseo,
    );
    expect(startRes.ok).toBe(true);
    let job = await coord.getJobStatus({ jobId: startRes.jobId! });
    for (let i = 0; i < 60 && (job.status === "queued" || job.status === "running"); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      job = await coord.getJobStatus({ jobId: startRes.jobId! });
    }
    expect(job.status).toBe("succeeded");
    expect(job.manifest?.fastPath).toBe(true);
    expect(stageCalls).toEqual([]);
    ledger.close();
  });

  it("handles commitSource idempotency after archival, already_migrated conflict, unlock clearing SQLite migrated_to_json, and fast_forward + reuse_lineage failure rollback", async () => {
    const bare = path.join(tempRoot, "rb-origin.git");
    fs.mkdirSync(bare, { recursive: true });
    git(bare, ["init", "--bare", "-b", "main"]);

    const repoA = path.join(tempRoot, "rb-repo-a");
    git(tempRoot, ["clone", bare, "rb-repo-a"]);
    fs.writeFileSync(path.join(repoA, "app.ts"), "export const v = 1;\n");
    git(repoA, ["add", "app.ts"]);
    git(repoA, ["commit", "-m", "c1"]);
    const c1 = git(repoA, ["rev-parse", "HEAD"]);
    git(repoA, ["push", "-u", "origin", "main"]);

    const wtA = path.join(tempRoot, "rb-wt-a");
    git(repoA, ["worktree", "add", "-b", "feat/rb", wtA, c1]);
    fs.writeFileSync(path.join(wtA, "app.ts"), "export const v = 2;\n");
    git(wtA, ["add", "app.ts"]);
    git(wtA, ["commit", "-m", "c2"]);
    const c2 = git(wtA, ["rev-parse", "HEAD"]);

    // Target repo B with detached HEAD and branch feat/rb at c1
    const repoB = path.join(tempRoot, "rb-repo-b");
    git(tempRoot, ["clone", bare, "rb-repo-b"]);
    git(repoB, ["branch", "feat/rb", c1]);
    git(repoB, ["checkout", "--detach", c1]);

    const dataDirA = path.join(tempRoot, "rb-data-a");
    const dataDirB = path.join(tempRoot, "rb-data-b");
    const storeA = new SecretStore({ dataDir: dataDirA });
    const storeB = new SecretStore({ dataDir: dataDirB });
    const policies: TeamCollabPolicies = { ...DEFAULT_TEAM_COLLAB_SETTINGS };
    const ledgerA = new UsageLedger({ dataDir: dataDirA });
    const ledgerB = new UsageLedger({ dataDir: dataDirB });
    const guardA = new AttributionGuard({
      secretStore: storeA,
      gitConfigurator: new GitConfigurator({ secretStore: storeA }),
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const guardB = new AttributionGuard({
      secretStore: storeB,
      gitConfigurator: new GitConfigurator({ secretStore: storeB }),
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const triageA = new TriageMonitor({
      usageLedger: ledgerA,
      cacheWarmth: new CacheWarmthInspector(),
      getPolicies: () => policies,
    });
    const triageB = new TriageMonitor({
      usageLedger: ledgerB,
      cacheWarmth: new CacheWarmthInspector(),
      getPolicies: () => policies,
    });
    const coordA = new CrossHostHandoffCoordinator({
      secretStore: storeA,
      usageLedger: ledgerA,
      attributionGuard: guardA,
      triageMonitor: triageA,
      getPolicies: () => policies,
      getRosterMembers: () => [],
      resolveHostIdentity: async () => ({
        hostId: "host_a",
        hostLabel: "Host A",
        connectedHostIds: ["host_b"],
      }),
      jobPollIntervalMs: 10,
    });
    const coordB = new CrossHostHandoffCoordinator({
      secretStore: storeB,
      usageLedger: ledgerB,
      attributionGuard: guardB,
      triageMonitor: triageB,
      getPolicies: () => policies,
      getRosterMembers: () => [],
      resolveHostIdentity: async () => ({
        hostId: "host_b",
        hostLabel: "Host B",
        connectedHostIds: ["host_a"],
      }),
      jobPollIntervalMs: 10,
    });

    // 1. commitSource already_migrated rejection & unlock SQLite clearance & archiveSource idempotency
    const wsAMeta: Record<string, unknown> = {
      [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_rb",
    };
    let wsAArchived = false;
    const paseoA = {
      workspaces: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: (id: string) => ({
          id,
          current: () =>
            wsAArchived
              ? null
              : {
                  id: "ws_a",
                  projectKind: "git",
                  workspaceKind: "worktree",
                  workspaceDirectory: wtA,
                  projectRootPath: wtA,
                  metadata: wsAMeta,
                },
          refresh: async () =>
            wsAArchived
              ? null
              : {
                  id: "ws_a",
                  projectKind: "git",
                  workspaceKind: "worktree",
                  workspaceDirectory: wtA,
                  projectRootPath: wtA,
                  metadata: wsAMeta,
                },
          setMetadata: async (patch: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete wsAMeta[k];
              else wsAMeta[k] = v;
            }
          },
          setLabel: async () => ({ labels: [] }),
        }),
        archive: async () => {
          wsAArchived = true;
          fs.rmSync(wtA, { recursive: true, force: true });
          return {
            requestId: "a1",
            workspaceId: "ws_a",
            archivedAt: new Date().toISOString(),
            error: null,
          };
        },
      },
      agents: { list: async () => ({ entries: [] }) },
    } as unknown as Parameters<CrossHostHandoffCoordinator["startExport"]>[1];

    const expA = await coordA.startExport(
      {
        workspaceId: "ws_a",
        transferId: "xfr_cs_1",
        chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
        interruptRunning: false,
      },
      paseoA,
    );
    expect(expA.ok).toBe(true);
    let expJobA = await coordA.getJobStatus({ jobId: expA.jobId! });
    for (let i = 0; i < 40 && expJobA.status !== "succeeded"; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
      expJobA = await coordA.getJobStatus({ jobId: expA.jobId! });
    }
    const manifest = expJobA.manifest!;

    // First commit without archive
    const commit1 = await coordA.commitSource(
      {
        workspaceId: "ws_a",
        transferId: "xfr_cs_1",
        lineageId: "lin_rb",
        expectedSourceDigest: manifest.sourceDigest,
        targetHostId: "host_b",
        targetHostLabel: "Host B",
        targetWorkspaceId: "ws_b",
        targetBranch: "feat/rb",
        targetCommitSha: c2,
        archiveSource: false,
      },
      paseoA,
    );
    expect(commit1.ok).toBe(true);
    expect(ledgerA.listWorkspaceHandoffs(["ws_a"]).get("ws_a")?.migratedTo?.transferId).toBe(
      "xfr_cs_1",
    );

    // A different transferId against already-migrated workspace must return already_migrated
    const conflictCommit = await coordA.commitSource(
      {
        workspaceId: "ws_a",
        transferId: "xfr_cs_other",
        lineageId: "lin_rb",
        expectedSourceDigest: manifest.sourceDigest,
        targetHostId: "host_b",
        targetHostLabel: "Host B",
        targetWorkspaceId: "ws_b",
        targetBranch: "feat/rb",
        targetCommitSha: c2,
        archiveSource: false,
      },
      paseoA,
    );
    expect(conflictCommit.ok).toBe(false);
    expect(conflictCommit.errorCode).toBe("already_migrated");

    // unlock MUST clear both workspace metadata AND SQLite workspace_handoffs.migrated_to_json
    const unlockOut = await coordA.unlock({ workspaceId: "ws_a" }, paseoA);
    expect(unlockOut.ok).toBe(true);
    expect(unlockOut.unlocked).toBe(true);
    expect(wsAMeta[TEAM_COLLAB_MIGRATED_TO_META_KEY]).toBeUndefined();
    expect(ledgerA.listWorkspaceHandoffs(["ws_a"]).get("ws_a")?.migratedTo).toBeUndefined();

    // Re-export and commit with archiveSource: true -> worktree directory deleted; retry commitSource with same transferId is idempotent!
    const expA2 = await coordA.startExport(
      {
        workspaceId: "ws_a",
        transferId: "xfr_cs_arch",
        chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
        interruptRunning: false,
      },
      paseoA,
    );
    let expJobA2 = await coordA.getJobStatus({ jobId: expA2.jobId! });
    for (let i = 0; i < 40 && expJobA2.status !== "succeeded"; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
      expJobA2 = await coordA.getJobStatus({ jobId: expA2.jobId! });
    }
    const manifestArch = expJobA2.manifest!;

    const commitArch1 = await coordA.commitSource(
      {
        workspaceId: "ws_a",
        transferId: "xfr_cs_arch",
        lineageId: "lin_rb",
        expectedSourceDigest: manifestArch.sourceDigest,
        targetHostId: "host_b",
        targetHostLabel: "Host B",
        targetWorkspaceId: "ws_b",
        targetBranch: "feat/rb",
        targetCommitSha: c2,
        archiveSource: true,
      },
      paseoA,
    );
    expect(commitArch1.ok).toBe(true);
    expect(commitArch1.archived).toBe(true);
    expect(wsAArchived).toBe(true);

    // Retry same transferId after workspace was archived/deleted -> idempotent success!
    const commitArchRetry = await coordA.commitSource(
      {
        workspaceId: "ws_a",
        transferId: "xfr_cs_arch",
        lineageId: "lin_rb",
        expectedSourceDigest: manifestArch.sourceDigest,
        targetHostId: "host_b",
        targetHostLabel: "Host B",
        targetWorkspaceId: "ws_b",
        targetBranch: "feat/rb",
        targetCommitSha: c2,
        archiveSource: true,
      },
      paseoA,
    );
    expect(commitArchRetry.ok).toBe(true);
    expect(commitArchRetry.archived).toBe(true);
    expect(commitArchRetry.migratedTo?.transferId).toBe("xfr_cs_arch");

    // 2. fast_forward rollback when workspaces.create fails on target B
    for (let i = 0; i < manifestArch.totalChunks; i += 1) {
      const frame = await coordA.pullArchiveChunkBin({
        exportId: manifestArch.exportId,
        transferId: "xfr_ff_fail",
        chunkIndex: i,
      });
      await coordB.stageArchiveChunkBin(frame);
    }
    const paseoBFailCreate = {
      projects: {
        list: async () => ({
          requestId: "p1",
          projects: [
            {
              projectId: "proj_b",
              projectDisplayName: "Repo B",
              projectRootPath: repoB,
              projectKind: "git",
            },
          ],
        }),
      },
      workspaces: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        create: async () => {
          throw new Error("Simulated create failure after fast_forward");
        },
        archive: async () => ({}),
      },
      agents: { list: async () => ({ entries: [] }) },
      terminals: { list: async () => ({ entries: [] }) },
    } as unknown as Parameters<CrossHostHandoffCoordinator["startImport"]>[1];

    const impFfFail = await coordB.startImport(
      {
        transferId: "xfr_ff_fail",
        manifest: { ...manifestArch, transferId: "xfr_ff_fail" },
        targetMode: "existing_project",
        targetProjectId: "proj_b",
        collaboration: {
          lineageId: "lin_rb",
          sourceHostId: "host_a",
          sourceWorkspaceId: "ws_a",
          checklist: [],
          targetKind: "member",
          targetMemberId: "bob",
          events: [],
          annotations: [],
        },
      },
      paseoBFailCreate,
    );
    let jobFfFail = await coordB.getJobStatus({ jobId: impFfFail.jobId! });
    for (
      let i = 0;
      i < 40 && (jobFfFail.status === "queued" || jobFfFail.status === "running");
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 15));
      jobFfFail = await coordB.getJobStatus({ jobId: impFfFail.jobId! });
    }
    expect(jobFfFail.status).toBe("failed");
    // Branch feat/rb on repoB MUST be restored back to c1!
    expect(git(repoB, ["rev-parse", "refs/heads/feat/rb"])).toBe(c1);

    // 3. reuse_lineage failure rollback (reset --hard prevHeadSha, clean new untracked, restore HANDOFF.md & migrated-to)
    const wtReuse = path.join(tempRoot, "rb-wt-reuse");
    git(repoB, ["worktree", "add", wtReuse, "feat/rb"]);
    fs.mkdirSync(path.join(wtReuse, ".paseo"), { recursive: true });
    fs.writeFileSync(path.join(wtReuse, ".paseo", "HANDOFF.md"), "# Original Mirror\n");
    const origMigratedTo = {
      targetHostId: "host_a",
      targetHostLabel: "Host A",
      targetWorkspaceId: "ws_a",
      targetBranch: "feat/rb",
      targetCommitSha: c1,
      lineageId: "lin_rb",
      transferId: "xfr_prev",
      migratedAt: "2026-11-30T00:00:00.000Z",
    };
    const reuseMeta: Record<string, unknown> = {
      [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_rb",
      [TEAM_COLLAB_MIGRATED_TO_META_KEY]: origMigratedTo,
    };
    const paseoBReuse = {
      projects: {
        list: async () => ({
          requestId: "p1",
          projects: [
            {
              projectId: "proj_b",
              projectDisplayName: "Repo B",
              projectRootPath: repoB,
              projectKind: "git",
            },
          ],
        }),
      },
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "ws_reuse_b",
              projectId: "proj_b",
              projectKind: "git",
              workspaceKind: "worktree",
              workspaceDirectory: wtReuse,
              projectRootPath: wtReuse,
              branch: "feat/rb",
              metadata: reuseMeta,
              archivingAt: null,
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: (id: string) => ({
          id,
          current: () => ({
            id,
            projectId: "proj_b",
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: wtReuse,
            projectRootPath: wtReuse,
            branch: "feat/rb",
            metadata: reuseMeta,
          }),
          refresh: async () => ({
            id,
            projectId: "proj_b",
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: wtReuse,
            projectRootPath: wtReuse,
            branch: "feat/rb",
            metadata: reuseMeta,
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete reuseMeta[k];
              else reuseMeta[k] = v;
            }
          },
          setLabel: async () => ({ labels: [] }),
        }),
      },
      agents: { list: async () => ({ entries: [] }) },
      terminals: { list: async () => ({ entries: [] }) },
    } as unknown as Parameters<CrossHostHandoffCoordinator["startImport"]>[1];

    // Stage bundle + simulate failure during finalizeImportedWorkspace (mergeCrossHostHandoffContext throws)
    // First create a clean export from a source at c2 with an untracked file
    const srcDirty = path.join(tempRoot, "rb-src-dirty");
    git(tempRoot, ["clone", bare, "rb-src-dirty"]);
    git(srcDirty, ["checkout", "-b", "feat/rb"]);
    fs.writeFileSync(path.join(srcDirty, "app.ts"), "export const v = 2;\n");
    git(srcDirty, ["add", "app.ts"]);
    git(srcDirty, ["commit", "-m", "c2"]);
    fs.writeFileSync(path.join(srcDirty, "new-untracked.txt"), "should be cleaned on rollback\n");
    const expReuse = await coordA.startExport(
      {
        workspaceId: "ws_dirty",
        transferId: "xfr_reuse_fail",
        chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
        interruptRunning: false,
      },
      {
        workspaces: {
          ref: () => ({
            current: () => ({
              id: "ws_dirty",
              projectKind: "git",
              workspaceKind: "worktree",
              workspaceDirectory: srcDirty,
              projectRootPath: srcDirty,
              metadata: { [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_rb" },
            }),
            refresh: async () => ({
              id: "ws_dirty",
              projectKind: "git",
              workspaceKind: "worktree",
              workspaceDirectory: srcDirty,
              projectRootPath: srcDirty,
              metadata: { [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_rb" },
            }),
          }),
        },
        agents: { list: async () => ({ entries: [] }) },
      } as unknown as Parameters<CrossHostHandoffCoordinator["startExport"]>[1],
    );
    let expJobReuse = await coordA.getJobStatus({ jobId: expReuse.jobId! });
    for (let i = 0; i < 40 && expJobReuse.status !== "succeeded"; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
      expJobReuse = await coordA.getJobStatus({ jobId: expReuse.jobId! });
    }
    const manifestReuse = expJobReuse.manifest!;
    for (let i = 0; i < manifestReuse.totalChunks; i += 1) {
      const frame = await coordA.pullArchiveChunkBin({
        exportId: manifestReuse.exportId,
        transferId: "xfr_reuse_fail",
        chunkIndex: i,
      });
      await coordB.stageArchiveChunkBin(frame);
    }

    const mergeSpy = vi
      .spyOn(ledgerB, "mergeCrossHostHandoffContext")
      .mockImplementationOnce(() => {
        throw new Error("Simulated ledger failure after applyGitPackageToWorktree");
      });

    const impReuseFail = await coordB.startImport(
      {
        transferId: "xfr_reuse_fail",
        manifest: manifestReuse,
        targetMode: "existing_project",
        targetProjectId: "proj_b",
        collaboration: {
          lineageId: "lin_rb",
          sourceHostId: "host_a",
          sourceWorkspaceId: "ws_dirty",
          checklist: [],
          targetKind: "member",
          targetMemberId: "bob",
          events: [],
          annotations: [],
        },
      },
      paseoBReuse,
    );
    let jobReuseFail = await coordB.getJobStatus({ jobId: impReuseFail.jobId! });
    for (
      let i = 0;
      i < 40 && (jobReuseFail.status === "queued" || jobReuseFail.status === "running");
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 15));
      jobReuseFail = await coordB.getJobStatus({ jobId: impReuseFail.jobId! });
    }
    mergeSpy.mockRestore();

    expect(jobReuseFail.status).toBe("failed");
    expect(git(wtReuse, ["rev-parse", "HEAD"])).toBe(c1);
    expect(fs.existsSync(path.join(wtReuse, "new-untracked.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(wtReuse, ".paseo", "HANDOFF.md"), "utf8")).toBe(
      "# Original Mirror\n",
    );
    expect(reuseMeta[TEAM_COLLAB_MIGRATED_TO_META_KEY]).toEqual(origMigratedTo);

    ledgerA.close();
    ledgerB.close();
  });

  it("throttles runtime tmp cleanup and evicts expired exportsById and stagedTransfers from disk and memory", async () => {
    const repoSrc = path.join(tempRoot, "ttl-src");
    fs.mkdirSync(repoSrc, { recursive: true });
    git(repoSrc, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoSrc, "a.txt"), "hello\n");
    git(repoSrc, ["add", "a.txt"]);
    git(repoSrc, ["commit", "-m", "init"]);

    let nowMs = 1_000_000;
    const store = new SecretStore({ dataDir });
    const policies: TeamCollabPolicies = { ...DEFAULT_TEAM_COLLAB_SETTINGS };
    const ledger = new UsageLedger({ dataDir });
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator: new GitConfigurator({ secretStore: store }),
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const triage = new TriageMonitor({
      usageLedger: ledger,
      cacheWarmth: new CacheWarmthInspector(),
      getPolicies: () => policies,
    });
    const coord = new CrossHostHandoffCoordinator({
      secretStore: store,
      usageLedger: ledger,
      attributionGuard: guard,
      triageMonitor: triage,
      getPolicies: () => policies,
      getRosterMembers: () => [],
      resolveHostIdentity: async () => ({
        hostId: "host_a",
        hostLabel: "Host A",
        connectedHostIds: [],
      }),
      tmpTtlMs: 2_000,
      now: () => nowMs,
    });

    const mockPaseo = {
      workspaces: {
        ref: () => ({
          current: () => ({
            id: "ws_ttl",
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: repoSrc,
            projectRootPath: repoSrc,
            metadata: {},
          }),
          refresh: async () => ({
            id: "ws_ttl",
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: repoSrc,
            projectRootPath: repoSrc,
            metadata: {},
          }),
        }),
      },
      agents: { list: async () => ({ entries: [] }) },
    } as unknown as Parameters<CrossHostHandoffCoordinator["startExport"]>[1];

    // 1. Export & stage orphan transfer at nowMs = 1_000_000
    const exp1 = await coord.startExport(
      {
        workspaceId: "ws_ttl",
        transferId: "xfr_ttl_1",
        chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
        interruptRunning: false,
      },
      mockPaseo,
    );
    let expJob1 = await coord.getJobStatus({ jobId: exp1.jobId! });
    for (let i = 0; i < 40 && expJob1.status !== "succeeded"; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
      expJob1 = await coord.getJobStatus({ jobId: exp1.jobId! });
    }
    const exp1Id = expJob1.manifest!.exportId;

    const chunkBytes = Buffer.from("chunk-data");
    const chunkSha = crypto.createHash("sha256").update(chunkBytes).digest("hex");
    await coord.stageArchiveChunk({
      transferId: "xfr_orphan_stage",
      chunkIndex: 0,
      totalChunks: 2,
      chunkSha256: chunkSha,
      chunkBase64: chunkBytes.toString("base64"),
    });
    const orphanTransferDir = path.join(coord.tmpRoot, "transfers", "xfr_orphan_stage");
    expect(fs.existsSync(orphanTransferDir)).toBe(true);

    // Advance past tmpTtlMs + throttle window -> next startExport triggers cleanup & evicts expired export + staged transfer
    nowMs += 5_000;
    const oldTime = new Date(nowMs - 5_000);
    const exp1Dir = path.join(coord.tmpRoot, "exports", exp1Id);
    fs.utimesSync(exp1Dir, oldTime, oldTime);
    fs.utimesSync(orphanTransferDir, oldTime, oldTime);

    const exp2 = await coord.startExport(
      {
        workspaceId: "ws_ttl",
        transferId: "xfr_ttl_2",
        chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
        interruptRunning: false,
      },
      mockPaseo,
    );
    expect(exp2.ok).toBe(true);
    let expJob2 = await coord.getJobStatus({ jobId: exp2.jobId! });
    for (let i = 0; i < 40 && expJob2.status !== "succeeded"; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
      expJob2 = await coord.getJobStatus({ jobId: exp2.jobId! });
    }

    // Expired export & staged transfer must be evicted from both disk and in-memory maps
    expect(fs.existsSync(exp1Dir)).toBe(false);
    expect(fs.existsSync(orphanTransferDir)).toBe(false);
    const pullEvicted = await coord.pullArchiveChunk({
      exportId: exp1Id,
      chunkIndex: 0,
      encoding: "base64",
    });
    expect(pullEvicted.ok).toBe(false);
    expect(pullEvicted.errorCode).toBe("transfer_not_found");

    // Re-staging xfr_orphan_stage chunk 1 starts fresh (receivedChunks === 1, NOT 2)
    const restage = await coord.stageArchiveChunk({
      transferId: "xfr_orphan_stage",
      chunkIndex: 1,
      totalChunks: 2,
      chunkSha256: chunkSha,
      chunkBase64: chunkBytes.toString("base64"),
    });
    expect(restage.ok).toBe(true);
    expect(restage.receivedChunks).toBe(1);
    expect(restage.complete).toBe(false);

    ledger.close();
  });

  it("extends server-side reconciliation window beyond 60 polls and retries transient connection losses during reconciliation", async () => {
    const repoSrc = path.join(tempRoot, "rec-src");
    fs.mkdirSync(repoSrc, { recursive: true });
    git(repoSrc, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoSrc, "index.ts"), "export const r = 1;\n");
    git(repoSrc, ["add", "index.ts"]);
    git(repoSrc, ["commit", "-m", "init"]);
    const headSha = git(repoSrc, ["rev-parse", "HEAD"]);

    const store = new SecretStore({ dataDir });
    const policies: TeamCollabPolicies = { ...DEFAULT_TEAM_COLLAB_SETTINGS };
    const ledger = new UsageLedger({ dataDir });
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator: new GitConfigurator({ secretStore: store }),
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const triage = new TriageMonitor({
      usageLedger: ledger,
      cacheWarmth: new CacheWarmthInspector(),
      getPolicies: () => policies,
    });
    const coord = new CrossHostHandoffCoordinator({
      secretStore: store,
      usageLedger: ledger,
      attributionGuard: guard,
      triageMonitor: triage,
      getPolicies: () => policies,
      getRosterMembers: () => [],
      resolveHostIdentity: async () => ({
        hostId: "host_a",
        hostLabel: "Host A",
        connectedHostIds: ["host_b"],
      }),
      jobPollIntervalMs: 2,
    });

    let reconcileCalls = 0;
    const remoteImportResult = {
      transferId: "xfr_rec_long",
      lineageId: "lin_rec",
      targetHostId: "host_b",
      targetHostLabel: "Host B",
      targetProjectId: "proj_b",
      targetWorkspaceId: "ws_b_rec",
      targetWorkspacePath: "/tmp/ws_b_rec",
      targetBranch: "main",
      targetCommitSha: headSha,
      branchResolution: "create" as const,
      reusedWorkspace: false,
      createdNewProject: false,
      mirrorSynced: true,
      launchedAgentId: null,
      completedAt: new Date().toISOString(),
    };

    const makeClient = () => ({
      dispose: async () => {},
      plugins: {
        invoke: async (_pluginId: string, method: string) => {
          if (method === "team_collab.handoff.cross_host_probe.request") {
            return {
              ok: true,
              supported: true,
              chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
              supportsBinaryPayloads: true,
            };
          }
          if (method === "team_collab.handoff.cross_host_preflight.request") {
            return {
              ok: true,
              matchedProjects: [],
              recommendedProjectId: "proj_b",
              targetKnownBranchShas: [headSha],
              targetHeadSha: headSha,
              targetMembers: [],
              targetTeams: [],
            };
          }
          if (method === "team_collab.handoff.cross_host_import_start.request") {
            const err = new Error("Connection lost on import_start") as Error & {
              code?: string;
              outcome?: string;
            };
            err.code = "DAEMON_CONNECTION_LOST";
            err.outcome = "unknown";
            throw err;
          }
          if (method === "team_collab.handoff.cross_host_status.request") {
            reconcileCalls += 1;
            // First 2 reconciliation calls fail transiently with DAEMON_CONNECTION_LOST
            if (reconcileCalls <= 2) {
              const err = new Error("Transient reconcile disconnect") as Error & {
                code?: string;
                outcome?: string;
              };
              err.code = "DAEMON_CONNECTION_LOST";
              err.outcome = "unknown";
              throw err;
            }
            // Stay in 'importing' beyond 65 polls (past old 60-poll cap) before succeeding at poll 70
            if (reconcileCalls < 70) {
              return {
                ok: true,
                found: true,
                transferId: "xfr_rec_long",
                status: "importing",
                importResult: null,
              };
            }
            return {
              ok: true,
              found: true,
              transferId: "xfr_rec_long",
              status: "succeeded",
              importResult: remoteImportResult,
            };
          }
          throw new Error(`Unexpected method: ${method}`);
        },
      },
    });

    const wsMeta: Record<string, unknown> = { [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_rec" };
    const mockPaseo = {
      hosts: { client: async () => makeClient() },
      workspaces: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({
          id: "ws_rec",
          current: () => ({
            id: "ws_rec",
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: repoSrc,
            projectRootPath: repoSrc,
            metadata: wsMeta,
          }),
          refresh: async () => ({
            id: "ws_rec",
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: repoSrc,
            projectRootPath: repoSrc,
            metadata: wsMeta,
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            Object.assign(wsMeta, patch);
          },
          setLabel: async () => ({ labels: [] }),
        }),
      },
      agents: { list: async () => ({ entries: [] }) },
    } as unknown as Parameters<CrossHostHandoffCoordinator["startTransfer"]>[1];

    const startRes = await coord.startTransfer(
      {
        workspaceId: "ws_rec",
        transferId: "xfr_rec_long",
        targetHostId: "host_b",
        targetHostLabel: "Host B",
        targetMode: "existing_project",
        targetProjectId: "proj_b",
        targetKind: "team",
        targetTeamId: "qa",
        archiveSource: false,
        interruptRunning: false,
      },
      mockPaseo,
    );
    expect(startRes.ok).toBe(true);

    let job = await coord.getJobStatus({ jobId: startRes.jobId! });
    for (let i = 0; i < 120 && (job.status === "queued" || job.status === "running"); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      job = await coord.getJobStatus({ jobId: startRes.jobId! });
    }
    expect(job.status).toBe("succeeded");
    expect(reconcileCalls).toBe(70);
    expect(job.transferResult?.targetWorkspaceId).toBe("ws_b_rec");
    ledger.close();
  });

  it("carries over workspace agent configs/summaries without waking closed agents, handles provider fallback with warning, and avoids duplicate agents on reuse", async () => {
    const tmpRoot = path.join(tempRoot, "carryover");
    fs.mkdirSync(tmpRoot, { recursive: true });
    const originDir = path.join(tmpRoot, "origin.git");
    const srcRepo = path.join(tmpRoot, "src-repo");
    const targetRepo = path.join(tmpRoot, "target-repo");

    execFileSync("git", ["init", "--bare", "-b", "main", originDir]);
    execFileSync("git", ["clone", originDir, srcRepo]);
    fs.writeFileSync(path.join(srcRepo, "README.md"), "# Carryover\n", "utf8");
    git(srcRepo, ["add", "README.md"]);
    git(srcRepo, ["commit", "-m", "init"]);
    git(srcRepo, ["push", "-u", "origin", "HEAD:main"]);
    git(srcRepo, ["checkout", "-b", "feat/agent-carryover"]);
    execFileSync("git", ["clone", originDir, targetRepo]);
    git(targetRepo, ["checkout", "--detach", "HEAD"]);

    const srcDataDir = path.join(tmpRoot, "src-data");
    const tgtDataDir = path.join(tmpRoot, "tgt-data");
    const policies: TeamCollabPolicies = { ...DEFAULT_TEAM_COLLAB_SETTINGS };
    const srcLedger = new UsageLedger({ dataDir: srcDataDir });
    const tgtLedger = new UsageLedger({ dataDir: tgtDataDir });
    const srcSecrets = new SecretStore({ dataDir: srcDataDir });
    const tgtSecrets = new SecretStore({ dataDir: tgtDataDir });
    const srcGuard = new AttributionGuard({
      secretStore: srcSecrets,
      gitConfigurator: new GitConfigurator({ secretStore: srcSecrets }),
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const tgtGuard = new AttributionGuard({
      secretStore: tgtSecrets,
      gitConfigurator: new GitConfigurator({ secretStore: tgtSecrets }),
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const srcTriage = new TriageMonitor({
      usageLedger: srcLedger,
      cacheWarmth: new CacheWarmthInspector(),
      getPolicies: () => policies,
    });
    const tgtTriage = new TriageMonitor({
      usageLedger: tgtLedger,
      cacheWarmth: new CacheWarmthInspector(),
      getPolicies: () => policies,
    });

    srcLedger.recordTurnEnd({
      agentId: "ag_closed_codex",
      turnId: "t1",
      finishedAt: "2026-11-30T04:50:00.000Z",
      startedAtMs: Date.parse("2026-11-30T04:49:58.000Z"),
      owner: {
        id: "alice",
        name: "Alice",
        email: "alice@example.com",
        kind: "member",
        assignedAt: "2026-11-30T04:00:00.000Z",
      },
      workspaceId: "ws_src_agents",
      branch: "feat/agent-carryover",
      provider: "codex",
      model: "gpt-5.4",
      outcome: "completed",
      promptPreview: "Fix auth with token sk-ant-secret1234567890",
      resultSummary: "Updated auth middleware",
      changedFiles: { files: ["src/auth.ts"], totalFiles: 1, editCount: 1, shellCount: 0 },
      toolCallCount: 3,
      prUrl: null,
      stopKind: "completed",
      asksUser: false,
      nudgeKind: null,
      nudgeQuote: null,
      quotaResetAt: null,
    });

    const srcCoord = new CrossHostHandoffCoordinator({
      secretStore: srcSecrets,
      usageLedger: srcLedger,
      attributionGuard: srcGuard,
      triageMonitor: srcTriage,
      getPolicies: () => policies,
      getRosterMembers: () => [],
      resolveHostIdentity: async () => ({
        hostId: "host_src",
        hostLabel: "Mac Studio",
        connectedHostIds: [],
      }),
      jobPollIntervalMs: 5,
    });
    const tgtCoord = new CrossHostHandoffCoordinator({
      secretStore: tgtSecrets,
      usageLedger: tgtLedger,
      attributionGuard: tgtGuard,
      triageMonitor: tgtTriage,
      getPolicies: () => policies,
      getRosterMembers: () => [
        { id: "alice", name: "Alice", email: "alice@example.com", teams: ["be"], enabled: true },
      ],
      resolveHostIdentity: async () => ({
        hostId: "host_tgt",
        hostLabel: "Linux NUC",
        connectedHostIds: [],
      }),
      jobPollIntervalMs: 5,
    });

    const closedRefetchSpy = vi.fn(async () => ({ entries: [] }));
    const liveRefetchSpy = vi.fn(async () => ({
      entries: [
        {
          timestamp: "2026-11-30T04:55:00.000Z",
          item: { type: "assistant_message", text: "Reviewed edge cases" },
        },
      ],
    }));

    const srcPaseo = {
      workspaces: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: () => ({
          id: "ws_src_agents",
          current: () => ({
            id: "ws_src_agents",
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: srcRepo,
            projectRootPath: srcRepo,
            metadata: { [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_agent_carry_1" },
          }),
          refresh: async () => ({
            id: "ws_src_agents",
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: srcRepo,
            projectRootPath: srcRepo,
            metadata: { [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_agent_carry_1" },
          }),
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag_closed_codex",
                workspaceId: "ws_src_agents",
                provider: "codex",
                model: "gpt-5.4",
                thinkingOptionId: "high",
                currentModeId: "auto",
                title: "Codex Backend",
                status: "closed",
                lastActivityAt: "2026-11-30T05:00:00.000Z",
                labels: {
                  role: "backend",
                  "paseo.open-agent-tab.client_1": "1",
                },
                metadata: {
                  agentHarness: { role: "backend", phase: "execute", currentTier: "standard" },
                },
              },
            },
            {
              agent: {
                id: "ag_idle_claude",
                workspaceId: "ws_src_agents",
                provider: "claude",
                model: "claude-sonnet-4",
                title: "Claude Reviewer",
                status: "idle",
                lastActivityAt: "2026-11-30T04:40:00.000Z",
                labels: {},
                metadata: {},
              },
            },
          ],
        }),
        ref: (agentId: string) => ({
          timeline: {
            refetch: agentId === "ag_closed_codex" ? closedRefetchSpy : liveRefetchSpy,
          },
        }),
      },
    } as unknown as Parameters<CrossHostHandoffCoordinator["probe"]>[1];

    const probeOut = await srcCoord.probe({ workspaceId: "ws_src_agents" }, srcPaseo);
    expect(probeOut.ok).toBe(true);
    expect(probeOut.workspaceAgents?.map((a) => a.sourceAgentId)).toEqual([
      "ag_closed_codex",
      "ag_idle_claude",
    ]);
    expect(probeOut.workspaceAgents?.[0]?.labels).toEqual({ role: "backend" });

    const expStart = await srcCoord.startExport(
      {
        workspaceId: "ws_src_agents",
        transferId: "xfr_ag_1",
        chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
        interruptRunning: false,
      },
      srcPaseo,
    );
    expect(expStart.ok).toBe(true);
    let expJob = await srcCoord.getJobStatus({ jobId: expStart.jobId! });
    for (let i = 0; i < 60 && (expJob.status === "queued" || expJob.status === "running"); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      expJob = await srcCoord.getJobStatus({ jobId: expStart.jobId! });
    }
    expect(expJob.message).toBeNull();
    expect(expJob.status).toBe("succeeded");
    expect(closedRefetchSpy).not.toHaveBeenCalled();
    expect(liveRefetchSpy).toHaveBeenCalledTimes(1);
    expect(expJob.agentCarryover?.primaryAgentId).toBe("ag_closed_codex");
    expect(expJob.agentCarryover?.agents[0]?.recentTurns[0]?.promptPreview).not.toContain(
      "sk-ant-secret1234567890",
    );
    expect(expJob.agentCarryover?.agents[1]?.timelineTail).toEqual([
      { role: "assistant", text: "Reviewed edge cases", timestamp: "2026-11-30T04:55:00.000Z" },
    ]);

    const createdAgentCalls: Array<Record<string, unknown>> = [];
    const appendedCards: Array<{ agentId: string; card: Record<string, unknown> }> = [];
    const sentPrompts: Array<{ agentId: string; text: string }> = [];
    let targetWtDir = "";

    const makeTargetPaseo = (options: {
      codexReady: boolean;
      loadingInitially?: boolean;
      existingAgentsOnWs?: Array<Record<string, unknown>>;
      existingWorkspaces?: Array<Record<string, unknown>>;
      sendError?: Error;
    }) => {
      const existingWsMeta: Record<string, unknown> = {};
      let snapshotCalls = 0;
      const buildSnapshot = (readyOverride?: boolean) => {
        let codexStatus = "unavailable";
        if (options.loadingInitially && !readyOverride) {
          codexStatus = "loading";
        } else if (options.codexReady) {
          codexStatus = "ready";
        }
        return {
          entries: [
            {
              provider: "codex",
              status: codexStatus,
              enabled: true,
              models: options.codexReady ? [{ id: "gpt-5.4", isDefault: true }] : [],
            },
            {
              provider: "claude",
              status: options.loadingInitially && !readyOverride ? "loading" : "ready",
              enabled: true,
              models: [{ id: "claude-sonnet-4", isDefault: true }],
            },
          ],
        };
      };

      return {
        projects: {
          list: async () => ({
            projects: [
              {
                projectId: "proj_tgt",
                projectDisplayName: "target-repo",
                projectRootPath: targetRepo,
                projectKind: "git",
              },
            ],
          }),
        },
        providers: {
          snapshot: async () => {
            snapshotCalls += 1;
            return buildSnapshot(snapshotCalls > 1);
          },
          waitForReady: async () => buildSnapshot(true),
        },
        workspaces: {
          list: async () => ({
            entries: options.existingWorkspaces ?? [],
            pageInfo: { hasMore: false, nextCursor: null },
          }),
          create: async (createOpts: { source: { refName: string } }) => {
            targetWtDir = path.join(tmpRoot, `wt-${createOpts.source.refName.replace(/\//g, "-")}`);
            git(targetRepo, ["worktree", "add", targetWtDir, createOpts.source.refName]);
            return {
              id: "ws_tgt_created",
              projectId: "proj_tgt",
              directory: targetWtDir,
              current: () => ({ id: "ws_tgt_created", workspaceDirectory: targetWtDir }),
              refresh: async () => ({ id: "ws_tgt_created", workspaceDirectory: targetWtDir }),
            };
          },
          ref: (wsId: string) => {
            const matchedWs = options.existingWorkspaces?.find((w) => w.id === wsId);
            const wsDir =
              typeof matchedWs?.workspaceDirectory === "string"
                ? matchedWs.workspaceDirectory
                : targetWtDir;
            const wsMetaObj =
              matchedWs?.metadata && typeof matchedWs.metadata === "object"
                ? (matchedWs.metadata as Record<string, unknown>)
                : existingWsMeta;
            return {
              id: wsId,
              current: () => ({
                id: wsId,
                workspaceDirectory: wsDir,
                projectRootPath: targetRepo,
                branch: matchedWs?.branch ?? null,
                metadata: wsMetaObj,
              }),
              refresh: async () => ({
                id: wsId,
                workspaceDirectory: wsDir,
                projectRootPath: targetRepo,
                branch: matchedWs?.branch ?? null,
                metadata: wsMetaObj,
              }),
              setMetadata: async (patch: Record<string, unknown>) => {
                Object.assign(wsMetaObj, patch);
              },
              setLabel: async () => ({ labels: [] }),
              agents: {
                create: async (opts: Record<string, unknown>) => {
                  createdAgentCalls.push(opts);
                  const id = `ag_tgt_${createdAgentCalls.length}`;
                  return {
                    id,
                    timeline: {
                      append: async (card: Record<string, unknown>) => {
                        appendedCards.push({ agentId: id, card });
                        return { seq: 1, epoch: "e1" };
                      },
                    },
                  };
                },
              },
            };
          },
        },
        agents: {
          list: async () => ({
            entries: options.existingAgentsOnWs ?? [],
            pageInfo: { hasMore: false, nextCursor: null },
          }),
          ref: (id: string) => ({
            send: async (text: string) => {
              if (options.sendError) {
                throw options.sendError;
              }
              sentPrompts.push({ agentId: id, text });
            },
            timeline: {
              append: async (card: Record<string, unknown>) => {
                appendedCards.push({ agentId: id, card });
                return { seq: 1, epoch: "e1" };
              },
            },
          }),
        },
        terminals: { list: async () => ({ entries: [] }) },
      } as unknown as Parameters<CrossHostHandoffCoordinator["startImport"]>[1];
    };

    // Stage chunks onto target if not fastPath
    for (let idx = 0; idx < expJob.manifest!.totalChunks; idx += 1) {
      const pulled = await srcCoord.pullArchiveChunk({
        exportId: expJob.manifest!.exportId,
        chunkIndex: idx,
        encoding: "base64",
      });
      expect(pulled.ok).toBe(true);
      const staged = await tgtCoord.stageArchiveChunk({
        transferId: "xfr_ag_1",
        chunkIndex: idx,
        totalChunks: expJob.manifest!.totalChunks,
        chunkSha256: pulled.chunkSha256!,
        chunkBase64: pulled.chunkBase64!,
        expectedArchiveSha256: expJob.manifest!.archiveSha256 ?? undefined,
        expectedArchiveSizeBytes: expJob.manifest!.archiveSizeBytes,
      });
      expect(staged.ok).toBe(true);
    }

    // Case 1: Target lacks codex and starts in loading state -> waits for ready, falls back to claude/claude-sonnet-4,
    // clears incompatible thinkingOptionId, passes card item.id, and redacts handoffNote
    const tgtPaseoFallback = makeTargetPaseo({ codexReady: false, loadingInitially: true });
    const impStart1 = await tgtCoord.startImport(
      {
        transferId: "xfr_ag_1",
        manifest: expJob.manifest!,
        targetMode: "existing_project",
        targetProjectId: "proj_tgt",
        targetBranch: "feat/agent-carryover",
        collaboration: {
          lineageId: expJob.manifest!.lineageId,
          sourceHostId: "host_src",
          sourceHostLabel: "Mac Studio",
          sourceWorkspaceId: "ws_src_agents",
          targetKind: "member",
          targetMemberId: "alice",
          handoffNote: "Please continue auth middleware with key sk-ant-note1234567890",
          checklist: [],
          events: [],
          annotations: [],
          agentCarryover: expJob.agentCarryover,
        },
        carryoverAgents: true,
        launchAgentPrompt: null,
      },
      tgtPaseoFallback,
    );
    expect(impStart1.ok).toBe(true);
    let impJob1 = await tgtCoord.getJobStatus({ jobId: impStart1.jobId! });
    for (
      let i = 0;
      i < 60 && (impJob1.status === "queued" || impJob1.status === "running");
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 10));
      impJob1 = await tgtCoord.getJobStatus({ jobId: impStart1.jobId! });
    }
    expect(impJob1.message).toBeNull();
    expect(impJob1.status).toBe("succeeded");
    expect(createdAgentCalls).toHaveLength(2);
    expect(createdAgentCalls[0]?.config).toEqual({ provider: "claude/claude-sonnet-4" });
    expect(createdAgentCalls[0]?.prompt).toBeUndefined();
    expect(createdAgentCalls[0]?.labels).toEqual({ role: "backend" });
    expect(createdAgentCalls[1]?.config).toEqual({ provider: "claude/claude-sonnet-4" });
    expect(impJob1.importResult?.launchedAgentIds).toEqual(["ag_tgt_1", "ag_tgt_2"]);
    expect(impJob1.importResult?.launchedAgentProvider).toBe("claude/claude-sonnet-4");
    expect(impJob1.importResult?.launchAgentWarning).toContain("unavailable on target host");
    expect(appendedCards).toHaveLength(2);
    expect(typeof appendedCards[0]?.card.id).toBe("string");
    expect((appendedCards[0]?.card.data as Record<string, unknown>)?.handoffNote).not.toContain(
      "sk-ant-note1234567890",
    );
    const mirrorMd = fs.readFileSync(path.join(targetWtDir, ".paseo", "HANDOFF.md"), "utf8");
    expect(mirrorMd).toContain("## Agent Carryover Context");
    expect(mirrorMd).toContain("Codex Backend");
    expect(mirrorMd).toContain("Updated auth middleware");

    // Case 2: Reused workspace (A -> B -> A) with existing idle top-level agent + autoLaunchPrompt
    // MUST reuse existing agent and deliver prompt via send() without creating duplicate agents
    createdAgentCalls.length = 0;
    appendedCards.length = 0;
    const reuseWtDir = path.join(tmpRoot, "wt-reuse-agents");
    git(targetRepo, ["branch", "-f", "feat/reuse-agents", "main"]);
    git(targetRepo, ["worktree", "add", reuseWtDir, "feat/reuse-agents"]);

    const reusePaseo = makeTargetPaseo({
      codexReady: true,
      existingWorkspaces: [
        {
          id: "ws_reuse_1",
          workspaceDirectory: reuseWtDir,
          projectRootPath: targetRepo,
          branch: "feat/reuse-agents",
          metadata: {
            [TEAM_COLLAB_LINEAGE_ID_META_KEY]: expJob.manifest!.lineageId,
            [TEAM_COLLAB_MIGRATED_TO_META_KEY]: {
              targetHostId: "host_src",
              targetHostLabel: "Mac Studio",
              targetWorkspaceId: "ws_src_agents",
              targetBranch: "feat/reuse-agents",
              targetCommitSha: git(srcRepo, ["rev-parse", "HEAD"]),
              lineageId: expJob.manifest!.lineageId,
              transferId: "xfr_prev",
              migratedAt: "2026-11-30T04:00:00.000Z",
            },
          },
        },
      ],
      existingAgentsOnWs: [
        {
          agent: {
            id: "ag_reuse_child",
            workspaceId: "ws_reuse_1",
            parentAgentId: "ag_reuse_main",
            provider: "claude",
            model: "claude-sonnet-4",
            status: "idle",
            lastActivityAt: "2026-11-30T05:10:00.000Z",
          },
        },
        {
          agent: {
            id: "ag_reuse_main",
            workspaceId: "ws_reuse_1",
            provider: "codex",
            model: "gpt-5.4",
            status: "idle",
            lastActivityAt: "2026-11-30T05:00:00.000Z",
          },
        },
      ],
    });

    const expStart2 = await srcCoord.startExport(
      {
        workspaceId: "ws_src_agents",
        transferId: "xfr_ag_2",
        chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
        interruptRunning: false,
      },
      srcPaseo,
    );
    let expJob2 = await srcCoord.getJobStatus({ jobId: expStart2.jobId! });
    for (
      let i = 0;
      i < 60 && (expJob2.status === "queued" || expJob2.status === "running");
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 10));
      expJob2 = await srcCoord.getJobStatus({ jobId: expStart2.jobId! });
    }
    for (let idx = 0; idx < expJob2.manifest!.totalChunks; idx += 1) {
      const pulled = await srcCoord.pullArchiveChunk({
        exportId: expJob2.manifest!.exportId,
        chunkIndex: idx,
        encoding: "base64",
      });
      await tgtCoord.stageArchiveChunk({
        transferId: "xfr_ag_2",
        chunkIndex: idx,
        totalChunks: expJob2.manifest!.totalChunks,
        chunkSha256: pulled.chunkSha256!,
        chunkBase64: pulled.chunkBase64!,
        expectedArchiveSha256: expJob2.manifest!.archiveSha256 ?? undefined,
        expectedArchiveSizeBytes: expJob2.manifest!.archiveSizeBytes,
      });
    }

    const impStart2 = await tgtCoord.startImport(
      {
        transferId: "xfr_ag_2",
        manifest: expJob2.manifest!,
        targetMode: "existing_project",
        targetProjectId: "proj_tgt",
        targetBranch: "feat/reuse-agents",
        collaboration: {
          lineageId: expJob2.manifest!.lineageId,
          sourceHostId: "host_src",
          sourceHostLabel: "Mac Studio",
          sourceWorkspaceId: "ws_src_agents",
          targetKind: "member",
          targetMemberId: "alice",
          handoffNote: "Continue after return",
          checklist: [],
          events: [],
          annotations: [],
          agentCarryover: expJob2.agentCarryover,
        },
        carryoverAgents: true,
        launchAgentPrompt: "Please inspect .paseo/HANDOFF.md and continue.",
      },
      reusePaseo,
    );
    let impJob2 = await tgtCoord.getJobStatus({ jobId: impStart2.jobId! });
    for (
      let i = 0;
      i < 60 && (impJob2.status === "queued" || impJob2.status === "running");
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 10));
      impJob2 = await tgtCoord.getJobStatus({ jobId: impStart2.jobId! });
    }
    expect(impJob2.message).toBeNull();
    expect(impJob2.status).toBe("succeeded");
    expect(impJob2.importResult?.reusedWorkspace).toBe(true);
    expect(createdAgentCalls).toHaveLength(0);
    expect(impJob2.importResult?.reusedAgentIds).toEqual(["ag_reuse_main"]);
    expect(impJob2.importResult?.launchedAgentIds ?? []).toEqual([]);
    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]?.agentId).toBe("ag_reuse_main");
    expect(sentPrompts[0]?.text).toContain("Please inspect .paseo/HANDOFF.md");
    expect(appendedCards).toHaveLength(1);
    expect(appendedCards[0]?.agentId).toBe("ag_reuse_main");

    // Case 3: carryoverAgents: false skips both source agent carryover export and target rendering/reconstruction
    const closedRefetchCallsBefore = closedRefetchSpy.mock.calls.length;
    const liveRefetchCallsBefore = liveRefetchSpy.mock.calls.length;
    const expStartOff = await srcCoord.startExport(
      {
        workspaceId: "ws_src_agents",
        transferId: "xfr_ag_off",
        chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
        interruptRunning: false,
        carryoverAgents: false,
      },
      srcPaseo,
    );
    let expJobOff = await srcCoord.getJobStatus({ jobId: expStartOff.jobId! });
    for (
      let i = 0;
      i < 60 && (expJobOff.status === "queued" || expJobOff.status === "running");
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 10));
      expJobOff = await srcCoord.getJobStatus({ jobId: expStartOff.jobId! });
    }
    expect(expJobOff.status).toBe("succeeded");
    expect(expJobOff.agentCarryover).toBeUndefined();
    expect(closedRefetchSpy.mock.calls.length).toBe(closedRefetchCallsBefore);
    expect(liveRefetchSpy.mock.calls.length).toBe(liveRefetchCallsBefore);

    for (let idx = 0; idx < expJobOff.manifest!.totalChunks; idx += 1) {
      const pulled = await srcCoord.pullArchiveChunk({
        exportId: expJobOff.manifest!.exportId,
        chunkIndex: idx,
        encoding: "base64",
      });
      await tgtCoord.stageArchiveChunk({
        transferId: "xfr_ag_off",
        chunkIndex: idx,
        totalChunks: expJobOff.manifest!.totalChunks,
        chunkSha256: pulled.chunkSha256!,
        chunkBase64: pulled.chunkBase64!,
        expectedArchiveSha256: expJobOff.manifest!.archiveSha256 ?? undefined,
        expectedArchiveSizeBytes: expJobOff.manifest!.archiveSizeBytes,
      });
    }

    createdAgentCalls.length = 0;
    appendedCards.length = 0;
    sentPrompts.length = 0;
    const noCarryoverPaseo = makeTargetPaseo({ codexReady: true });
    const impStartOff = await tgtCoord.startImport(
      {
        transferId: "xfr_ag_off",
        manifest: expJobOff.manifest!,
        targetMode: "existing_project",
        targetProjectId: "proj_tgt",
        targetBranch: "feat/no-carryover-agents",
        collaboration: {
          lineageId: "lin_no_carryover",
          sourceHostId: "host_src",
          sourceHostLabel: "Mac Studio",
          sourceWorkspaceId: "ws_src_agents",
          targetKind: "member",
          targetMemberId: "alice",
          handoffNote: "No agent carryover check",
          checklist: [],
          events: [],
          annotations: [],
          agentCarryover: expJob.agentCarryover,
        },
        carryoverAgents: false,
        launchAgentPrompt: null,
      },
      noCarryoverPaseo,
    );
    let impJobOff = await tgtCoord.getJobStatus({ jobId: impStartOff.jobId! });
    for (
      let i = 0;
      i < 60 && (impJobOff.status === "queued" || impJobOff.status === "running");
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 10));
      impJobOff = await tgtCoord.getJobStatus({ jobId: impStartOff.jobId! });
    }
    expect(impJobOff.status).toBe("succeeded");
    expect(createdAgentCalls).toHaveLength(0);
    expect(impJobOff.importResult?.launchedAgentIds ?? []).toEqual([]);
    expect(impJobOff.importResult?.reusedAgentIds ?? []).toEqual([]);
    const offHandoffMd = fs.readFileSync(path.join(targetWtDir, ".paseo", "HANDOFF.md"), "utf8");
    expect(offHandoffMd).not.toContain("## Agent Carryover Context");

    // Case 4: reusedWorkspace with only a closed existing agent:
    // 4a) !hasAutoPrompt must skip timeline.append (keeps closed agent unloaded) and warn
    // 4b) hasAutoPrompt sends first, and if send() fails, falls back to creating a fresh agent
    const reuseClosedWtDir = path.join(tmpRoot, "wt-reuse-closed");
    git(targetRepo, ["branch", "-f", "feat/reuse-closed", "main"]);
    git(targetRepo, ["worktree", "add", reuseClosedWtDir, "feat/reuse-closed"]);

    const stageChunksFor = async (transferId: string) => {
      for (let idx = 0; idx < expJob2.manifest!.totalChunks; idx += 1) {
        const pulled = await srcCoord.pullArchiveChunk({
          exportId: expJob2.manifest!.exportId,
          chunkIndex: idx,
          encoding: "base64",
        });
        await tgtCoord.stageArchiveChunk({
          transferId,
          chunkIndex: idx,
          totalChunks: expJob2.manifest!.totalChunks,
          chunkSha256: pulled.chunkSha256!,
          chunkBase64: pulled.chunkBase64!,
          expectedArchiveSha256: expJob2.manifest!.archiveSha256 ?? undefined,
          expectedArchiveSizeBytes: expJob2.manifest!.archiveSizeBytes,
        });
      }
    };

    const makeReuseClosedPaseo = (sendError?: Error) =>
      makeTargetPaseo({
        codexReady: true,
        sendError,
        existingWorkspaces: [
          {
            id: "ws_reuse_closed",
            workspaceDirectory: reuseClosedWtDir,
            projectRootPath: targetRepo,
            branch: "feat/reuse-closed",
            metadata: {
              [TEAM_COLLAB_LINEAGE_ID_META_KEY]: expJob2.manifest!.lineageId,
              [TEAM_COLLAB_MIGRATED_TO_META_KEY]: {
                targetHostId: "host_src",
                targetHostLabel: "Mac Studio",
                targetWorkspaceId: "ws_src_agents",
                targetBranch: "feat/reuse-closed",
                targetCommitSha: git(srcRepo, ["rev-parse", "HEAD"]),
                lineageId: expJob2.manifest!.lineageId,
                transferId: "xfr_prev_closed",
                migratedAt: "2026-11-30T04:00:00.000Z",
              },
            },
          },
        ],
        existingAgentsOnWs: [
          {
            agent: {
              id: "ag_reuse_closed",
              workspaceId: "ws_reuse_closed",
              provider: "codex",
              model: "gpt-5.4",
              status: "closed",
              lastActivityAt: "2026-11-30T05:00:00.000Z",
            },
          },
        ],
      });

    await stageChunksFor("xfr_ag_4a");
    createdAgentCalls.length = 0;
    appendedCards.length = 0;
    sentPrompts.length = 0;
    const impStart4a = await tgtCoord.startImport(
      {
        transferId: "xfr_ag_4a",
        manifest: expJob2.manifest!,
        targetMode: "existing_project",
        targetProjectId: "proj_tgt",
        targetBranch: "feat/reuse-closed",
        collaboration: {
          lineageId: expJob2.manifest!.lineageId,
          sourceHostId: "host_src",
          sourceHostLabel: "Mac Studio",
          sourceWorkspaceId: "ws_src_agents",
          targetKind: "member",
          targetMemberId: "alice",
          handoffNote: "Closed reuse without prompt",
          checklist: [],
          events: [],
          annotations: [],
          agentCarryover: expJob2.agentCarryover,
        },
        carryoverAgents: true,
        launchAgentPrompt: null,
      },
      makeReuseClosedPaseo(),
    );
    let impJob4a = await tgtCoord.getJobStatus({ jobId: impStart4a.jobId! });
    for (
      let i = 0;
      i < 60 && (impJob4a.status === "queued" || impJob4a.status === "running");
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 10));
      impJob4a = await tgtCoord.getJobStatus({ jobId: impStart4a.jobId! });
    }
    expect(impJob4a.status).toBe("succeeded");
    expect(impJob4a.importResult?.reusedWorkspace).toBe(true);
    expect(createdAgentCalls).toHaveLength(0);
    expect(appendedCards).toHaveLength(0);
    expect(impJob4a.importResult?.reusedAgentIds).toEqual(["ag_reuse_closed"]);
    expect(impJob4a.importResult?.launchAgentWarning).toContain("closed");
    expect(impJob4a.importResult?.launchAgentWarning).toContain(".paseo/HANDOFF.md");

    await stageChunksFor("xfr_ag_4b");
    createdAgentCalls.length = 0;
    appendedCards.length = 0;
    sentPrompts.length = 0;
    const impStart4b = await tgtCoord.startImport(
      {
        transferId: "xfr_ag_4b",
        manifest: expJob2.manifest!,
        targetMode: "existing_project",
        targetProjectId: "proj_tgt",
        targetBranch: "feat/reuse-closed",
        collaboration: {
          lineageId: expJob2.manifest!.lineageId,
          sourceHostId: "host_src",
          sourceHostLabel: "Mac Studio",
          sourceWorkspaceId: "ws_src_agents",
          targetKind: "member",
          targetMemberId: "alice",
          handoffNote: "Closed reuse send failure fallback",
          checklist: [],
          events: [],
          annotations: [],
          agentCarryover: expJob2.agentCarryover,
        },
        carryoverAgents: true,
        launchAgentPrompt: "Resume work on target.",
      },
      makeReuseClosedPaseo(new Error("session wake failed")),
    );
    let impJob4b = await tgtCoord.getJobStatus({ jobId: impStart4b.jobId! });
    for (
      let i = 0;
      i < 60 && (impJob4b.status === "queued" || impJob4b.status === "running");
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 10));
      impJob4b = await tgtCoord.getJobStatus({ jobId: impStart4b.jobId! });
    }
    expect(impJob4b.status).toBe("succeeded");
    expect(sentPrompts).toHaveLength(0);
    expect(createdAgentCalls).toHaveLength(2);
    expect(impJob4b.importResult?.launchedAgentIds).toHaveLength(2);
    expect(impJob4b.importResult?.reusedAgentIds ?? []).toEqual([]);
    expect(appendedCards).toHaveLength(2);
    expect(impJob4b.importResult?.launchAgentWarning).toContain("session wake failed");

    srcLedger.close();
    tgtLedger.close();
  });

  it("reports supportsDaemonDirect in probe based on hosts.client + plugins.invoke and fails direct transfer gracefully when remote client lacks plugins.invoke", async () => {
    const bareOrigin = path.join(tempRoot, "origin-direct-guard.git");
    fs.mkdirSync(bareOrigin, { recursive: true });
    git(bareOrigin, ["init", "--bare", "-b", "main"]);

    const repoSrc = path.join(tempRoot, "repo-direct-guard");
    git(tempRoot, ["clone", bareOrigin, "repo-direct-guard"]);
    fs.writeFileSync(path.join(repoSrc, "README.md"), "direct guard\n");
    git(repoSrc, ["add", "README.md"]);
    git(repoSrc, ["commit", "-m", "init"]);
    git(repoSrc, ["push", "-u", "origin", "main"]);

    const secretStore = new SecretStore({ dataDir });
    const gitConfigurator = new GitConfigurator({ secretStore });
    const policies: TeamCollabPolicies = { ...DEFAULT_TEAM_COLLAB_SETTINGS };
    const ledger = new UsageLedger({ dataDir });
    const attributionGuard = new AttributionGuard({
      secretStore,
      gitConfigurator,
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const triageMonitor = new TriageMonitor({
      usageLedger: ledger,
      cacheWarmth: new CacheWarmthInspector(),
      getPolicies: () => policies,
    });

    const coord = new CrossHostHandoffCoordinator({
      secretStore,
      usageLedger: ledger,
      attributionGuard,
      triageMonitor,
      getPolicies: () => policies,
      getRosterMembers: () => [],
      resolveHostIdentity: async () => ({
        hostId: "host_a",
        hostLabel: "Host A",
        connectedHostIds: ["host_b"],
      }),
      jobPollIntervalMs: 5,
    });

    const disposeCount = vi.fn(async () => {});
    const standardRemoteClient = {
      dispose: disposeCount,
      // Standard upstream Paseo host client does not expose `plugins.invoke`
    };
    const makeWsPaseo = (extra: Record<string, unknown>) =>
      ({
        workspaces: {
          list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
          ref: () => ({
            id: "ws_guard",
            current: () => ({
              id: "ws_guard",
              projectKind: "git",
              workspaceKind: "worktree",
              workspaceDirectory: repoSrc,
              projectRootPath: repoSrc,
              metadata: {},
            }),
            refresh: async () => ({
              id: "ws_guard",
              projectKind: "git",
              workspaceKind: "worktree",
              workspaceDirectory: repoSrc,
              projectRootPath: repoSrc,
              metadata: {},
            }),
          }),
        },
        agents: { list: async () => ({ entries: [] }) },
        ...extra,
      }) as unknown as Parameters<CrossHostHandoffCoordinator["probe"]>[1];

    // 1. Standard Paseo (hosts.client exists, no plugins.invoke) -> supportsDaemonDirect: false
    const standardPaseo = makeWsPaseo({
      hosts: {
        client: async () => standardRemoteClient,
      },
    });
    const standardProbe = await coord.probe({}, standardPaseo);
    expect(standardProbe.supportsDaemonDirect).toBe(false);

    // 2. Modified Paseo (hosts.client + plugins.invoke both functions) -> supportsDaemonDirect: true
    const modifiedPaseo = makeWsPaseo({
      hosts: {
        client: async () => standardRemoteClient,
      },
      plugins: {
        invoke: async () => ({}),
      },
    });
    const modifiedProbe = await coord.probe({}, modifiedPaseo);
    expect(modifiedProbe.supportsDaemonDirect).toBe(true);

    // 3. Direct transfer job against standard remoteClient fails gracefully (no TypeError)
    const startRes = await coord.startTransfer(
      {
        workspaceId: "ws_guard",
        transferId: "xfr_std_1",
        targetHostId: "host_b",
        targetHostLabel: "Host B",
        targetMode: "existing_project",
        targetProjectId: "proj_b",
        targetKind: "team",
        targetTeamId: "qa",
        archiveSource: false,
        interruptRunning: false,
      },
      standardPaseo as unknown as Parameters<CrossHostHandoffCoordinator["startTransfer"]>[1],
    );
    expect(startRes.ok).toBe(true);

    let job = await coord.getJobStatus({ jobId: startRes.jobId! });
    for (let i = 0; i < 60 && (job.status === "queued" || job.status === "running"); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      job = await coord.getJobStatus({ jobId: startRes.jobId! });
    }
    expect(job.status).toBe("failed");
    expect(job.errorCode).toBe("unsupported_remote_plugin");
    expect(job.message).toBe(
      "Target host client does not expose plugins.invoke; daemon-direct transfer is unavailable on this Paseo host.",
    );
    expect(disposeCount).toHaveBeenCalledTimes(1);

    // 4. Reconciled client path also guards missing plugins.invoke gracefully
    let clientCall = 0;
    const reconcileDispose = vi.fn(async () => {});
    const reconcilePaseo = makeWsPaseo({
      hosts: {
        client: async () => {
          clientCall += 1;
          if (clientCall === 1) {
            return {
              dispose: reconcileDispose,
              plugins: {
                invoke: async (_pluginId: string, method: string) => {
                  if (method === "team_collab.handoff.cross_host_probe.request") {
                    return {
                      ok: true,
                      supported: true,
                      chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
                      supportsBinaryPayloads: true,
                    };
                  }
                  if (method === "team_collab.handoff.cross_host_preflight.request") {
                    return {
                      ok: true,
                      targetKnownBranchShas: [],
                      targetHeadSha: null,
                      matchedProjects: [],
                      recommendedProjectId: "proj_b",
                    };
                  }
                  if (method === "team_collab.handoff.cross_host_import_start.request") {
                    throw Object.assign(new Error("DAEMON_CONNECTION_LOST"), {
                      code: "DAEMON_CONNECTION_LOST",
                      outcome: "unknown",
                    });
                  }
                  return { ok: true };
                },
              },
            };
          }
          // Reconciled client lacks plugins.invoke
          return { dispose: reconcileDispose };
        },
      },
    });

    const startReconcile = await coord.startTransfer(
      {
        workspaceId: "ws_guard",
        transferId: "xfr_std_reconcile",
        targetHostId: "host_b",
        targetHostLabel: "Host B",
        targetMode: "existing_project",
        targetProjectId: "proj_b",
        targetKind: "team",
        targetTeamId: "qa",
        archiveSource: false,
        interruptRunning: false,
      },
      reconcilePaseo as unknown as Parameters<CrossHostHandoffCoordinator["startTransfer"]>[1],
    );
    expect(startReconcile.ok).toBe(true);
    let recJob = await coord.getJobStatus({ jobId: startReconcile.jobId! });
    for (let i = 0; i < 60 && (recJob.status === "queued" || recJob.status === "running"); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      recJob = await coord.getJobStatus({ jobId: startReconcile.jobId! });
    }
    expect(recJob.status).toBe("failed");
    expect(recJob.errorCode).toBe("unsupported_remote_plugin");
    expect(recJob.message).toBe(
      "Target host client does not expose plugins.invoke; daemon-direct transfer is unavailable on this Paseo host.",
    );
    expect(reconcileDispose).toHaveBeenCalledTimes(2);

    // 5. Outer catch preserves valid CrossHostErrorCode from thrown errors and falls back to transfer_failed for invalid codes
    const structuredErrorPaseo = makeWsPaseo({
      hosts: {
        client: async () => ({
          dispose: async () => {},
          plugins: {
            invoke: async (_pluginId: string, method: string) => {
              if (method === "team_collab.handoff.cross_host_probe.request") {
                return {
                  ok: true,
                  supported: true,
                  chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
                  supportsBinaryPayloads: true,
                };
              }
              if (method === "team_collab.handoff.cross_host_preflight.request") {
                throw Object.assign(new Error("Remote archive ceiling exceeded"), {
                  errorCode: "archive_size_exceeded",
                });
              }
              return { ok: true };
            },
          },
        }),
      },
    });
    const startStructuredErr = await coord.startTransfer(
      {
        workspaceId: "ws_guard",
        transferId: "xfr_err_code_valid",
        targetHostId: "host_b",
        targetHostLabel: "Host B",
        targetMode: "existing_project",
        targetProjectId: "proj_b",
        targetKind: "team",
        targetTeamId: "qa",
        archiveSource: false,
        interruptRunning: false,
      },
      structuredErrorPaseo as unknown as Parameters<
        CrossHostHandoffCoordinator["startTransfer"]
      >[1],
    );
    expect(startStructuredErr.ok).toBe(true);
    let errJob = await coord.getJobStatus({ jobId: startStructuredErr.jobId! });
    for (let i = 0; i < 60 && (errJob.status === "queued" || errJob.status === "running"); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      errJob = await coord.getJobStatus({ jobId: startStructuredErr.jobId! });
    }
    expect(errJob.status).toBe("failed");
    expect(errJob.errorCode).toBe("archive_size_exceeded");
    expect(errJob.message).toBe("Remote archive ceiling exceeded");

    const invalidErrorCodePaseo = makeWsPaseo({
      hosts: {
        client: async () => ({
          dispose: async () => {},
          plugins: {
            invoke: async (_pluginId: string, method: string) => {
              if (method === "team_collab.handoff.cross_host_probe.request") {
                return {
                  ok: true,
                  supported: true,
                  chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
                  supportsBinaryPayloads: true,
                };
              }
              throw Object.assign(new Error("Unknown remote failure"), {
                errorCode: "not_a_real_error_code",
              });
            },
          },
        }),
      },
    });
    const startInvalidErr = await coord.startTransfer(
      {
        workspaceId: "ws_guard",
        transferId: "xfr_err_code_invalid",
        targetHostId: "host_b",
        targetHostLabel: "Host B",
        targetMode: "existing_project",
        targetProjectId: "proj_b",
        targetKind: "team",
        targetTeamId: "qa",
        archiveSource: false,
        interruptRunning: false,
      },
      invalidErrorCodePaseo as unknown as Parameters<
        CrossHostHandoffCoordinator["startTransfer"]
      >[1],
    );
    expect(startInvalidErr.ok).toBe(true);
    let invErrJob = await coord.getJobStatus({ jobId: startInvalidErr.jobId! });
    for (
      let i = 0;
      i < 60 && (invErrJob.status === "queued" || invErrJob.status === "running");
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 10));
      invErrJob = await coord.getJobStatus({ jobId: startInvalidErr.jobId! });
    }
    expect(invErrJob.status).toBe("failed");
    expect(invErrJob.errorCode).toBe("transfer_failed");

    ledger.close();
  });

  it("preserves resultSummary, changedFiles, prUrl, actionKind, annotations, checklist, and both recentTurns + timelineTail in target HANDOFF.md via direct transfer", async () => {
    const tmpRoot = path.join(tempRoot, "fidelity");
    fs.mkdirSync(tmpRoot, { recursive: true });
    const dataDirA = path.join(tmpRoot, "data-a");
    const dataDirB = path.join(tmpRoot, "data-b");
    const originBare = path.join(tmpRoot, "origin.git");
    const repoA = path.join(tmpRoot, "repo-a");
    const repoB = path.join(tmpRoot, "repo-b");

    fs.mkdirSync(originBare, { recursive: true });
    git(originBare, ["init", "--bare", "-b", "main"]);
    git(tmpRoot, ["clone", originBare, repoA]);
    git(repoA, ["config", "user.name", "Alice"]);
    git(repoA, ["config", "user.email", "alice@a.local"]);
    fs.writeFileSync(path.join(repoA, "app.ts"), "export const v = 1;\n");
    git(repoA, ["add", "."]);
    git(repoA, ["commit", "-m", "init"]);
    git(repoA, ["push", "-u", "origin", "main"]);

    git(tmpRoot, ["clone", originBare, repoB]);
    git(repoB, ["config", "user.name", "Bob"]);
    git(repoB, ["config", "user.email", "bob@b.local"]);

    git(repoA, ["checkout", "-b", "feat/full-mirror"]);
    fs.writeFileSync(path.join(repoA, "committed.ts"), "export const committed = true;\n");
    git(repoA, ["add", "committed.ts"]);
    git(repoA, ["commit", "-m", "feat: add committed file"]);
    fs.writeFileSync(path.join(repoA, "dirty-fix.ts"), "export const dirty = 1;\n");

    const storeA = new SecretStore({ dataDir: dataDirA });
    const storeB = new SecretStore({ dataDir: dataDirB });
    storeA.upsertMember(
      { id: "alice", name: "Alice", email: "alice@a.local", teams: ["be"], enabled: true },
      {},
    );
    storeB.upsertMember(
      { id: "bob", name: "Bob", email: "bob@b.local", teams: ["qa"], enabled: true },
      {},
    );
    const policies: TeamCollabPolicies = { ...DEFAULT_TEAM_COLLAB_SETTINGS };

    const ledgerA = new UsageLedger({
      dataDir: dataDirA,
      getRosterMembers: () => storeA.getEffectiveRoster([]),
    });
    const ledgerB = new UsageLedger({
      dataDir: dataDirB,
      getRosterMembers: () => storeB.getEffectiveRoster([]),
    });
    const guardA = new AttributionGuard({
      secretStore: storeA,
      gitConfigurator: new GitConfigurator({ secretStore: storeA }),
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const guardB = new AttributionGuard({
      secretStore: storeB,
      gitConfigurator: new GitConfigurator({ secretStore: storeB }),
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const triageA = new TriageMonitor({
      usageLedger: ledgerA,
      cacheWarmth: new CacheWarmthInspector(),
      getPolicies: () => policies,
    });
    const triageB = new TriageMonitor({
      usageLedger: ledgerB,
      cacheWarmth: new CacheWarmthInspector(),
      getPolicies: () => policies,
    });

    // Simulate turn_events + open action_required annotation + prior checklist on source host WITHOUT any prior handoffCreate
    ledgerA.recordTurnEnd({
      agentId: "ag_live_1",
      turnId: "turn_1",
      owner: {
        id: "alice",
        name: "Alice",
        email: "alice@a.local",
        kind: "member",
        assignedAt: "2026-12-01T01:00:00.000Z",
      },
      workspaceId: "ws_src_fid",
      branch: "feat/full-mirror",
      provider: "codex",
      model: "gpt-5.4",
      outcome: "completed",
      promptPreview: "Implement OAuth callback validation",
      resultSummary: "Implemented OAuth state validation and updated handler tests.",
      changedFiles: { files: ["committed.ts"], totalFiles: 1, editCount: 1, shellCount: 0 },
      toolCallCount: 3,
      prUrl: "https://gitea.local/acme/repo/pulls/88",
    });
    ledgerA.addHandoffAnnotation({
      workspaceId: "ws_src_fid",
      anchorType: "file",
      anchorKey: "committed.ts",
      kind: "action_required",
      authorId: "alice",
      authorName: "Alice",
      authorTeamId: "be",
      body: "Verify nonce expiration window on target host.",
    });

    const coordA = new CrossHostHandoffCoordinator({
      secretStore: storeA,
      usageLedger: ledgerA,
      attributionGuard: guardA,
      triageMonitor: triageA,
      getPolicies: () => policies,
      getRosterMembers: () => storeA.getEffectiveRoster([]),
      resolveHostIdentity: async () => ({
        hostId: "host_a",
        hostLabel: "Host A",
        connectedHostIds: ["host_b"],
      }),
      jobPollIntervalMs: 10,
    });
    const coordB = new CrossHostHandoffCoordinator({
      secretStore: storeB,
      usageLedger: ledgerB,
      attributionGuard: guardB,
      triageMonitor: triageB,
      getPolicies: () => policies,
      getRosterMembers: () => storeB.getEffectiveRoster([]),
      resolveHostIdentity: async () => ({
        hostId: "host_b",
        hostLabel: "Host B",
        connectedHostIds: ["host_a"],
      }),
      jobPollIntervalMs: 10,
    });

    let landedWtDir = "";
    const wsMetaA: Record<string, unknown> = { [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_fid_1" };
    const wsMetaB: Record<string, unknown> = {};
    const tgtPaseo = {
      projects: {
        list: async () => ({
          projects: [
            {
              projectId: "proj_b",
              projectDisplayName: "repo-b",
              projectRootPath: repoB,
              projectKind: "git",
            },
          ],
        }),
      },
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "codex",
              status: "ready",
              enabled: true,
              models: [{ id: "gpt-5.4", isDefault: true }],
            },
          ],
        }),
      },
      workspaces: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        create: async (opts: { source: { refName: string } }) => {
          landedWtDir = path.join(tmpRoot, `wt-fid-${opts.source.refName.replace(/\//g, "-")}`);
          git(repoB, ["worktree", "add", landedWtDir, opts.source.refName]);
          return {
            id: "ws_tgt_fid",
            projectId: "proj_b",
            directory: landedWtDir,
            current: () => ({
              id: "ws_tgt_fid",
              workspaceDirectory: landedWtDir,
              projectRootPath: repoB,
              branch: opts.source.refName,
              metadata: wsMetaB,
            }),
            refresh: async () => ({
              id: "ws_tgt_fid",
              workspaceDirectory: landedWtDir,
              projectRootPath: repoB,
              branch: opts.source.refName,
              metadata: wsMetaB,
            }),
            agents: {
              create: async () => ({
                id: "ag_tgt_fid",
                timeline: { append: async () => ({ seq: 1, epoch: "e1" }) },
              }),
            },
          };
        },
        ref: (id: string) => ({
          id,
          current: () => ({
            id,
            workspaceDirectory: landedWtDir,
            projectRootPath: repoB,
            branch: "feat/full-mirror",
            metadata: wsMetaB,
          }),
          refresh: async () => ({
            id,
            workspaceDirectory: landedWtDir,
            projectRootPath: repoB,
            branch: "feat/full-mirror",
            metadata: wsMetaB,
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            Object.assign(wsMetaB, patch);
          },
          setLabel: async () => ({ labels: [] }),
          agents: {
            create: async () => ({
              id: "ag_tgt_fid",
              timeline: { append: async () => ({ seq: 1, epoch: "e1" }) },
            }),
          },
        }),
      },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      },
      terminals: { list: async () => ({ entries: [] }) },
    } as unknown as Parameters<CrossHostHandoffCoordinator["startImport"]>[1];

    const srcPaseo = {
      hosts: {
        list: async () => ({
          self: { serverId: "host_a", label: "Host A" },
          hosts: [{ serverId: "host_b", label: "Host B", status: "online" }],
        }),
        client: async () => ({
          dispose: async () => {},
          plugins: {
            invoke: async (_pluginId: string, method: string, payload: unknown) => {
              if (method === "team_collab.handoff.cross_host_probe.request") {
                return coordB.probe(payload as never, tgtPaseo);
              }
              if (method === "team_collab.handoff.cross_host_preflight.request") {
                return coordB.preflight(payload as never, tgtPaseo);
              }
              if (method === "team_collab.handoff.cross_host_archive_chunk_stage_bin.request") {
                return coordB.stageArchiveChunkBin(payload as Uint8Array);
              }
              if (method === "team_collab.handoff.cross_host_archive_chunk_stage.request") {
                return coordB.stageArchiveChunk(payload as never);
              }
              if (method === "team_collab.handoff.cross_host_import_start.request") {
                return coordB.startImport(payload as never, tgtPaseo);
              }
              if (method === "team_collab.handoff.cross_host_job_status.request") {
                return coordB.getJobStatus(payload as never);
              }
              if (method === "team_collab.handoff.cross_host_status.request") {
                return coordB.getTransferStatus(payload as never);
              }
              throw new Error(`Unexpected method: ${method}`);
            },
          },
        }),
      },
      workspaces: {
        ref: (id: string) => ({
          id,
          current: () => ({
            id,
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: repoA,
            projectRootPath: repoA,
            branch: "feat/full-mirror",
            metadata: wsMetaA,
          }),
          refresh: async () => ({
            id,
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: repoA,
            projectRootPath: repoA,
            branch: "feat/full-mirror",
            metadata: wsMetaA,
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            Object.assign(wsMetaA, patch);
          },
          setLabel: async () => ({ labels: [] }),
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag_live_1",
                workspaceId: "ws_src_fid",
                provider: "codex",
                model: "gpt-5.4",
                title: "Auth Codex",
                status: "idle",
                lastActivityAt: "2026-12-01T01:05:00.000Z",
              },
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: () => ({
          timeline: {
            refetch: async () => ({
              entries: [
                {
                  type: "user_message",
                  text: "Double-check token expiry",
                  timestamp: "2026-12-01T01:04:00.000Z",
                },
                {
                  type: "assistant_message",
                  text: "Added 60s skew tolerance in verifier",
                  timestamp: "2026-12-01T01:04:30.000Z",
                },
              ],
            }),
          },
        }),
      },
    } as unknown as Parameters<CrossHostHandoffCoordinator["startTransfer"]>[1];

    const startRes = await coordA.startTransfer(
      {
        workspaceId: "ws_src_fid",
        transferId: "xfr_fidelity_1",
        targetHostId: "host_b",
        targetHostLabel: "Host B",
        targetMode: "existing_project",
        targetProjectId: "proj_b",
        targetKind: "member",
        targetMemberId: "bob",
        note: "Please review OAuth changes",
        checklist: [{ id: "chk_fid", text: "Check nonce expiry", done: false }],
        actorMemberId: "alice",
        actorTeamId: "be",
        archiveSource: false,
        interruptRunning: false,
      },
      srcPaseo,
    );
    expect(startRes.ok).toBe(true);

    let job = await coordA.getJobStatus({ jobId: startRes.jobId! });
    for (let i = 0; i < 120 && (job.status === "queued" || job.status === "running"); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
      job = await coordA.getJobStatus({ jobId: startRes.jobId! });
    }
    expect(job.message).toBeNull();
    expect(job.status).toBe("succeeded");
    expect(landedWtDir).not.toBe("");

    const mirrorMd = fs.readFileSync(path.join(landedWtDir, ".paseo", "HANDOFF.md"), "utf8");
    expect(mirrorMd).toContain("`changes_requested`");
    expect(mirrorMd).toContain("https://gitea.local/acme/repo/pulls/88");
    expect(mirrorMd).toContain("Implemented OAuth state validation and updated handler tests.");
    expect(mirrorMd).not.toContain("_No recent turn summary._");
    expect(mirrorMd).toContain("### Changed Files");
    expect(mirrorMd).toContain("`committed.ts`");
    expect(mirrorMd).toContain("`dirty-fix.ts`");
    expect(mirrorMd).toContain("Verify nonce expiration window on target host.");
    expect(mirrorMd).toContain("- [ ] Check nonce expiry");
    expect(mirrorMd).toContain("Recent conversation:");
    expect(mirrorMd).toContain("Added 60s skew tolerance in verifier");

    const tgtEvents = ledgerB.listWorkspaceHandoffEvents("ws_tgt_fid");
    expect(tgtEvents[0]?.actionKind).toBe("return_changes");
    expect(tgtEvents[0]?.prUrl).toBe("https://gitea.local/acme/repo/pulls/88");
    expect(tgtEvents[0]?.resultSummarySnapshot).toContain("Implemented OAuth state validation");
    expect(tgtEvents[0]?.changedFiles).toEqual(
      expect.arrayContaining(["committed.ts", "dirty-fix.ts"]),
    );

    const tgtBriefs = await triageB.buildWorkspaceHandoffBriefs([
      {
        id: "ws_tgt_fid",
        workspaceDirectory: landedWtDir,
        projectRootPath: repoB,
        branch: "feat/full-mirror",
        metadata: wsMetaB,
      },
    ]);
    expect(tgtBriefs[0]?.changedFiles?.files).toEqual(
      expect.arrayContaining(["committed.ts", "dirty-fix.ts"]),
    );
    expect(tgtBriefs[0]?.prUrl).toBe("https://gitea.local/acme/repo/pulls/88");

    ledgerA.close();
    ledgerB.close();
  });

  it("preserves team-collab.dispatched-bot across cross-host export/import without polluting target team-collab.owner (MEDIUM-3)", async () => {
    const tmpRoot = path.join(tempRoot, "dispatched-bot-xfer");
    fs.mkdirSync(tmpRoot, { recursive: true });
    const dataDirA = path.join(tmpRoot, "data-a");
    const dataDirB = path.join(tmpRoot, "data-b");
    const originBare = path.join(tmpRoot, "origin.git");
    const repoA = path.join(tmpRoot, "repo-a");
    const repoB = path.join(tmpRoot, "repo-b");

    fs.mkdirSync(originBare, { recursive: true });
    git(originBare, ["init", "--bare", "-b", "main"]);
    git(tmpRoot, ["clone", originBare, repoA]);
    git(repoA, ["config", "user.name", "Alice"]);
    git(repoA, ["config", "user.email", "alice@a.local"]);
    fs.writeFileSync(path.join(repoA, "app.ts"), "export const v = 1;\n");
    git(repoA, ["add", "."]);
    git(repoA, ["commit", "-m", "init"]);
    git(repoA, ["push", "-u", "origin", "main"]);

    git(tmpRoot, ["clone", originBare, repoB]);
    git(repoB, ["config", "user.name", "Bob"]);
    git(repoB, ["config", "user.email", "bob@b.local"]);

    git(repoA, ["checkout", "-b", "feat/bot-meta-xfer"]);
    fs.writeFileSync(path.join(repoA, "feature.ts"), "export const ok = true;\n");
    git(repoA, ["add", "feature.ts"]);
    git(repoA, ["commit", "-m", "feat: add feature"]);

    const storeA = new SecretStore({ dataDir: dataDirA });
    const storeB = new SecretStore({ dataDir: dataDirB });
    storeA.upsertMember(
      { id: "alice", name: "Alice", email: "alice@a.local", teams: ["release"], enabled: true },
      {},
    );
    storeB.upsertMember(
      { id: "bob", name: "Bob", email: "bob@b.local", teams: ["release"], enabled: true },
      {},
    );
    const policies: TeamCollabPolicies = { ...DEFAULT_TEAM_COLLAB_SETTINGS };

    const ledgerA = new UsageLedger({
      dataDir: dataDirA,
      getRosterMembers: () => storeA.getEffectiveRoster([]),
    });
    const ledgerB = new UsageLedger({
      dataDir: dataDirB,
      getRosterMembers: () => storeB.getEffectiveRoster([]),
    });
    const guardA = new AttributionGuard({
      secretStore: storeA,
      gitConfigurator: new GitConfigurator({ secretStore: storeA }),
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const guardB = new AttributionGuard({
      secretStore: storeB,
      gitConfigurator: new GitConfigurator({ secretStore: storeB }),
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const coordA = new CrossHostHandoffCoordinator({
      secretStore: storeA,
      usageLedger: ledgerA,
      attributionGuard: guardA,
      triageMonitor: new TriageMonitor({
        usageLedger: ledgerA,
        cacheWarmth: new CacheWarmthInspector(),
        getPolicies: () => policies,
      }),
      getPolicies: () => policies,
      getRosterMembers: () => storeA.getEffectiveRoster([]),
      resolveHostIdentity: async () => ({
        hostId: "host_a",
        hostLabel: "Host A",
        connectedHostIds: ["host_b"],
      }),
      jobPollIntervalMs: 10,
    });
    const coordB = new CrossHostHandoffCoordinator({
      secretStore: storeB,
      usageLedger: ledgerB,
      attributionGuard: guardB,
      triageMonitor: new TriageMonitor({
        usageLedger: ledgerB,
        cacheWarmth: new CacheWarmthInspector(),
        getPolicies: () => policies,
      }),
      getPolicies: () => policies,
      getRosterMembers: () => storeB.getEffectiveRoster([]),
      resolveHostIdentity: async () => ({
        hostId: "host_b",
        hostLabel: "Host B",
        connectedHostIds: ["host_a"],
      }),
      jobPollIntervalMs: 10,
    });

    const dispatchedBot = {
      botId: "release-conductor",
      botName: "Release Conductor",
      botShortName: "Conductor",
      botScope: "team" as const,
      ownerMemberId: "alice",
      teamSlug: "release",
      originHostId: "host_a",
      dispatchedAt: "2026-12-01T00:30:00.000Z",
      source: "create_workspace" as const,
    };
    const wsMetaA: Record<string, unknown> = {
      [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_bot_xfer_1",
      [TEAM_COLLAB_OWNER_META_KEY]: {
        id: "alice",
        name: "Alice",
        email: "alice@a.local",
        kind: "member",
        assignedAt: "2026-12-01T00:25:00.000Z",
      },
      [TEAM_COLLAB_DISPATCHED_BOT_META_KEY]: dispatchedBot,
    };
    const wsMetaB: Record<string, unknown> = {};
    let landedWtDir = "";

    const tgtPaseo = {
      projects: {
        list: async () => ({
          projects: [
            {
              projectId: "proj_b",
              projectDisplayName: "repo-b",
              projectRootPath: repoB,
              projectKind: "git",
            },
          ],
        }),
      },
      providers: { snapshot: async () => ({ entries: [] }) },
      workspaces: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        create: async (opts: {
          source: { refName: string };
          metadata?: Record<string, unknown>;
        }) => {
          landedWtDir = path.join(tmpRoot, `wt-bot-${opts.source.refName.replace(/\//g, "-")}`);
          git(repoB, ["worktree", "add", landedWtDir, opts.source.refName]);
          if (opts.metadata) {
            Object.assign(wsMetaB, opts.metadata);
          }
          return {
            id: "ws_tgt_bot",
            projectId: "proj_b",
            directory: landedWtDir,
            current: () => ({
              id: "ws_tgt_bot",
              workspaceDirectory: landedWtDir,
              projectRootPath: repoB,
              branch: opts.source.refName,
              metadata: wsMetaB,
            }),
            refresh: async () => ({
              id: "ws_tgt_bot",
              workspaceDirectory: landedWtDir,
              projectRootPath: repoB,
              branch: opts.source.refName,
              metadata: wsMetaB,
            }),
          };
        },
        ref: (id: string) => ({
          id,
          current: () => ({
            id,
            workspaceDirectory: landedWtDir,
            projectRootPath: repoB,
            branch: "feat/bot-meta-xfer",
            metadata: wsMetaB,
          }),
          refresh: async () => ({
            id,
            workspaceDirectory: landedWtDir,
            projectRootPath: repoB,
            branch: "feat/bot-meta-xfer",
            metadata: wsMetaB,
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            Object.assign(wsMetaB, patch);
          },
          setLabel: async () => ({ labels: [] }),
        }),
      },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      },
      terminals: { list: async () => ({ entries: [] }) },
    } as unknown as Parameters<CrossHostHandoffCoordinator["startImport"]>[1];

    const srcPaseo = {
      hosts: {
        list: async () => ({
          self: { serverId: "host_a", label: "Host A" },
          hosts: [{ serverId: "host_b", label: "Host B", status: "online" }],
        }),
        client: async () => ({
          dispose: async () => {},
          plugins: {
            invoke: async (_pluginId: string, method: string, payload: unknown) => {
              if (method === "team_collab.handoff.cross_host_probe.request") {
                return coordB.probe(payload as never, tgtPaseo);
              }
              if (method === "team_collab.handoff.cross_host_preflight.request") {
                return coordB.preflight(payload as never, tgtPaseo);
              }
              if (method === "team_collab.handoff.cross_host_archive_chunk_stage_bin.request") {
                return coordB.stageArchiveChunkBin(payload as Uint8Array);
              }
              if (method === "team_collab.handoff.cross_host_archive_chunk_stage.request") {
                return coordB.stageArchiveChunk(payload as never);
              }
              if (method === "team_collab.handoff.cross_host_import_start.request") {
                return coordB.startImport(payload as never, tgtPaseo);
              }
              if (method === "team_collab.handoff.cross_host_job_status.request") {
                return coordB.getJobStatus(payload as never);
              }
              if (method === "team_collab.handoff.cross_host_status.request") {
                return coordB.getTransferStatus(payload as never);
              }
              throw new Error(`Unexpected method: ${method}`);
            },
          },
        }),
      },
      workspaces: {
        ref: (id: string) => ({
          id,
          current: () => ({
            id,
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: repoA,
            projectRootPath: repoA,
            branch: "feat/bot-meta-xfer",
            metadata: wsMetaA,
          }),
          refresh: async () => ({
            id,
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: repoA,
            projectRootPath: repoA,
            branch: "feat/bot-meta-xfer",
            metadata: wsMetaA,
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            Object.assign(wsMetaA, patch);
          },
          setLabel: async () => ({ labels: [] }),
        }),
      },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      },
    } as unknown as Parameters<CrossHostHandoffCoordinator["startTransfer"]>[1];

    const startRes = await coordA.startTransfer(
      {
        workspaceId: "ws_src_bot",
        transferId: "xfr_bot_meta_1",
        targetHostId: "host_b",
        targetHostLabel: "Host B",
        targetMode: "existing_project",
        targetProjectId: "proj_b",
        targetKind: "member",
        targetMemberId: "bob",
        actorMemberId: "alice",
        actorTeamId: "release",
        archiveSource: false,
        interruptRunning: false,
      },
      srcPaseo,
    );
    expect(startRes.ok).toBe(true);

    let job = await coordA.getJobStatus({ jobId: startRes.jobId! });
    for (let i = 0; i < 120 && (job.status === "queued" || job.status === "running"); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
      job = await coordA.getJobStatus({ jobId: startRes.jobId! });
    }
    expect(job.message).toBeNull();
    expect(job.status).toBe("succeeded");

    // Dispatched bot metadata preserved intact; human owner belongs to target member bob
    expect(parseWorkspaceDispatchedBotMetadata(wsMetaB)).toEqual(dispatchedBot);
    expect(wsMetaB[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({
      id: "bob",
      name: "Bob",
      kind: "member",
    });

    ledgerA.close();
    ledgerB.close();
  }, 15_000);

  it("treats soft-blocked source archive warnings as unarchived without force and passes force: true on failure rollback", async () => {
    const bare = path.join(tempRoot, "sb-origin.git");
    fs.mkdirSync(bare, { recursive: true });
    git(bare, ["init", "--bare", "-b", "main"]);

    const repoA = path.join(tempRoot, "sb-repo-a");
    git(tempRoot, ["clone", bare, "sb-repo-a"]);
    fs.writeFileSync(path.join(repoA, "app.ts"), "export const v = 1;\n");
    git(repoA, ["add", "app.ts"]);
    git(repoA, ["commit", "-m", "init"]);
    const c1 = git(repoA, ["rev-parse", "HEAD"]);
    git(repoA, ["push", "-u", "origin", "main"]);

    const wtA = path.join(tempRoot, "sb-wt-a");
    git(repoA, ["worktree", "add", "-b", "feat/soft-block", wtA, c1]);
    fs.writeFileSync(path.join(wtA, "app.ts"), "export const v = 2;\n");
    git(wtA, ["add", "app.ts"]);
    git(wtA, ["commit", "-m", "feat"]);
    const c2 = git(repoA, ["rev-parse", "HEAD"]);

    const repoB = path.join(tempRoot, "sb-repo-b");
    git(tempRoot, ["clone", bare, "sb-repo-b"]);

    const dataDirA = path.join(tempRoot, "sb-data-a");
    const dataDirB = path.join(tempRoot, "sb-data-b");
    const storeA = new SecretStore({ dataDir: dataDirA });
    const storeB = new SecretStore({ dataDir: dataDirB });
    const policies: TeamCollabPolicies = { ...DEFAULT_TEAM_COLLAB_SETTINGS };
    const ledgerA = new UsageLedger({ dataDir: dataDirA });
    const ledgerB = new UsageLedger({ dataDir: dataDirB });
    const guardA = new AttributionGuard({
      secretStore: storeA,
      gitConfigurator: new GitConfigurator({ secretStore: storeA }),
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const guardB = new AttributionGuard({
      secretStore: storeB,
      gitConfigurator: new GitConfigurator({ secretStore: storeB }),
      getPolicies: () => policies,
      getSettingsMembers: () => [],
    });
    const coordA = new CrossHostHandoffCoordinator({
      secretStore: storeA,
      usageLedger: ledgerA,
      attributionGuard: guardA,
      triageMonitor: new TriageMonitor({
        usageLedger: ledgerA,
        cacheWarmth: new CacheWarmthInspector(),
        getPolicies: () => policies,
      }),
      getPolicies: () => policies,
      getRosterMembers: () => [],
      resolveHostIdentity: async () => ({
        hostId: "host_a",
        hostLabel: "Host A",
        connectedHostIds: ["host_b"],
      }),
      jobPollIntervalMs: 10,
    });
    const coordB = new CrossHostHandoffCoordinator({
      secretStore: storeB,
      usageLedger: ledgerB,
      attributionGuard: guardB,
      triageMonitor: new TriageMonitor({
        usageLedger: ledgerB,
        cacheWarmth: new CacheWarmthInspector(),
        getPolicies: () => policies,
      }),
      getPolicies: () => policies,
      getRosterMembers: () => [],
      resolveHostIdentity: async () => ({
        hostId: "host_b",
        hostLabel: "Host B",
        connectedHostIds: ["host_a"],
      }),
      jobPollIntervalMs: 10,
    });

    const wsAMeta: Record<string, unknown> = {
      [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_sb",
    };
    const sourceArchiveSpy = vi.fn(async (wsId: string) => ({
      requestId: "r1",
      workspaceId: wsId,
      archivedAt: null,
      error: null,
      warnings: [{ message: "Unpushed commits on branch" }],
    }));
    const paseoA = {
      workspaces: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: (id: string) => ({
          id,
          current: () => ({
            id,
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: wtA,
            projectRootPath: wtA,
            metadata: wsAMeta,
          }),
          refresh: async () => ({
            id,
            projectKind: "git",
            workspaceKind: "worktree",
            workspaceDirectory: wtA,
            projectRootPath: wtA,
            metadata: wsAMeta,
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete wsAMeta[k];
              else wsAMeta[k] = v;
            }
          },
          setLabel: async () => ({ labels: [] }),
        }),
        archive: sourceArchiveSpy,
      },
      agents: { list: async () => ({ entries: [] }) },
    } as unknown as Parameters<CrossHostHandoffCoordinator["startExport"]>[1];

    const expA = await coordA.startExport(
      {
        workspaceId: "ws_soft_block",
        transferId: "xfr_soft_block",
        chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
        interruptRunning: false,
      },
      paseoA,
    );
    expect(expA.ok).toBe(true);
    let expJobA = await coordA.getJobStatus({ jobId: expA.jobId! });
    for (let i = 0; i < 40 && expJobA.status !== "succeeded"; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
      expJobA = await coordA.getJobStatus({ jobId: expA.jobId! });
    }
    const manifest = expJobA.manifest!;

    const commitRes = await coordA.commitSource(
      {
        workspaceId: "ws_soft_block",
        transferId: "xfr_soft_block",
        lineageId: "lin_sb",
        expectedSourceDigest: manifest.sourceDigest,
        targetHostId: "host_b",
        targetHostLabel: "Host B",
        targetWorkspaceId: "ws_b",
        targetBranch: "feat/soft-block",
        targetCommitSha: c2,
        archiveSource: true,
      },
      paseoA,
    );

    expect(commitRes.ok).toBe(true);
    expect(commitRes.archived).toBe(false);
    expect(commitRes.archiveWarnings).toEqual(["Unpushed commits on branch"]);
    expect(ledgerA.getCrossHostSourceCommit("xfr_soft_block")?.archived).toBe(false);
    expect(sourceArchiveSpy).toHaveBeenCalledTimes(1);
    expect(sourceArchiveSpy.mock.calls[0]).toEqual(["ws_soft_block"]);

    // Failure rollback MUST call workspaces.archive with { force: true }
    for (let i = 0; i < manifest.totalChunks; i += 1) {
      const frame = await coordA.pullArchiveChunkBin({
        exportId: manifest.exportId,
        transferId: "xfr_rb_force",
        chunkIndex: i,
      });
      await coordB.stageArchiveChunkBin(frame);
    }

    const rollbackArchiveSpy = vi.fn(async (wsId: string, _opts?: { force?: boolean }) => ({
      requestId: "rb1",
      workspaceId: wsId,
      archivedAt: new Date().toISOString(),
      error: null,
    }));
    const wtCreatedB = path.join(tempRoot, "sb-wt-b-rb");
    const wsMetaB: Record<string, unknown> = {};
    const paseoB = {
      projects: {
        list: async () => ({
          requestId: "p1",
          projects: [
            {
              projectId: "proj_b",
              projectDisplayName: "Repo B",
              projectRootPath: repoB,
              projectKind: "git",
            },
          ],
        }),
      },
      workspaces: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        create: async (opts: {
          source: { cwd: string; refName?: string };
          metadata?: Record<string, unknown>;
        }) => {
          git(opts.source.cwd, ["worktree", "add", wtCreatedB, opts.source.refName!]);
          Object.assign(wsMetaB, opts.metadata);
          return {
            id: "ws_created_rb",
            projectId: "proj_b",
            directory: wtCreatedB,
            current: () => ({
              id: "ws_created_rb",
              projectId: "proj_b",
              workspaceDirectory: wtCreatedB,
              projectRootPath: repoB,
              branch: opts.source.refName,
              metadata: wsMetaB,
            }),
            refresh: async () => ({
              id: "ws_created_rb",
              projectId: "proj_b",
              workspaceDirectory: wtCreatedB,
              projectRootPath: repoB,
              branch: opts.source.refName,
              metadata: wsMetaB,
            }),
          };
        },
        ref: (id: string) => ({
          id,
          current: () => ({
            id,
            projectId: "proj_b",
            workspaceDirectory: wtCreatedB,
            projectRootPath: repoB,
            metadata: wsMetaB,
          }),
          refresh: async () => ({
            id,
            projectId: "proj_b",
            workspaceDirectory: wtCreatedB,
            projectRootPath: repoB,
            metadata: wsMetaB,
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            Object.assign(wsMetaB, patch);
          },
          setLabel: async () => ({ labels: [] }),
        }),
        archive: rollbackArchiveSpy,
      },
      agents: { list: async () => ({ entries: [] }) },
      terminals: { list: async () => ({ entries: [] }) },
    } as unknown as Parameters<CrossHostHandoffCoordinator["startImport"]>[1];

    const mergeSpy = vi
      .spyOn(ledgerB, "mergeCrossHostHandoffContext")
      .mockImplementationOnce(() => {
        throw new Error("Simulated finalize failure");
      });

    const impRes = await coordB.startImport(
      {
        transferId: "xfr_rb_force",
        manifest: { ...manifest, transferId: "xfr_rb_force" },
        targetMode: "existing_project",
        targetProjectId: "proj_b",
        collaboration: {
          lineageId: "lin_sb",
          sourceHostId: "host_a",
          sourceWorkspaceId: "ws_soft_block",
          checklist: [],
          targetKind: "member",
          targetMemberId: "bob",
          events: [],
          annotations: [],
        },
      },
      paseoB,
    );
    expect(impRes.ok).toBe(true);
    let impJob = await coordB.getJobStatus({ jobId: impRes.jobId! });
    for (let i = 0; i < 40 && (impJob.status === "queued" || impJob.status === "running"); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
      impJob = await coordB.getJobStatus({ jobId: impRes.jobId! });
    }
    mergeSpy.mockRestore();

    expect(impJob.status).toBe("failed");
    expect(rollbackArchiveSpy).toHaveBeenCalledWith("ws_created_rb", { force: true });

    ledgerA.close();
    ledgerB.close();
  });
});
