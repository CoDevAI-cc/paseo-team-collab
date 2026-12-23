import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
  encodeCrossHostChunkFrame,
  TEAM_COLLAB_LINEAGE_ID_META_KEY,
  TEAM_COLLAB_MIGRATED_TO_META_KEY,
  type CrossHostArchiveManifest,
  type CrossHostImportResult,
  type MigratedToMetadata,
  type TeamCollabHandoffCrossHostProbeOutput,
  type TeamCollabSidebarSnapshotOutput,
} from "../shared/contracts.js";
import {
  executeCrossHostHandoff,
  selectCrossHostChannel,
  uint8ArrayToBase64,
  unlockCrossHostWorkspaceOnHost,
  type CrossHostOrchestrationProgress,
} from "../client/cross-host-handoff.js";
import {
  getHostCrossHostCapability,
  probeHostCrossHost,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
} from "../client/host-registry.js";
import {
  buildSidebarWorkspaceItem,
  resetRemoteWorkspacesForTests,
  setOptimisticCrossHostMigratedTo,
} from "../client/remote-workspaces.js";

function makeSnapshot(hostId: string): TeamCollabSidebarSnapshotOutput {
  return {
    hostId,
    members: [{ id: "alice", name: "Alice", email: "alice@team.local", enabled: true }],
    policies: {
      enforceWorktreeOnCreate: true,
      blockUnclaimedGitCommitPush: true,
      allowSharedLocalCheckoutCommit: false,
      retentionDays: 90,
    },
    memberToday: [],
    workspaceUsage: [],
    workspaceGuards: [],
  };
}

function makeProbe(
  hostId: string,
  overrides: Partial<TeamCollabHandoffCrossHostProbeOutput> = {},
): TeamCollabHandoffCrossHostProbeOutput {
  return {
    ok: true,
    supported: true,
    protocolVersion: 1,
    hostId,
    hostLabel: hostId === "srv_a" ? "Mac Studio" : "Linux NUC",
    maxArchiveBytes: 20 * 1024 * 1024,
    maxLocalRepoArchiveBytes: 50 * 1024 * 1024,
    chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
    supportsBinaryPayloads: true,
    connectedHostIds: [],
    workspaceId: "ws_1",
    eligible: true,
    isMainCheckout: false,
    errorCode: null,
    message: null,
    fingerprint: {
      normalizedRemoteUrls: ["github.com/getpaseo/paseo"],
      rootCommitSha: "0000000000000000000000000000000000000001",
      headSha: "1111111111111111111111111111111111111111",
      currentBranch: "feat/cross-host",
      relativeSubdir: "",
      isWorktree: true,
    },
    sourceDigest: {
      sourceHeadSha: "1111111111111111111111111111111111111111",
      sourceBranch: "feat/cross-host",
      workingTreeDigest: "sha256:digest1",
      isDirty: true,
      dirtyFileCount: 2,
    },
    lineageId: "lin_1",
    migratedTo: null,
    ...overrides,
  };
}

function makeImportResult(transferId: string): CrossHostImportResult {
  return {
    transferId,
    lineageId: "lin_1",
    targetHostId: "srv_b",
    targetHostLabel: "Linux NUC",
    targetProjectId: "proj_b",
    targetWorkspaceId: "ws_target_99",
    targetWorkspacePath: "/srv/paseo/.worktrees/ws_target_99",
    targetBranch: "feat/cross-host",
    targetCommitSha: "2222222222222222222222222222222222222222",
    branchResolution: "create",
    reusedWorkspace: false,
    createdNewProject: false,
    mirrorSynced: true,
    launchedAgentId: null,
    completedAt: "2026-11-30T05:00:00.000Z",
  };
}

