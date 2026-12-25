import { describe, expect, it } from "vitest";
import {
  CROSS_HOST_CHUNK_FRAME_MAGIC,
  CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
  CrossHostAgentCarryoverPayloadSchema,
  CrossHostAgentCarryoverTimelineDataSchema,
  CrossHostBranchPlanSchema,
  CrossHostBranchResolutionSchema,
  CrossHostCollaborationPayloadSchema,
  CrossHostErrorCodeSchema,
  CrossHostGitFingerprintSchema,
  CrossHostSourceDigestSchema,
  CrossHostTargetProjectMatchSchema,
  decodeCrossHostChunkFrame,
  encodeCrossHostChunkFrame,
  HandoffEventSchema,
  HandoffSuggestedReturnTargetSchema,
  MigratedToMetadataSchema,
  parseWorkspaceLineageId,
  parseWorkspaceMigratedToMetadata,
  sanitizeCrossHostCollaborationSummaryFields,
  sanitizeLineageId,
  TEAM_COLLAB_LINEAGE_ID_META_KEY,
  TEAM_COLLAB_MIGRATED_TO_META_KEY,
  teamCollabHandoffCrossHostArchiveChunkPullBinRpc,
  teamCollabHandoffCrossHostArchiveChunkPullRpc,
  teamCollabHandoffCrossHostArchiveChunkStageBinRpc,
  teamCollabHandoffCrossHostArchiveChunkStageRpc,
  teamCollabHandoffCrossHostCommitSourceRpc,
  teamCollabHandoffCrossHostExportStartRpc,
  teamCollabHandoffCrossHostImportStartRpc,
  teamCollabHandoffCrossHostJobStatusRpc,
  teamCollabHandoffCrossHostPreflightRpc,
  teamCollabHandoffCrossHostProbeRpc,
  teamCollabHandoffCrossHostStatusRpc,
  teamCollabHandoffCrossHostTransferStartRpc,
  teamCollabHandoffCrossHostUnlockRpc,
  WorkspaceHandoffBriefSchema,
} from "../shared/contracts.js";
import { buildFlowBoardColumns, type FlowBoardCard } from "../shared/flow-board-model.js";
import { groupSidebarItems, type SidebarWorkspaceItem } from "../shared/sidebar-model.js";

/** Mirrors `@getpaseo/protocol` plugin binary frame payload ceiling (`100 MiB - route header - plugin header`). */
const MAX_PLUGIN_PAYLOAD_BYTES = 100 * 1024 * 1024 - (3 + 256) - (2 + 0xff + 2 + 0xffff);