describe("cross-host client capability probe, dual-channel orchestrator & reconciliation", () => {
  beforeEach(() => {
    resetTeamCollabHostRegistry();
    resetRemoteWorkspacesForTests();
  });

  afterEach(() => {
    resetTeamCollabHostRegistry();
    resetRemoteWorkspacesForTests();
    vi.restoreAllMocks();
  });

  it("lazily probes hosts, caches unsupported legacy hosts silently, and invalidates on dispose", async () => {
    const legacyProbeSpy = vi.fn(async () => {
      throw new Error("Unknown plugin RPC: team_collab.handoff.cross_host_probe.request");
    });

    const regLegacy = registerTeamCollabHost({
      hostId: "srv_legacy",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_legacy"),
      probeCrossHost: legacyProbeSpy,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const regNoHandler = registerTeamCollabHost({
      hostId: "srv_no_handler",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_no_handler"),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const modernProbeSpy = vi.fn(async () => makeProbe("srv_modern"));
    const regModern = registerTeamCollabHost({
      hostId: "srv_modern",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_modern"),
      probeCrossHost: modernProbeSpy,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    // Legacy RPC throws -> cached silently as unsupported without throwing
    const legacyCap1 = await probeHostCrossHost("srv_legacy");
    expect(legacyCap1.status).toBe("unsupported");
    const legacyCap2 = await probeHostCrossHost("srv_legacy", { workspaceId: "ws_1" });
    expect(legacyCap2.status).toBe("unsupported");
    expect(legacyProbeSpy).toHaveBeenCalledTimes(1);

    const noHandlerCap = await probeHostCrossHost("srv_no_handler");
    expect(noHandlerCap.status).toBe("unsupported");

    const modernCap1 = await probeHostCrossHost("srv_modern");
    expect(modernCap1.status).toBe("supported");
    expect(getHostCrossHostCapability("srv_modern").status).toBe("supported");
    await probeHostCrossHost("srv_modern");
    expect(modernProbeSpy).toHaveBeenCalledTimes(1);

    // Workspace-scoped probe still runs on supported hosts
    await probeHostCrossHost("srv_modern", { workspaceId: "ws_1" });
    expect(modernProbeSpy).toHaveBeenCalledTimes(2);

    // Disposing clears cached capability for that host
    regModern.dispose();
    expect(getHostCrossHostCapability("srv_modern").status).toBe("unknown");

    regLegacy.dispose();
    regNoHandler.dispose();
  });

  it("uses Channel A (daemon direct) when target is in connectedHostIds and reconciles DAEMON_CONNECTION_LOST via target getCrossHostStatus", async () => {
    const refreshCalls: string[] = [];
    let commitCalled = false;
    let capturedTransferId = "";

    const regA = registerTeamCollabHost({
      hostId: "srv_a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => {
        refreshCalls.push("srv_a");
        return makeSnapshot("srv_a");
      },
      probeCrossHost: async () => makeProbe("srv_a", { connectedHostIds: ["srv_b"] }),
      startCrossHostTransfer: async (input) => {
        capturedTransferId = input.transferId ?? "xfer_fallback";
        return {
          ok: true,
          jobId: "job_direct_1",
          transferId: capturedTransferId,
          errorCode: null,
          message: null,
          blockedByRunningAgents: [],
        };
      },
      getCrossHostJobStatus: async () => {
        // Simulate connection drop mid-transfer with outcome: "unknown"
        throw Object.assign(new Error("Transport connection lost"), {
          code: "DAEMON_CONNECTION_LOST",
          outcome: "unknown",
        });
      },
      commitCrossHostSource: async (input) => {
        commitCalled = true;
        expect(input.transferId).toBe(capturedTransferId);
        expect(input.targetWorkspaceId).toBe("ws_target_99");
        return {
          ok: true,
          workspaceId: input.workspaceId,
          transferId: input.transferId,
          archived: false,
          archiveWarnings: [],
          migratedTo: {
            targetHostId: "srv_b",
            targetHostLabel: "Linux NUC",
            targetWorkspaceId: "ws_target_99",
            targetBranch: "feat/cross-host",
            targetCommitSha: "2222222222222222222222222222222222222222",
            lineageId: "lin_1",
            transferId: input.transferId,
            migratedAt: "2026-11-30T05:00:05.000Z",
          },
          event: null,
          errorCode: null,
          message: null,
        };
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const regB = registerTeamCollabHost({
      hostId: "srv_b",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => {
        refreshCalls.push("srv_b");
        return makeSnapshot("srv_b");
      },
      getCrossHostStatus: async ({ transferId }) => ({
        ok: true,
        found: true,
        transferId,
        status: "succeeded",
        importResult: makeImportResult(transferId),
        errorCode: null,
        message: null,
        updatedAt: "2026-11-30T05:00:00.000Z",
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const progressPhases: CrossHostOrchestrationProgress[] = [];
    const result = await executeCrossHostHandoff({
      sourceHostId: "srv_a",
      targetHostId: "srv_b",
      targetHostLabel: "Linux NUC",
      workspaceId: "ws_1",
      targetMode: "existing_project",
      targetProjectId: "proj_b",
      targetKind: "member",
      targetMemberId: "alice",
      pollIntervalMs: 0,
      onProgress: (p) => progressPhases.push(p),
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.channel).toBe("daemon_direct");
      expect(result.reconciledAfterDisconnect).toBe(true);
      expect(result.sourceCommitted).toBe(true);
      expect(result.targetWorkspaceId).toBe("ws_target_99");
      expect(result.migratedTo?.targetHostId).toBe("srv_b");
    }
    expect(commitCalled).toBe(true);
    expect(refreshCalls).toEqual(["srv_a", "srv_b"]);
    expect(progressPhases.some((p) => p.phase === "reconciling")).toBe(true);

    // Optimistic migratedTo should be reflected in buildSidebarWorkspaceItem immediately
    const sidebarItem = buildSidebarWorkspaceItem({
      hostId: "srv_a",
      workspaceId: "ws_1",
      hostName: "Mac Studio",
      teamCollabEnabledOnHost: true,
      projected: null,
      liveRemote: null,
      agentInfo: null,
      usage: null,
      hostPolicies: null,
      baseGuard: null,
      baseTriage: null,
      wsHandoff: null,
      wsBudget: null,
      pinned: false,
    });
    expect(sidebarItem.migratedTo?.targetWorkspaceId).toBe("ws_target_99");
    expect(sidebarItem.lineageId).toBe("lin_1");

    regA.dispose();
    regB.dispose();
  });

  it("uses Channel B (app relay) with PCH1 binary chunks and automatically falls back to JSON Base64 when target rejects binary payloads", async () => {
    const chunk0Bytes = new Uint8Array([10, 20, 30, 40]);
    const chunk1Bytes = new Uint8Array([50, 60, 70]);
    const binStageCalls: number[] = [];
    const base64StagePayloads: Array<{ chunkIndex: number; chunkBase64: string }> = [];
    let exportInputSeen: unknown = null;
    let importInputSeen: unknown = null;

    const regA = registerTeamCollabHost({
      hostId: "srv_a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_a"),
      probeCrossHost: async () => makeProbe("srv_a", { connectedHostIds: [] }),
      fetchHandoffDetail: async () => ({
        workspaceId: "ws_1",
        owner: null,
        pendingTeam: null,
        brief: null,
        events: [],
        annotations: [],
        suggestedReturnTarget: null,
        mirrorRelativePath: ".paseo/HANDOFF.md",
        changedFiles: [],
        openAnnotationCount: 0,
        openActionRequiredCount: 0,
      }),
      startCrossHostExport: async (input) => {
        exportInputSeen = input;
        return {
          ok: true,
          jobId: "job_exp_1",
          exportId: "exp_1",
          transferId: input.transferId ?? "xfer_relay_1",
          errorCode: null,
          message: null,
          blockedByRunningAgents: [],
        };
      },
      getCrossHostJobStatus: async ({ jobId }) => {
        const manifest: CrossHostArchiveManifest = {
          exportId: "exp_1",
          transferId: "xfer_relay_1",
          lineageId: "lin_1",
          sourceHostId: "srv_a",
          sourceWorkspaceId: "ws_1",
          fingerprint: makeProbe("srv_a").fingerprint!,
          sourceDigest: makeProbe("srv_a").sourceDigest!,
          fastPath: false,
          hasBundle: true,
          hasStagedPatch: false,
          hasUnstagedPatch: true,
          hasUntrackedArchive: false,
          untrackedCount: 0,
          archiveSizeBytes: 7,
          archiveSha256: "sha256:archive",
          chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
          totalChunks: 2,
          createdAt: "2026-11-30T05:00:00.000Z",
        };
        return {
          ok: true,
          found: true,
          jobId,
          kind: "export",
          status: "succeeded",
          phase: "exported",
          progress: 1,
          transferId: "xfer_relay_1",
          exportId: "exp_1",
          manifest,
          importResult: null,
          transferResult: null,
          errorCode: null,
          message: null,
          updatedAt: "2026-11-30T05:00:00.000Z",
        };
      },
      pullCrossHostArchiveChunkBin: async ({ transferId, exportId, chunkIndex }) =>
        encodeCrossHostChunkFrame(
          {
            transferId: transferId ?? "xfer_relay_1",
            exportId,
            chunkIndex,
            totalChunks: 2,
            sha256: `sha_chunk_${chunkIndex}`,
          },
          chunkIndex === 0 ? chunk0Bytes : chunk1Bytes,
        ),
      pullCrossHostArchiveChunk: async ({ exportId, chunkIndex }) => ({
        ok: true,
        exportId,
        chunkIndex,
        totalChunks: 2,
        chunkSizeBytes: chunkIndex === 0 ? chunk0Bytes.byteLength : chunk1Bytes.byteLength,
        chunkSha256: `sha_chunk_${chunkIndex}`,
        chunkBase64: uint8ArrayToBase64(chunkIndex === 0 ? chunk0Bytes : chunk1Bytes),
        errorCode: null,
        message: null,
      }),
      commitCrossHostSource: async (input) => ({
        ok: true,
        workspaceId: input.workspaceId,
        transferId: input.transferId,
        archived: true,
        archiveWarnings: [],
        migratedTo: null,
        event: null,
        errorCode: null,
        message: null,
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const regB = registerTeamCollabHost({
      hostId: "srv_b",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_b"),
      stageCrossHostArchiveChunkBin: async () => {
        binStageCalls.push(1);
        throw new Error(
          "Unknown plugin RPC: team_collab.handoff.cross_host_archive_chunk_stage_bin.request",
        );
      },
      stageCrossHostArchiveChunk: async (input) => {
        base64StagePayloads.push({
          chunkIndex: input.chunkIndex,
          chunkBase64: input.chunkBase64,
        });
        return {
          ok: true,
          transferId: input.transferId,
          chunkIndex: input.chunkIndex,
          receivedChunks: input.chunkIndex + 1,
          totalChunks: input.totalChunks,
          complete: input.chunkIndex + 1 === input.totalChunks,
          errorCode: null,
          message: null,
        };
      },
      startCrossHostImport: async (input) => {
        importInputSeen = input;
        return {
          ok: true,
          jobId: "job_imp_1",
          transferId: input.transferId,
          errorCode: null,
          message: null,
        };
      },
      getCrossHostJobStatus: async ({ jobId }) => ({
        ok: true,
        found: true,
        jobId,
        kind: "import",
        status: "succeeded",
        phase: "completed",
        progress: 1,
        transferId: "xfer_relay_1",
        exportId: null,
        manifest: null,
        importResult: makeImportResult("xfer_relay_1"),
        transferResult: null,
        errorCode: null,
        message: null,
        updatedAt: "2026-11-30T05:01:00.000Z",
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const res = await executeCrossHostHandoff({
      sourceHostId: "srv_a",
      targetHostId: "srv_b",
      workspaceId: "ws_1",
      targetMode: "new_project",
      newProjectPath: "/srv/projects/paseo",
      targetKnownBranchShas: ["sha_known_a", "sha_known_b", "sha_known_a"],
      targetHeadSha: "sha_head_b",
      targetKind: "team",
      targetTeamId: "qa",
      archiveSource: true,
      pollIntervalMs: 0,
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.channel).toBe("app_relay");
      expect(res.sourceArchived).toBe(true);
      expect(res.targetWorkspaceId).toBe("ws_target_99");
    }

    expect(exportInputSeen).toMatchObject({
      workspaceId: "ws_1",
      targetMode: "new_project",
      targetKnownBranchShas: ["sha_known_a", "sha_known_b"],
      targetHeadSha: "sha_head_b",
    });

    // Binary attempted once for chunk 0 -> downgraded to Base64 for chunk 0 & chunk 1
    expect(binStageCalls).toHaveLength(1);
    expect(base64StagePayloads).toEqual([
      { chunkIndex: 0, chunkBase64: uint8ArrayToBase64(chunk0Bytes) },
      { chunkIndex: 1, chunkBase64: uint8ArrayToBase64(chunk1Bytes) },
    ]);
    expect(importInputSeen).toMatchObject({
      targetMode: "new_project",
      newProjectPath: "/srv/projects/paseo",
      collaboration: { targetKind: "team", targetTeamId: "qa" },
    });

    regA.dispose();
    regB.dispose();
  });

  it("projects lineageId & migratedTo from workspace metadata and clears optimistic lock on unlockCrossHostWorkspaceOnHost", async () => {
    const migrated: MigratedToMetadata = {
      targetHostId: "srv_b",
      targetHostLabel: "Linux NUC",
      targetWorkspaceId: "ws_b_1",
      targetBranch: "feat/x",
      targetCommitSha: "abcdef1234567",
      lineageId: "lin_roundtrip",
      transferId: "xfer_rt_1",
      migratedAt: "2026-11-30T05:10:00.000Z",
    };

    const itemFromMeta = buildSidebarWorkspaceItem({
      hostId: "srv_a",
      workspaceId: "ws_1",
      hostName: "Mac Studio",
      teamCollabEnabledOnHost: true,
      projected: null,
      liveRemote: {
        id: "ws_1",
        projectId: "proj_a",
        projectDisplayName: "Paseo",
        projectRootPath: "/repo/paseo",
        workspaceDirectory: "/repo/paseo/.worktrees/ws_1",
        projectKind: "git",
        workspaceKind: "worktree",
        name: "WS 1",
        title: "WS 1",
        archivingAt: null,
        status: "done",
        statusEnteredAt: null,
        activityAt: "2026-11-30T05:10:00.000Z",
        scripts: [],
        gitRuntime: null,
        githubRuntime: null,
        metadata: {
          [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_roundtrip",
          [TEAM_COLLAB_MIGRATED_TO_META_KEY]: migrated,
        },
      } as never,
      agentInfo: null,
      usage: null,
      hostPolicies: null,
      baseGuard: null,
      baseTriage: null,
      wsHandoff: null,
      wsBudget: null,
      pinned: false,
    });
    expect(itemFromMeta.lineageId).toBe("lin_roundtrip");
    expect(itemFromMeta.migratedTo).toEqual(migrated);

    const regA = registerTeamCollabHost({
      hostId: "srv_a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_a"),
      unlockCrossHostWorkspace: async ({ workspaceId }) => ({
        ok: true,
        workspaceId,
        unlocked: true,
        previousMigratedTo: migrated,
        errorCode: null,
        message: null,
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    setOptimisticCrossHostMigratedTo("srv_a", "ws_1", migrated, "lin_roundtrip");
    const unlockRes = await unlockCrossHostWorkspaceOnHost({
      hostId: "srv_a",
      workspaceId: "ws_1",
      actorMemberId: "alice",
    });
    expect(unlockRes.ok).toBe(true);
    expect(unlockRes.unlocked).toBe(true);

    const afterUnlock = buildSidebarWorkspaceItem({
      hostId: "srv_a",
      workspaceId: "ws_1",
      hostName: "Mac Studio",
      teamCollabEnabledOnHost: true,
      projected: null,
      liveRemote: null,
      agentInfo: null,
      usage: null,
      hostPolicies: null,
      baseGuard: null,
      baseTriage: null,
      wsHandoff: null,
      wsBudget: null,
      pinned: false,
    });
    expect(afterUnlock.migratedTo).toBeNull();

    regA.dispose();
  });

  it("retries transient getCrossHostStatus disconnect errors during reconciliation until target import succeeds", async () => {
    let statusCalls = 0;

    const regA = registerTeamCollabHost({
      hostId: "srv_a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_a"),
      probeCrossHost: async () => makeProbe("srv_a", { connectedHostIds: ["srv_b"] }),
      startCrossHostTransfer: async (input) => ({
        ok: true,
        jobId: "job_direct_retry",
        transferId: input.transferId ?? "xfer_retry",
        errorCode: null,
        message: null,
        blockedByRunningAgents: [],
      }),
      getCrossHostJobStatus: async () => {
        throw Object.assign(new Error("Transport connection lost"), {
          code: "DAEMON_CONNECTION_LOST",
          outcome: "unknown",
        });
      },
      commitCrossHostSource: async (input) => ({
        ok: true,
        workspaceId: input.workspaceId,
        transferId: input.transferId,
        archived: false,
        archiveWarnings: [],
        migratedTo: {
          targetHostId: "srv_b",
          targetHostLabel: "Linux NUC",
          targetWorkspaceId: "ws_target_99",
          targetBranch: "feat/cross-host",
          targetCommitSha: "2222222222222222222222222222222222222222",
          lineageId: "lin_1",
          transferId: input.transferId,
          migratedAt: "2026-11-30T05:00:05.000Z",
        },
        event: null,
        errorCode: null,
        message: null,
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const regB = registerTeamCollabHost({
      hostId: "srv_b",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_b"),
      getCrossHostStatus: async ({ transferId }) => {
        statusCalls += 1;
        if (statusCalls <= 2) {
          throw Object.assign(new Error("Transient DAEMON_CONNECTION_LOST while polling"), {
            code: "DAEMON_CONNECTION_LOST",
            outcome: "unknown",
          });
        }
        if (statusCalls === 3) {
          return {
            ok: true,
            found: true,
            transferId,
            status: "importing",
            importResult: null,
            errorCode: null,
            message: null,
            updatedAt: "2026-11-30T05:00:01.000Z",
          };
        }
        return {
          ok: true,
          found: true,
          transferId,
          status: "succeeded",
          importResult: makeImportResult(transferId),
          errorCode: null,
          message: null,
          updatedAt: "2026-11-30T05:00:03.000Z",
        };
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const res = await executeCrossHostHandoff({
      sourceHostId: "srv_a",
      targetHostId: "srv_b",
      targetHostLabel: "Linux NUC",
      workspaceId: "ws_1",
      targetMode: "existing_project",
      targetProjectId: "proj_b",
      targetKind: "member",
      targetMemberId: "alice",
      pollIntervalMs: 0,
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.reconciledAfterDisconnect).toBe(true);
      expect(res.targetWorkspaceId).toBe("ws_target_99");
    }
    expect(statusCalls).toBe(4);

    regA.dispose();
    regB.dispose();
  });

  it("forwards export agentCarryover in app_relay and surfaces launchedAgentIds & launchAgentWarning", async () => {
    let importPayloadSeen: Record<string, unknown> | null = null;
    const sampleCarryover = {
      primaryAgentId: "ag_src_1",
      agents: [
        {
          sourceAgentId: "ag_src_1",
          provider: "codex",
          model: "gpt-5.4",
          thinkingOptionId: "high",
          modeId: "auto",
          title: "Main Codex",
          status: "idle",
          lastActivityAt: "2026-11-30T05:00:00.000Z",
          parentAgentId: null,
          labels: { role: "backend" },
          agentHarness: { role: "backend", phase: "execute", currentTier: "standard" },
          recentTurns: [],
          timelineTail: [],
        },
      ],
    };

    const regA = registerTeamCollabHost({
      hostId: "srv_a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_a"),
      probeCrossHost: async () => makeProbe("srv_a", { connectedHostIds: [] }),
      fetchHandoffDetail: async () => ({
        workspaceId: "ws_1",
        owner: null,
        pendingTeam: null,
        brief: null,
        events: [],
        annotations: [],
        suggestedReturnTarget: null,
        mirrorRelativePath: ".paseo/HANDOFF.md",
        changedFiles: [],
        openAnnotationCount: 0,
        openActionRequiredCount: 0,
      }),
      startCrossHostExport: async (input) => ({
        ok: true,
        jobId: "job_exp_carry",
        exportId: "exp_carry",
        transferId: input.transferId ?? "xfer_carry_1",
        errorCode: null,
        message: null,
        blockedByRunningAgents: [],
      }),
      getCrossHostJobStatus: async () => ({
        ok: true,
        found: true,
        jobId: "job_exp_carry",
        kind: "export",
        status: "succeeded",
        phase: "completed",
        progress: 1,
        transferId: "xfer_carry_1",
        exportId: "exp_carry",
        manifest: {
          exportId: "exp_carry",
          transferId: "xfer_carry_1",
          lineageId: "lin_1",
          sourceHostId: "srv_a",
          sourceWorkspaceId: "ws_1",
          fingerprint: makeProbe("srv_a").fingerprint!,
          sourceDigest: makeProbe("srv_a").sourceDigest!,
          fastPath: true,
          hasBundle: false,
          hasStagedPatch: false,
          hasUnstagedPatch: false,
          hasUntrackedArchive: false,
          untrackedCount: 0,
          archiveSizeBytes: 0,
          archiveSha256: null,
          chunkSizeBytes: 2_097_152,
          totalChunks: 0,
          createdAt: "2026-11-30T05:00:00.000Z",
        },
        agentCarryover: sampleCarryover,
        importResult: null,
        transferResult: null,
        errorCode: null,
        message: null,
        updatedAt: "2026-11-30T05:00:01.000Z",
      }),
      commitCrossHostSource: async () => ({
        ok: true,
        workspaceId: "ws_1",
        transferId: "xfer_carry_1",
        archived: false,
        archiveWarnings: [],
        migratedTo: null,
        event: null,
        errorCode: null,
        message: null,
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const regB = registerTeamCollabHost({
      hostId: "srv_b",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_b"),
      probeCrossHost: async () => makeProbe("srv_b"),
      startCrossHostImport: async (input) => {
        importPayloadSeen = input as unknown as Record<string, unknown>;
        return {
          ok: true,
          jobId: "job_imp_carry",
          transferId: input.transferId,
          errorCode: null,
          message: null,
        };
      },
      getCrossHostJobStatus: async () => ({
        ok: true,
        found: true,
        jobId: "job_imp_carry",
        kind: "import",
        status: "succeeded",
        phase: "completed",
        progress: 1,
        transferId: "xfer_carry_1",
        exportId: null,
        manifest: null,
        importResult: {
          ...makeImportResult("xfer_carry_1"),
          launchedAgentId: "ag_tgt_1",
          launchedAgentIds: ["ag_tgt_1"],
          launchedAgentProvider: "claude",
          launchAgentWarning:
            "Source provider 'codex' is unavailable on target host; fell back to 'claude'.",
        },
        transferResult: null,
        errorCode: null,
        message: null,
        updatedAt: "2026-11-30T05:00:02.000Z",
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const res = await executeCrossHostHandoff({
      sourceHostId: "srv_a",
      targetHostId: "srv_b",
      targetHostLabel: "Linux NUC",
      workspaceId: "ws_1",
      targetMode: "existing_project",
      targetProjectId: "proj_b",
      targetKind: "member",
      targetMemberId: "alice",
      carryoverAgents: true,
      pollIntervalMs: 0,
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.launchedAgentId).toBe("ag_tgt_1");
      expect(res.launchedAgentIds).toEqual(["ag_tgt_1"]);
      expect(res.launchedAgentProvider).toBe("claude");
      expect(res.launchAgentWarning).toContain("fell back to 'claude'");
    }
    const capturedImport = importPayloadSeen as Record<string, unknown> | null;
    expect(
      (capturedImport?.collaboration as Record<string, unknown> | undefined)?.agentCarryover,
    ).toEqual(sampleCarryover);
    expect(capturedImport?.carryoverAgents).toBe(true);

    let exportInputOff: Record<string, unknown> | null = null;
    let importInputOff: Record<string, unknown> | null = null;
    const regAOff = registerTeamCollabHost({
      hostId: "srv_a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_a"),
      probeCrossHost: async () => makeProbe("srv_a", { connectedHostIds: [] }),
      fetchHandoffDetail: async () => ({
        workspaceId: "ws_1",
        owner: null,
        pendingTeam: null,
        brief: null,
        events: [],
        annotations: [],
        suggestedReturnTarget: null,
        mirrorRelativePath: ".paseo/HANDOFF.md",
        changedFiles: [],
        openAnnotationCount: 0,
        openActionRequiredCount: 0,
      }),
      startCrossHostExport: async (input) => {
        exportInputOff = input as unknown as Record<string, unknown>;
        return {
          ok: true,
          jobId: "job_exp_off",
          exportId: "exp_off",
          transferId: input.transferId ?? "xfer_off_1",
          errorCode: null,
          message: null,
          blockedByRunningAgents: [],
        };
      },
      getCrossHostJobStatus: async () => ({
        ok: true,
        found: true,
        jobId: "job_exp_off",
        kind: "export",
        status: "succeeded",
        phase: "completed",
        progress: 1,
        transferId: "xfer_off_1",
        exportId: "exp_off",
        manifest: {
          exportId: "exp_off",
          transferId: "xfer_off_1",
          lineageId: "lin_1",
          sourceHostId: "srv_a",
          sourceWorkspaceId: "ws_1",
          fingerprint: makeProbe("srv_a").fingerprint!,
          sourceDigest: makeProbe("srv_a").sourceDigest!,
          fastPath: true,
          hasBundle: false,
          hasStagedPatch: false,
          hasUnstagedPatch: false,
          hasUntrackedArchive: false,
          untrackedCount: 0,
          archiveSizeBytes: 0,
          archiveSha256: null,
          chunkSizeBytes: 2_097_152,
          totalChunks: 0,
          createdAt: "2026-11-30T05:00:00.000Z",
        },
        agentCarryover: sampleCarryover,
        importResult: null,
        transferResult: null,
        errorCode: null,
        message: null,
        updatedAt: "2026-11-30T05:00:01.000Z",
      }),
      commitCrossHostSource: async () => ({
        ok: true,
        workspaceId: "ws_1",
        transferId: "xfer_off_1",
        archived: false,
        archiveWarnings: [],
        migratedTo: null,
        event: null,
        errorCode: null,
        message: null,
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const regBOff = registerTeamCollabHost({
      hostId: "srv_b",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_b"),
      probeCrossHost: async () => makeProbe("srv_b"),
      startCrossHostImport: async (input) => {
        importInputOff = input as unknown as Record<string, unknown>;
        return {
          ok: true,
          jobId: "job_imp_off",
          transferId: input.transferId,
          errorCode: null,
          message: null,
        };
      },
      getCrossHostJobStatus: async () => ({
        ok: true,
        found: true,
        jobId: "job_imp_off",
        kind: "import",
        status: "succeeded",
        phase: "completed",
        progress: 1,
        transferId: "xfer_off_1",
        exportId: null,
        manifest: null,
        importResult: makeImportResult("xfer_off_1"),
        transferResult: null,
        errorCode: null,
        message: null,
        updatedAt: "2026-11-30T05:00:02.000Z",
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const resOff = await executeCrossHostHandoff({
      sourceHostId: "srv_a",
      targetHostId: "srv_b",
      targetHostLabel: "Linux NUC",
      workspaceId: "ws_1",
      targetMode: "existing_project",
      targetProjectId: "proj_b",
      targetKind: "member",
      targetMemberId: "alice",
      carryoverAgents: false,
      pollIntervalMs: 0,
    });
    expect(resOff.ok).toBe(true);
    expect((exportInputOff as Record<string, unknown> | null)?.carryoverAgents).toBe(false);
    expect((importInputOff as Record<string, unknown> | null)?.carryoverAgents).toBe(false);
    expect(
      (
        (importInputOff as Record<string, unknown> | null)?.collaboration as
          | Record<string, unknown>
          | undefined
      )?.agentCarryover,
    ).toBeUndefined();

    regA.dispose();
    regB.dispose();
    regAOff.dispose();
    regBOff.dispose();
  });

  it("selects app_relay when sourceProbe.supportsDaemonDirect is false and preserves daemon_direct for true/undefined", () => {
    const regA = registerTeamCollabHost({
      hostId: "srv_a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_a"),
      startCrossHostTransfer: async () => ({
        ok: true,
        jobId: "j1",
        transferId: "x1",
        errorCode: null,
        message: null,
        blockedByRunningAgents: [],
      }),
      getCrossHostJobStatus: async () => ({
        ok: true,
        found: true,
        jobId: "j1",
        kind: "transfer",
        status: "succeeded",
        phase: "completed",
        progress: 1,
        transferId: "x1",
        exportId: null,
        manifest: null,
        importResult: null,
        transferResult: null,
        errorCode: null,
        message: null,
        updatedAt: "2026-11-30T05:00:00.000Z",
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const sourceEntry = {
      hostId: "srv_a",
      latestSnapshot: null,
      assignWorkspace: async (workspaceId: string) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_a"),
      startCrossHostTransfer: async () => ({
        ok: true,
        jobId: "j1",
        transferId: "x1",
        errorCode: null,
        message: null,
        blockedByRunningAgents: [],
      }),
      getCrossHostJobStatus: async () => ({
        ok: true,
        found: true,
        jobId: "j1",
        kind: "transfer" as const,
        status: "succeeded" as const,
        phase: "completed",
        progress: 1,
        transferId: "x1",
        exportId: null,
        manifest: null,
        importResult: null,
        transferResult: null,
        errorCode: null,
        message: null,
        updatedAt: "2026-11-30T05:00:00.000Z",
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    };

    // Standard Paseo explicitly signals supportsDaemonDirect: false -> always app_relay even if connectedHostIds includes target
    expect(
      selectCrossHostChannel(
        makeProbe("srv_a", { connectedHostIds: ["srv_b"], supportsDaemonDirect: false }),
        sourceEntry,
        "srv_b",
      ),
    ).toBe("app_relay");

    // Modified Paseo with supportsDaemonDirect: true -> daemon_direct
    expect(
      selectCrossHostChannel(
        makeProbe("srv_a", { connectedHostIds: ["srv_b"], supportsDaemonDirect: true }),
        sourceEntry,
        "srv_b",
      ),
    ).toBe("daemon_direct");

    // Legacy modified host without supportsDaemonDirect field (undefined) -> preserves daemon_direct
    expect(
      selectCrossHostChannel(
        makeProbe("srv_a", { connectedHostIds: ["srv_b"], supportsDaemonDirect: undefined }),
        sourceEntry,
        "srv_b",
      ),
    ).toBe("daemon_direct");

    regA.dispose();
  });

  it("automatically downgrades from daemon_direct to app_relay reusing transferId when daemon-direct fails due to missing plugins.invoke", async () => {
    let transferStartTransferId = "";
    let exportTransferId = "";
    let importTransferId = "";
    let commitTransferId = "";

    const regA = registerTeamCollabHost({
      hostId: "srv_a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_a"),
      // Probe omits supportsDaemonDirect so Channel A is attempted first
      probeCrossHost: async () => makeProbe("srv_a", { connectedHostIds: ["srv_b"] }),
      fetchHandoffDetail: async () => ({
        workspaceId: "ws_1",
        owner: null,
        pendingTeam: null,
        brief: null,
        events: [],
        annotations: [],
        suggestedReturnTarget: null,
        mirrorRelativePath: ".paseo/HANDOFF.md",
        changedFiles: [],
        openAnnotationCount: 0,
        openActionRequiredCount: 0,
      }),
      startCrossHostTransfer: async (input) => {
        transferStartTransferId = input.transferId ?? "";
        return {
          ok: true,
          jobId: "job_direct_fail",
          transferId: transferStartTransferId,
          errorCode: null,
          message: null,
          blockedByRunningAgents: [],
        };
      },
      startCrossHostExport: async (input) => {
        exportTransferId = input.transferId ?? "";
        return {
          ok: true,
          jobId: "job_exp_fallback",
          exportId: "exp_fallback",
          transferId: exportTransferId,
          errorCode: null,
          message: null,
          blockedByRunningAgents: [],
        };
      },
      getCrossHostJobStatus: async ({ jobId }) => {
        if (jobId === "job_direct_fail") {
          return {
            ok: true,
            found: true,
            jobId,
            kind: "transfer",
            status: "failed",
            phase: "failed",
            progress: 1,
            transferId: transferStartTransferId,
            exportId: null,
            manifest: null,
            importResult: null,
            transferResult: null,
            errorCode: "unsupported_remote_plugin",
            message:
              "Target host client does not expose plugins.invoke; daemon-direct transfer is unavailable on this Paseo host.",
            updatedAt: "2026-11-30T05:00:00.000Z",
          };
        }
        return {
          ok: true,
          found: true,
          jobId,
          kind: "export",
          status: "succeeded",
          phase: "completed",
          progress: 1,
          transferId: exportTransferId,
          exportId: "exp_fallback",
          manifest: {
            exportId: "exp_fallback",
            transferId: exportTransferId,
            lineageId: "lin_1",
            sourceHostId: "srv_a",
            sourceWorkspaceId: "ws_1",
            fingerprint: makeProbe("srv_a").fingerprint!,
            sourceDigest: makeProbe("srv_a").sourceDigest!,
            fastPath: true,
            hasBundle: false,
            hasStagedPatch: false,
            hasUnstagedPatch: false,
            hasUntrackedArchive: false,
            untrackedCount: 0,
            archiveSizeBytes: 0,
            archiveSha256: null,
            chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
            totalChunks: 0,
            createdAt: "2026-11-30T05:00:00.000Z",
          },
          importResult: null,
          transferResult: null,
          errorCode: null,
          message: null,
          updatedAt: "2026-11-30T05:00:01.000Z",
        };
      },
      commitCrossHostSource: async (input) => {
        commitTransferId = input.transferId;
        return {
          ok: true,
          workspaceId: input.workspaceId,
          transferId: input.transferId,
          archived: false,
          archiveWarnings: [],
          migratedTo: null,
          event: null,
          errorCode: null,
          message: null,
        };
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const regB = registerTeamCollabHost({
      hostId: "srv_b",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_b"),
      probeCrossHost: async () => makeProbe("srv_b"),
      startCrossHostImport: async (input) => {
        importTransferId = input.transferId;
        return {
          ok: true,
          jobId: "job_imp_fallback",
          transferId: input.transferId,
          errorCode: null,
          message: null,
        };
      },
      getCrossHostJobStatus: async ({ jobId }) => ({
        ok: true,
        found: true,
        jobId,
        kind: "import",
        status: "succeeded",
        phase: "completed",
        progress: 1,
        transferId: importTransferId,
        exportId: null,
        manifest: null,
        importResult: makeImportResult(importTransferId),
        transferResult: null,
        errorCode: null,
        message: null,
        updatedAt: "2026-11-30T05:00:02.000Z",
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const progressEvents: CrossHostOrchestrationProgress[] = [];
    const res = await executeCrossHostHandoff({
      sourceHostId: "srv_a",
      targetHostId: "srv_b",
      targetHostLabel: "Linux NUC",
      workspaceId: "ws_1",
      targetMode: "existing_project",
      targetProjectId: "proj_b",
      targetKind: "member",
      targetMemberId: "alice",
      pollIntervalMs: 0,
      onProgress: (p) => progressEvents.push(p),
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.channel).toBe("app_relay");
      expect(res.transferId).toBe(transferStartTransferId);
    }
    expect(transferStartTransferId.length).toBeGreaterThan(0);
    expect(exportTransferId).toBe(transferStartTransferId);
    expect(importTransferId).toBe(transferStartTransferId);
    expect(commitTransferId).toBe(transferStartTransferId);
    expect(progressEvents.some((p) => p.phase === "failed")).toBe(false);
    expect(progressEvents.some((p) => p.channel === "app_relay" && p.phase === "exporting")).toBe(
      true,
    );
    expect(progressEvents.some((p) => p.channel === "app_relay" && p.phase === "succeeded")).toBe(
      true,
    );

    // Non-plugins.invoke unsupported_remote_plugin error (target truly lacks plugin) must NOT fallback
    let exportCalledForTrulyUnsupported = false;
    const regATrulyUnsupported = registerTeamCollabHost({
      hostId: "srv_a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_a"),
      probeCrossHost: async () => makeProbe("srv_a", { connectedHostIds: ["srv_b"] }),
      startCrossHostTransfer: async (input) => ({
        ok: true,
        jobId: "job_direct_no_plugin",
        transferId: input.transferId ?? "xfer_no_plugin",
        errorCode: null,
        message: null,
        blockedByRunningAgents: [],
      }),
      startCrossHostExport: async (input) => {
        exportCalledForTrulyUnsupported = true;
        return {
          ok: true,
          jobId: "job_never",
          exportId: "exp_never",
          transferId: input.transferId ?? "xfer_no_plugin",
          errorCode: null,
          message: null,
          blockedByRunningAgents: [],
        };
      },
      getCrossHostJobStatus: async ({ jobId }) => ({
        ok: true,
        found: true,
        jobId,
        kind: "transfer",
        status: "failed",
        phase: "failed",
        progress: 1,
        transferId: "xfer_no_plugin",
        exportId: null,
        manifest: null,
        importResult: null,
        transferResult: null,
        errorCode: "unsupported_remote_plugin",
        message: "Target host 'srv_b' does not support cross-host handoff.",
        updatedAt: "2026-11-30T05:00:00.000Z",
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const resFail = await executeCrossHostHandoff({
      sourceHostId: "srv_a",
      targetHostId: "srv_b",
      targetHostLabel: "Linux NUC",
      workspaceId: "ws_1",
      targetMode: "existing_project",
      targetProjectId: "proj_b",
      targetKind: "member",
      targetMemberId: "alice",
      pollIntervalMs: 0,
    });
    expect(resFail.ok).toBe(false);
    if (!resFail.ok) {
      expect(resFail.channel).toBe("daemon_direct");
      expect(resFail.errorCode).toBe("unsupported_remote_plugin");
    }
    expect(exportCalledForTrulyUnsupported).toBe(false);

    regA.dispose();
    regATrulyUnsupported.dispose();
    regB.dispose();
  });

  it("backfills checklist, resultSummary, changedFiles, prUrl, blockingSummary, and actionKind via fetchHandoffDetail in Channel B", async () => {
    resetTeamCollabHostRegistry();
    let capturedCollaboration: Record<string, unknown> | null = null;
    let capturedCommitActionKind: string | undefined;
    const oversizedFiles = Array.from({ length: 220 }, (_, i) => `src/file_${i}.ts`);
    const manifest: CrossHostArchiveManifest = {
      exportId: "exp_backfill",
      transferId: "xfer_backfill",
      lineageId: "lin_backfill",
      sourceHostId: "srv_a",
      sourceHostLabel: "Mac Studio",
      sourceWorkspaceId: "ws_1",
      sourceWorkspaceTitle: "Auth Service",
      fingerprint: makeProbe("srv_a").fingerprint!,
      sourceDigest: makeProbe("srv_a").sourceDigest!,
      fastPath: true,
      hasBundle: false,
      hasStagedPatch: false,
      hasUnstagedPatch: false,
      hasUntrackedArchive: false,
      untrackedCount: 0,
      archiveSizeBytes: 0,
      archiveSha256: null,
      chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
      totalChunks: 0,
      createdAt: "2026-12-01T00:00:00.000Z",
    };

    const regA = registerTeamCollabHost({
      hostId: "srv_a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_a"),
      probeCrossHost: async () => makeProbe("srv_a"),
      fetchHandoffDetail: async () => ({
        workspaceId: "ws_1",
        owner: null,
        pendingTeam: null,
        brief: {
          workspaceId: "ws_1",
          previousOwnerId: "bob",
          previousOwnerName: "Bob",
          currentOwnerId: null,
          currentOwnerName: null,
          assignedAt: "2026-12-01T00:00:00.000Z",
          branch: "feat/cross-host",
          isDirty: true,
          dirtyFileCount: 1,
          lastTurnAt: "2026-12-01T00:00:00.000Z",
          lastTurnOwnerName: "Bob",
          promptPreview: "Fix auth redirect",
          resultSummary: "Added PKCE state verification and unit tests.",
          changedFiles: {
            files: ["src/auth.ts"],
            totalFiles: 1,
            editCount: 1,
            shellCount: 0,
          },
          toolCallCount: 2,
          prUrl: "https://gitea.local/org/repo/pulls/42",
          stopKind: "completed",
          asksUser: false,
          blockingSummary: "Waiting on QA review",
          handoffId: "hof_prev",
          status: "changes_requested",
          pendingTeamId: null,
          pendingTeamStatus: null,
          fromTeamId: "be",
          toTeamId: "qa",
          note: "Check redirect URI",
          openAnnotationCount: 1,
          openActionRequiredCount: 1,
          hopCount: 1,
        },
        events: [
          {
            handoffId: "hof_prev",
            workspaceId: "ws_1",
            seq: 1,
            actionKind: "handoff",
            status: "handed_off",
            fromOwnerId: "bob",
            fromOwnerName: "Bob",
            fromTeamId: "be",
            toTargetKind: "team",
            toMemberId: null,
            toMemberName: null,
            toTeamId: "qa",
            note: "Initial handoff",
            checklist: [{ id: "chk_1", text: "Run Safari smoke test", done: false }],
            gitBranch: "feat/cross-host",
            isDirty: true,
            dirtyFileCount: 1,
            prUrl: "https://gitea.local/org/repo/pulls/42",
            resultSummarySnapshot: "Added PKCE state verification and unit tests.",
            changedFiles: ["src/auth.ts"],
            createdAt: "2026-12-01T00:00:00.000Z",
          },
        ],
        annotations: [
          {
            annotationId: "ann_1",
            workspaceId: "ws_1",
            handoffId: "hof_prev",
            anchorType: "file",
            anchorKey: "src/auth.ts",
            kind: "action_required",
            status: "open",
            authorId: "carol",
            authorName: "Carol",
            authorTeamId: "qa",
            body: "Handle missing nonce",
            resolutionNote: null,
            resolvedById: null,
            resolvedByName: null,
            createdAt: "2026-12-01T00:01:00.000Z",
            resolvedAt: null,
          },
        ],
        suggestedReturnTarget: null,
        mirrorRelativePath: ".paseo/HANDOFF.md",
        changedFiles: ["src/auth.ts", "src/dirty.ts", ...oversizedFiles],
        openAnnotationCount: 1,
        openActionRequiredCount: 1,
      }),
      startCrossHostExport: async (input) => ({
        ok: true,
        jobId: "job_exp_backfill",
        exportId: "exp_backfill",
        transferId: input.transferId ?? "xfer_backfill",
        errorCode: null,
        message: null,
        blockedByRunningAgents: [],
      }),
      getCrossHostJobStatus: async ({ jobId }) => ({
        ok: true,
        found: true,
        jobId,
        kind: "export",
        status: "succeeded",
        phase: "completed",
        progress: 1,
        transferId: "xfer_backfill",
        exportId: "exp_backfill",
        manifest,
        importResult: null,
        transferResult: null,
        errorCode: null,
        message: null,
        updatedAt: "2026-12-01T00:00:00.000Z",
      }),
      commitCrossHostSource: async (input) => {
        capturedCommitActionKind = input.actionKind;
        return {
          ok: true,
          workspaceId: input.workspaceId,
          transferId: input.transferId,
          archived: false,
          archiveWarnings: [],
          migratedTo: null,
          event: null,
          errorCode: null,
          message: null,
        };
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const regB = registerTeamCollabHost({
      hostId: "srv_b",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_b"),
      startCrossHostImport: async (input) => {
        capturedCollaboration = input.collaboration as unknown as Record<string, unknown>;
        return {
          ok: true,
          jobId: "job_imp_backfill",
          transferId: input.transferId,
          errorCode: null,
          message: null,
        };
      },
      getCrossHostJobStatus: async ({ jobId }) => ({
        ok: true,
        found: true,
        jobId,
        kind: "import",
        status: "succeeded",
        phase: "completed",
        progress: 1,
        transferId: "xfer_backfill",
        exportId: null,
        manifest: null,
        importResult: makeImportResult("xfer_backfill"),
        transferResult: null,
        errorCode: null,
        message: null,
        updatedAt: "2026-12-01T00:00:00.000Z",
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const res = await executeCrossHostHandoff({
      sourceHostId: "srv_a",
      targetHostId: "srv_b",
      targetHostLabel: "Linux NUC",
      workspaceId: "ws_1",
      targetMode: "existing_project",
      targetProjectId: "proj_b",
      targetKind: "member",
      targetMemberId: "alice",
      pollIntervalMs: 0,
    });

    expect(res.ok).toBe(true);
    expect(capturedCollaboration).not.toBeNull();
    expect(capturedCollaboration).toMatchObject({
      resultSummary: "Added PKCE state verification and unit tests.",
      prUrl: "https://gitea.local/org/repo/pulls/42",
      blockingSummary: "Waiting on QA review",
      actionKind: "return_changes",
      checklist: [{ id: "chk_1", text: "Run Safari smoke test", done: false }],
    });
    expect(capturedCommitActionKind).toBe("return_changes");
    const sentCollaboration = capturedCollaboration as Record<string, unknown> | null;
    const sentFiles = sentCollaboration?.changedFiles as string[] | undefined;
    expect(sentFiles).toContain("src/auth.ts");
    expect(sentFiles).toContain("src/dirty.ts");
    expect(sentFiles?.length).toBeLessThanOrEqual(100);

    regA.dispose();
    regB.dispose();
  });

  it("surfaces archiveWarnings on both app_relay commitRes and daemon_direct transferResult", async () => {
    resetTeamCollabHostRegistry();
    const relayManifest: CrossHostArchiveManifest = {
      exportId: "exp_warn",
      transferId: "xfer_warn_relay",
      lineageId: "lin_warn",
      sourceHostId: "srv_a",
      sourceWorkspaceId: "ws_1",
      fingerprint: makeProbe("srv_a").fingerprint!,
      sourceDigest: makeProbe("srv_a").sourceDigest!,
      fastPath: true,
      hasBundle: false,
      hasStagedPatch: false,
      hasUnstagedPatch: false,
      hasUntrackedArchive: false,
      untrackedCount: 0,
      archiveSizeBytes: 0,
      archiveSha256: null,
      chunkSizeBytes: CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
      totalChunks: 0,
      createdAt: "2026-12-21T00:00:00.000Z",
    };

    const regARelay = registerTeamCollabHost({
      hostId: "srv_a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_a"),
      probeCrossHost: async () => makeProbe("srv_a", { connectedHostIds: [] }),
      startCrossHostExport: async (input) => ({
        ok: true,
        jobId: "job_exp_warn",
        exportId: "exp_warn",
        transferId: input.transferId ?? "xfer_warn_relay",
        errorCode: null,
        message: null,
        blockedByRunningAgents: [],
      }),
      getCrossHostJobStatus: async ({ jobId }) => ({
        ok: true,
        found: true,
        jobId,
        kind: "export",
        status: "succeeded",
        phase: "completed",
        progress: 1,
        transferId: "xfer_warn_relay",
        exportId: "exp_warn",
        manifest: relayManifest,
        importResult: null,
        transferResult: null,
        errorCode: null,
        message: null,
        updatedAt: "2026-12-21T00:00:01.000Z",
      }),
      commitCrossHostSource: async (input) => ({
        ok: true,
        workspaceId: input.workspaceId,
        transferId: input.transferId,
        archived: false,
        archiveWarnings: ["Workspace has uncommitted changes"],
        migratedTo: null,
        event: null,
        errorCode: null,
        message: null,
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const regB = registerTeamCollabHost({
      hostId: "srv_b",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_b"),
      startCrossHostImport: async (input) => ({
        ok: true,
        jobId: "job_imp_warn",
        transferId: input.transferId,
        errorCode: null,
        message: null,
      }),
      getCrossHostJobStatus: async ({ jobId }) => ({
        ok: true,
        found: true,
        jobId,
        kind: "import",
        status: "succeeded",
        phase: "completed",
        progress: 1,
        transferId: "xfer_warn_relay",
        exportId: null,
        manifest: null,
        importResult: makeImportResult("xfer_warn_relay"),
        transferResult: null,
        errorCode: null,
        message: null,
        updatedAt: "2026-12-21T00:00:02.000Z",
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const relayRes = await executeCrossHostHandoff({
      sourceHostId: "srv_a",
      targetHostId: "srv_b",
      targetHostLabel: "Linux NUC",
      workspaceId: "ws_1",
      targetMode: "existing_project",
      targetProjectId: "proj_b",
      targetKind: "member",
      targetMemberId: "alice",
      archiveSource: true,
      pollIntervalMs: 0,
    });
    expect(relayRes.ok).toBe(true);
    if (relayRes.ok) {
      expect(relayRes.channel).toBe("app_relay");
      expect(relayRes.sourceArchived).toBe(false);
      expect(relayRes.archiveWarnings).toEqual(["Workspace has uncommitted changes"]);
    }

    regARelay.dispose();

    const regADirect = registerTeamCollabHost({
      hostId: "srv_a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => makeSnapshot("srv_a"),
      probeCrossHost: async () => makeProbe("srv_a", { connectedHostIds: ["srv_b"] }),
      startCrossHostTransfer: async (input) => ({
        ok: true,
        jobId: "job_dir_warn",
        transferId: input.transferId ?? "xfer_warn_direct",
        errorCode: null,
        message: null,
        blockedByRunningAgents: [],
      }),
      getCrossHostJobStatus: async ({ jobId }) => ({
        ok: true,
        found: true,
        jobId,
        kind: "transfer",
        status: "succeeded",
        phase: "completed",
        progress: 1,
        transferId: "xfer_warn_direct",
        exportId: null,
        manifest: null,
        importResult: makeImportResult("xfer_warn_direct"),
        transferResult: {
          transferId: "xfer_warn_direct",
          lineageId: "lin_warn",
          sourceWorkspaceId: "ws_1",
          targetHostId: "srv_b",
          targetHostLabel: "Linux NUC",
          targetWorkspaceId: "ws_target_99",
          targetBranch: "feat/cross-host",
          targetCommitSha: "2222222222222222222222222222222222222222",
          branchResolution: "create",
          sourceCommitted: true,
          sourceArchived: false,
          archiveWarnings: ["Unpushed commits on branch"],
          migratedTo: null,
          completedAt: "2026-12-21T00:00:03.000Z",
        },
        errorCode: null,
        message: null,
        updatedAt: "2026-12-21T00:00:03.000Z",
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const directRes = await executeCrossHostHandoff({
      sourceHostId: "srv_a",
      targetHostId: "srv_b",
      targetHostLabel: "Linux NUC",
      workspaceId: "ws_1",
      targetMode: "existing_project",
      targetProjectId: "proj_b",
      targetKind: "member",
      targetMemberId: "alice",
      archiveSource: true,
      pollIntervalMs: 0,
    });
    expect(directRes.ok).toBe(true);
    if (directRes.ok) {
      expect(directRes.channel).toBe("daemon_direct");
      expect(directRes.sourceArchived).toBe(false);
      expect(directRes.archiveWarnings).toEqual(["Unpushed commits on branch"]);
    }

    regADirect.dispose();
    regB.dispose();
  });
});