function findNestedBytes(value: unknown, currentPath: string): string | null {
  if (value instanceof Uint8Array) return currentPath;
  if (typeof value !== "object" || value === null) return null;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findNestedBytes(value[index], `${currentPath}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  for (const [key, entry] of Object.entries(value)) {
    const found = findNestedBytes(entry, `${currentPath}.${key}`);
    if (found) return found;
  }
  return null;
}

function assertPluginWireValue(value: unknown, label: string): void {
  if (value instanceof Uint8Array) {
    if (value.byteLength > MAX_PLUGIN_PAYLOAD_BYTES) {
      throw new RangeError(
        `${label} is ${value.byteLength} bytes; one value carries at most ${MAX_PLUGIN_PAYLOAD_BYTES} bytes`,
      );
    }
    return;
  }
  const nested = findNestedBytes(value, label);
  if (nested) {
    throw new TypeError(
      `${nested} is a Uint8Array. Bytes cross the wire only as the whole value: send the Uint8Array itself, or encode it into the value.`,
    );
  }
}

describe("cross-host workspace metadata & lineage helpers", () => {
  it("exports canonical metadata keys and parses migrated-to and lineage-id safely", () => {
    expect(TEAM_COLLAB_LINEAGE_ID_META_KEY).toBe("team-collab.lineage-id");
    expect(TEAM_COLLAB_MIGRATED_TO_META_KEY).toBe("team-collab.migrated-to");

    expect(sanitizeLineageId("  lin_abc-123.v1  ")).toBe("lin_abc-123.v1");
    expect(sanitizeLineageId("")).toBeNull();
    expect(sanitizeLineageId("   ")).toBeNull();
    expect(sanitizeLineageId("../escape")).toBeNull();
    expect(sanitizeLineageId("lin bad")).toBeNull();
    expect(sanitizeLineageId("lin\nbad")).toBeNull();
    expect(sanitizeLineageId(null)).toBeNull();

    expect(parseWorkspaceLineageId({ [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "  lin_xyz_99  " })).toBe(
      "lin_xyz_99",
    );
    expect(parseWorkspaceLineageId("lin_direct_1")).toBe("lin_direct_1");
    expect(parseWorkspaceLineageId({ [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "bad space" })).toBeNull();
    expect(parseWorkspaceLineageId(null)).toBeNull();

    const migrated = {
      targetHostId: "srv_nuc1",
      targetHostLabel: "Linux NUC",
      targetWorkspaceId: "ws_target_1",
      targetBranch: "feat/cross-host",
      targetCommitSha: "deadbeef1234567890",
      lineageId: "lin_xyz_99",
      transferId: "xfer_001",
      migratedAt: "2026-11-30T04:00:00.000Z",
    };

    expect(MigratedToMetadataSchema.parse(migrated)).toEqual(migrated);
    expect(
      parseWorkspaceMigratedToMetadata({ [TEAM_COLLAB_MIGRATED_TO_META_KEY]: migrated }),
    ).toEqual(migrated);
    expect(parseWorkspaceMigratedToMetadata(migrated)).toEqual(migrated);
    expect(
      parseWorkspaceMigratedToMetadata({ [TEAM_COLLAB_MIGRATED_TO_META_KEY]: null }),
    ).toBeNull();
    expect(parseWorkspaceMigratedToMetadata({ targetHostId: "srv_nuc1" })).toBeNull();
    expect(parseWorkspaceMigratedToMetadata([])).toBeNull();
  });

  it("validates cross-host error codes, git fingerprints, source digests, preflight matches, and extended handoff schemas", () => {
    expect(CrossHostErrorCodeSchema.options).toEqual([
      "workspace_not_found",
      "not_git_repository",
      "empty_repository_without_commits",
      "repo_mismatch",
      "already_migrated",
      "running_agents_blocked",
      "active_terminals_blocked",
      "archive_size_exceeded",
      "symlink_rejected",
      "target_path_conflict",
      "source_modified_during_transfer",
      "lfs_unsupported",
      "submodule_dirty_unsupported",
      "unsupported_remote_plugin",
      "transfer_not_found",
      "transfer_failed",
    ]);

    const fp = CrossHostGitFingerprintSchema.parse({
      normalizedRemoteUrls: ["github.com/getpaseo/paseo"],
      rootCommitSha: "0000000000000000000000000000000000000001",
      headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      currentBranch: null,
      relativeSubdir: "packages/app",
      isWorktree: true,
    });
    expect(fp.currentBranch).toBeNull();
    expect(fp.relativeSubdir).toBe("packages/app");

    const digest = CrossHostSourceDigestSchema.parse({
      sourceHeadSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      sourceBranch: "feat/x",
      workingTreeDigest: "sha256:1234",
    });
    expect(digest.sourceBranch).toBe("feat/x");

    const match = CrossHostTargetProjectMatchSchema.parse({
      projectId: "proj_1",
      projectName: "paseo",
      rootPath: "/srv/repos/paseo",
      matchKind: "exact",
      matchedRemoteUrls: ["github.com/getpaseo/paseo"],
      rootCommitMatched: true,
    });
    expect(match.matchKind).toBe("exact");

    expect(CrossHostBranchResolutionSchema.options).toEqual([
      "create",
      "fast_forward",
      "reuse_lineage",
      "suffix",
    ]);
    const plan = CrossHostBranchPlanSchema.parse({
      resolution: "reuse_lineage",
      requestedBranch: "feat/x",
      resolvedBranch: "feat/x",
      reusedWorkspaceId: "ws_old",
    });
    expect(plan.reusedWorkspaceId).toBe("ws_old");

    const event = HandoffEventSchema.parse({
      handoffId: "hf_1",
      workspaceId: "ws_1",
      seq: 1,
      actionKind: "handoff",
      status: "handed_off",
      toTargetKind: "member",
      toMemberId: "bob",
      createdAt: "2026-11-30T04:00:00.000Z",
      lineageId: "lin_1",
      sourceHostId: "srv_a",
      targetHostId: "srv_b",
      targetWorkspaceId: "ws_2",
    });
    expect(event.lineageId).toBe("lin_1");
    expect(event.targetWorkspaceId).toBe("ws_2");

    const retTarget = HandoffSuggestedReturnTargetSchema.parse({
      targetKind: "member",
      memberId: "alice",
      hostId: "srv_a",
      hostLabel: "MacBook M4",
    });
    expect(retTarget.hostId).toBe("srv_a");
    expect(retTarget.hostLabel).toBe("MacBook M4");

    const brief = WorkspaceHandoffBriefSchema.parse({
      workspaceId: "ws_1",
      lineageId: "lin_1",
      migratedTo: {
        targetHostId: "srv_b",
        targetHostLabel: "Linux NUC",
        targetWorkspaceId: "ws_2",
        targetBranch: "feat/x",
        targetCommitSha: "deadbeef",
        lineageId: "lin_1",
        transferId: "xfer_1",
        migratedAt: "2026-11-30T04:00:00.000Z",
      },
    });
    expect(brief.migratedTo?.targetHostLabel).toBe("Linux NUC");
  });

  it("encodes and decodes PCH1 binary chunk frames cleanly without Buffer, including non-zero byteOffset views", () => {
    expect(CROSS_HOST_CHUNK_FRAME_MAGIC).toBe("PCH1");
    expect(CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES).toBe(2 * 1024 * 1024);

    const payload = new Uint8Array([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]);
    const header = {
      transferId: "xfer_chunk_1",
      exportId: "exp_1",
      chunkIndex: 0,
      totalChunks: 2,
      sha256: "abc123",
    };

    const frame = encodeCrossHostChunkFrame(header, payload);
    expect(() => assertPluginWireValue(frame, "chunk")).not.toThrow();

    const decoded = decodeCrossHostChunkFrame(frame);
    expect(decoded.header).toEqual(header);
    expect(Array.from(decoded.chunkBytes)).toEqual([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]);

    // Verify subarray view with non-zero byteOffset decodes accurately
    const padded = new Uint8Array(frame.byteLength + 10);
    padded.set([9, 9, 9, 9, 9], 0);
    padded.set(frame, 5);
    const view = padded.subarray(5, 5 + frame.byteLength);
    const decodedView = decodeCrossHostChunkFrame(view);
    expect(decodedView.header).toEqual(header);
    expect(Array.from(decodedView.chunkBytes)).toEqual([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]);

    // Empty chunk payload round-trip
    const emptyFrame = encodeCrossHostChunkFrame(
      { transferId: "xfer_empty", chunkIndex: 0, sha256: "e3b0c442" },
      new Uint8Array(0),
    );
    expect(decodeCrossHostChunkFrame(emptyFrame).chunkBytes.byteLength).toBe(0);

    // Reject bad magic / truncated / invalid header length
    const badMagic = new Uint8Array(frame);
    badMagic[0] = 0x58;
    expect(() => decodeCrossHostChunkFrame(badMagic)).toThrow(/magic/i);
    expect(() => decodeCrossHostChunkFrame(new Uint8Array(4))).toThrow();
    const truncated = frame.subarray(0, 10);
    expect(() => decodeCrossHostChunkFrame(truncated)).toThrow();
  });

  it("defines dotted .request cross-host RPC contracts and enforces wire-safe binary/JSON schemas", () => {
    expect(teamCollabHandoffCrossHostProbeRpc.name).toBe(
      "team_collab.handoff.cross_host_probe.request",
    );
    expect(teamCollabHandoffCrossHostPreflightRpc.name).toBe(
      "team_collab.handoff.cross_host_preflight.request",
    );
    expect(teamCollabHandoffCrossHostExportStartRpc.name).toBe(
      "team_collab.handoff.cross_host_export_start.request",
    );
    expect(teamCollabHandoffCrossHostArchiveChunkPullRpc.name).toBe(
      "team_collab.handoff.cross_host_archive_chunk_pull.request",
    );
    expect(teamCollabHandoffCrossHostArchiveChunkPullBinRpc.name).toBe(
      "team_collab.handoff.cross_host_archive_chunk_pull_bin.request",
    );
    expect(teamCollabHandoffCrossHostArchiveChunkStageRpc.name).toBe(
      "team_collab.handoff.cross_host_archive_chunk_stage.request",
    );
    expect(teamCollabHandoffCrossHostArchiveChunkStageBinRpc.name).toBe(
      "team_collab.handoff.cross_host_archive_chunk_stage_bin.request",
    );
    expect(teamCollabHandoffCrossHostImportStartRpc.name).toBe(
      "team_collab.handoff.cross_host_import_start.request",
    );
    expect(teamCollabHandoffCrossHostJobStatusRpc.name).toBe(
      "team_collab.handoff.cross_host_job_status.request",
    );
    expect(teamCollabHandoffCrossHostStatusRpc.name).toBe(
      "team_collab.handoff.cross_host_status.request",
    );
    expect(teamCollabHandoffCrossHostCommitSourceRpc.name).toBe(
      "team_collab.handoff.cross_host_commit_source.request",
    );
    expect(teamCollabHandoffCrossHostUnlockRpc.name).toBe(
      "team_collab.handoff.cross_host_unlock.request",
    );
    expect(teamCollabHandoffCrossHostTransferStartRpc.name).toBe(
      "team_collab.handoff.cross_host_transfer_start.request",
    );

    expect(teamCollabHandoffCrossHostProbeRpc.input.parse(undefined)).toEqual({});
    expect(
      teamCollabHandoffCrossHostProbeRpc.output.parse({
        ok: false,
        supported: true,
        workspaceId: "ws_empty",
        eligible: false,
        errorCode: "empty_repository_without_commits",
        message: "Repository has no commits yet",
      }),
    ).toMatchObject({
      ok: false,
      eligible: false,
      errorCode: "empty_repository_without_commits",
    });

    const pullInput = teamCollabHandoffCrossHostArchiveChunkPullRpc.input.parse({
      exportId: "exp_1",
      chunkIndex: 0,
    });
    expect(pullInput.encoding).toBe("base64");

    const pullBinOutput = encodeCrossHostChunkFrame(
      { transferId: "xfer_1", exportId: "exp_1", chunkIndex: 0, sha256: "abc" },
      new Uint8Array([1, 2, 3]),
    );
    expect(
      teamCollabHandoffCrossHostArchiveChunkPullBinRpc.output.parse(pullBinOutput),
    ).toBeInstanceOf(Uint8Array);
    expect(() =>
      assertPluginWireValue(
        teamCollabHandoffCrossHostArchiveChunkPullBinRpc.output.parse(pullBinOutput),
        "output",
      ),
    ).not.toThrow();

    expect(
      teamCollabHandoffCrossHostArchiveChunkStageBinRpc.input.parse(pullBinOutput),
    ).toBeInstanceOf(Uint8Array);
    expect(() =>
      assertPluginWireValue(
        teamCollabHandoffCrossHostArchiveChunkStageBinRpc.input.parse(pullBinOutput),
        "input",
      ),
    ).not.toThrow();

    expect(
      teamCollabHandoffCrossHostTransferStartRpc.input.safeParse({
        workspaceId: "ws_1",
        targetHostId: "srv_b",
        targetMode: "existing_project",
        targetProjectId: "proj_b",
        targetKind: "team",
        targetTeamId: "qa",
      }).success,
    ).toBe(true);

    // targetKind="team" without targetTeamId must fail validation
    expect(
      teamCollabHandoffCrossHostTransferStartRpc.input.safeParse({
        workspaceId: "ws_1",
        targetHostId: "srv_b",
        targetMode: "new_project",
        newProjectPath: "/srv/projects/paseo",
        targetKind: "team",
      }).success,
    ).toBe(false);

    // targetMode="existing_project" without targetProjectId must fail validation
    expect(
      teamCollabHandoffCrossHostTransferStartRpc.input.safeParse({
        workspaceId: "ws_1",
        targetHostId: "srv_b",
        targetMode: "existing_project",
        targetKind: "member",
        targetMemberId: "bob",
      }).success,
    ).toBe(false);

    expect(
      teamCollabHandoffCrossHostStatusRpc.output.parse({
        ok: true,
        found: true,
        transferId: "xfer_1",
        status: "succeeded",
        importResult: {
          transferId: "xfer_1",
          lineageId: "lin_1",
          targetHostId: "srv_b",
          targetHostLabel: "Linux NUC",
          targetProjectId: "proj_b",
          targetWorkspaceId: "ws_new",
          targetBranch: "feat/x",
          targetCommitSha: "deadbeef",
          branchResolution: "create",
          completedAt: "2026-11-30T04:01:00.000Z",
        },
      }),
    ).toMatchObject({
      status: "succeeded",
      importResult: { targetWorkspaceId: "ws_new", branchResolution: "create" },
    });

    expect(
      teamCollabHandoffCrossHostUnlockRpc.output.parse({
        ok: true,
        workspaceId: "ws_1",
        unlocked: true,
      }),
    ).toMatchObject({ unlocked: true, previousMigratedTo: null });
  });

  it("carries optional lineageId and migratedTo on SidebarWorkspaceItem and FlowBoardCard", () => {
    const migratedTo = {
      targetHostId: "srv_nuc1",
      targetHostLabel: "Linux NUC",
      targetWorkspaceId: "ws_target_1",
      targetBranch: "feat/x",
      targetCommitSha: "deadbeef",
      lineageId: "lin_1",
      transferId: "xfer_1",
      migratedAt: "2026-11-30T04:00:00.000Z",
    };

    const sidebarItem: SidebarWorkspaceItem = {
      key: '["srv_m4","ws_1"]',
      hostId: "srv_m4",
      workspaceId: "ws_1",
      teamCollabEnabledOnHost: true,
      title: "Cross-host task",
      isWorktree: true,
      owner: null,
      agentStatus: "idle",
      runningAgentCount: 0,
      labels: [],
      createdAtMs: 1_700_000_000_000,
      lastActivityAtMs: 1_700_000_000_000,
      pinned: false,
      lineageId: "lin_1",
      migratedTo,
    };

    const grouped = groupSidebarItems({
      items: [sidebarItem],
      groupBy: "none",
      sortBy: "recent",
      actingMemberId: null,
    });
    expect(grouped[0]?.items[0]?.lineageId).toBe("lin_1");
    expect(grouped[0]?.items[0]?.migratedTo).toEqual(migratedTo);

    const card: FlowBoardCard = {
      key: '["srv_m4","ws_1"]',
      hostId: "srv_m4",
      workspaceId: "ws_1",
      title: "Cross-host task",
      owner: null,
      lineageId: "lin_1",
      migratedTo,
    };

    const columns = buildFlowBoardColumns([card], "stage");
    const activeCol = columns.find((col) => col.stageId === "active");
    const poolCol = columns.find((col) => col.stageId === "pool");
    expect(poolCol?.cards).toHaveLength(0);
    expect(activeCol?.cards[0]?.lineageId).toBe("lin_1");
    expect(activeCol?.cards[0]?.migratedTo).toEqual(migratedTo);

    const teamColumns = buildFlowBoardColumns([card], "team");
    expect(teamColumns.find((col) => col.id === "team:unclaimed")).toBeUndefined();
  });

  it("validates agentCarryover schemas and maintains wire compatibility when omitted", () => {
    const carryover = CrossHostAgentCarryoverPayloadSchema.parse({
      primaryAgentId: "ag_main",
      agents: [
        {
          sourceAgentId: "ag_main",
          provider: "codex",
          model: "gpt-5.4",
          thinkingOptionId: "high",
          modeId: "auto",
          title: "Backend Feature",
          status: "idle",
          lastActivityAt: "2026-11-30T05:00:00.000Z",
          labels: { role: "backend" },
          agentHarness: { role: "backend", phase: "execute", currentTier: "standard" },
          recentTurns: [
            {
              timestamp: "2026-11-30T04:58:00.000Z",
              promptPreview: "Implement endpoint",
              resultSummary: "Added handler and tests",
              changedFiles: ["src/api.ts"],
              stopKind: "completed",
              toolCallCount: 4,
              prUrl: null,
            },
          ],
          timelineTail: [{ role: "assistant", text: "Done implementing endpoint" }],
        },
      ],
    });
    expect(carryover.primaryAgentId).toBe("ag_main");
    expect(carryover.agents[0]?.provider).toBe("codex");

    const cardData = CrossHostAgentCarryoverTimelineDataSchema.parse({
      kind: "team-collab-agent-carryover",
      version: 1,
      sourceHostId: "srv_a",
      sourceHostLabel: "Mac Studio",
      sourceWorkspaceId: "ws_1",
      sourceAgentId: "ag_main",
      sourceProvider: "codex",
      sourceModel: "gpt-5.4",
      effectiveProvider: "codex",
      effectiveModel: "gpt-5.4",
      agentHarnessRole: "backend",
      handoffNote: "Continue review fixes",
      openAnnotationCount: 2,
      recentTurns: carryover.agents[0]!.recentTurns,
      timelineTail: carryover.agents[0]!.timelineTail,
      landedAt: "2026-11-30T05:01:00.000Z",
    });
    expect(cardData.kind).toBe("team-collab-agent-carryover");
    expect(() => assertPluginWireValue(cardData, "cardData")).not.toThrow();

    const legacyProbe = teamCollabHandoffCrossHostProbeRpc.output.parse({
      ok: true,
      supported: true,
    });
    expect(legacyProbe.workspaceAgents).toBeUndefined();
    expect(legacyProbe.supportsDaemonDirect).toBeUndefined();

    const standardProbe = teamCollabHandoffCrossHostProbeRpc.output.parse({
      ok: true,
      supported: true,
      supportsDaemonDirect: false,
    });
    expect(standardProbe.supportsDaemonDirect).toBe(false);

    const directProbe = teamCollabHandoffCrossHostProbeRpc.output.parse({
      ok: true,
      supported: true,
      supportsDaemonDirect: true,
    });
    expect(directProbe.supportsDaemonDirect).toBe(true);

    expect(() =>
      assertPluginWireValue({ nested: { bytes: new Uint8Array([1, 2, 3]) } }, "payload"),
    ).toThrow(TypeError);
    expect(() => assertPluginWireValue([new Uint8Array([1])], "payload")).toThrow(TypeError);
  });

  it("clamps oversized cross-host collaboration summary fields safely without breaking UTF-16 surrogate pairs", () => {
    const oversizedSummary = `${"x".repeat(1999)}🚀tail`;
    const oversizedFiles = [
      ...Array.from({ length: 240 }, (_, idx) => `src/${"dir/".repeat(140)}file_${idx}.ts`),
      "src/duplicate.ts",
      "src/duplicate.ts",
    ];
    const sanitized = sanitizeCrossHostCollaborationSummaryFields({
      resultSummary: oversizedSummary,
      changedFiles: oversizedFiles,
      prUrl: `https://gitea.local/org/repo/pulls/${"9".repeat(1200)}`,
      blockingSummary: `Blocked by ${"reason ".repeat(300)}`,
    });

    expect(sanitized.resultSummary?.length).toBeLessThanOrEqual(2000);
    // Must not end with an unpaired high surrogate
    const lastCode = sanitized.resultSummary!.charCodeAt(sanitized.resultSummary!.length - 1);
    expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true);
    expect(sanitized.changedFiles?.length).toBeLessThanOrEqual(100);
    expect(sanitized.changedFiles?.every((f) => f.length <= 500)).toBe(true);
    expect(sanitized.prUrl?.length).toBeLessThanOrEqual(1000);
    expect(sanitized.blockingSummary?.length).toBeLessThanOrEqual(1000);

    const parsed = CrossHostCollaborationPayloadSchema.parse({
      lineageId: "lin_clamp_1",
      sourceHostId: "srv_a",
      sourceWorkspaceId: "ws_1",
      targetKind: "team",
      targetTeamId: "qa",
      ...sanitized,
    });
    expect(parsed.resultSummary?.length).toBeLessThanOrEqual(2000);
    expect(parsed.changedFiles?.length).toBeLessThanOrEqual(100);
  });

  it("round-trips optional dispatchedBot metadata inside CrossHostCollaborationPayloadSchema", () => {
    const withBot = CrossHostCollaborationPayloadSchema.parse({
      lineageId: "lin_bot_meta_1",
      sourceHostId: "srv_a",
      sourceWorkspaceId: "ws_bot_1",
      targetKind: "member",
      targetMemberId: "alice",
      dispatchedBot: {
        botId: "release-bot",
        botName: "Release Bot",
        botShortName: "Rel",
        botScope: "team",
        ownerMemberId: "alice",
        teamSlug: "release",
        originHostId: "srv_a",
        dispatchedAt: "2026-12-19T10:00:00.000Z",
        source: "create_workspace",
      },
    });
    expect(withBot.dispatchedBot).toMatchObject({
      botId: "release-bot",
      botShortName: "Rel",
      botScope: "team",
      source: "create_workspace",
    });

    const withoutBot = CrossHostCollaborationPayloadSchema.parse({
      lineageId: "lin_bot_meta_2",
      sourceHostId: "srv_a",
      sourceWorkspaceId: "ws_bot_2",
      targetKind: "member",
      targetMemberId: "alice",
    });
    expect(withoutBot.dispatchedBot).toBeUndefined();
  });
});
