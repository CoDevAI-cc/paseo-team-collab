import { describe, expect, it } from "vitest";
import {
  formatTeamWorkspaceLabel,
  isTeamWorkspaceLabel,
  normalizeTeamSlug,
  parseTeamWorkspaceLabel,
  parseWorkspacePendingTeamMetadata,
  PendingTeamMetadataSchema,
  TEAM_COLLAB_PENDING_TEAM_META_KEY,
  teamCollabHandoffAnnotateRpc,
  teamCollabHandoffClaimRpc,
  teamCollabHandoffCreateRpc,
  teamCollabHandoffDetailRpc,
  teamCollabHandoffResolveAnnotationRpc,
  TeamMemberProfileSchema,
  TeamSlugSchema,
  TriageCountsSchema,
  TriageStageSchema,
  WorkspaceHandoffBriefSchema,
  type PendingTeamMetadata,
  type TeamMemberProfile,
  type WorkspaceOwnerMetadata,
} from "../shared/contracts.js";
import {
  buildFlowBoardColumns,
  buildWorkspaceAgentRoleTrack,
  deriveWorkspaceFlowStage,
  extractAgentHarnessSnapshot,
  FLOW_BOARD_STAGE_ORDER,
  MAX_AGENT_ROLE_TRACK_NODES,
  type FlowBoardAgentInput,
  type FlowBoardCard,
} from "../shared/flow-board-model.js";

function makeOwner(id: string, name: string): WorkspaceOwnerMetadata {
  return {
    id,
    name,
    email: `${id}@team.local`,
    kind: "member",
    assignedAt: "2026-11-28T09:00:00.000Z",
  };
}

function makePendingTeam(
  teamId: string,
  status: PendingTeamMetadata["status"] = "handed_off",
  overrides: Partial<PendingTeamMetadata> = {},
): PendingTeamMetadata {
  return {
    teamId,
    handoffId: overrides.handoffId ?? `hf_${teamId}_1`,
    status,
    fromOwnerId: overrides.fromOwnerId ?? "alice",
    fromOwnerName: overrides.fromOwnerName ?? "Alice",
    fromTeamId: overrides.fromTeamId ?? "be",
    assignedAt: overrides.assignedAt ?? "2026-11-28T10:00:00.000Z",
  };
}

function makeCard(overrides: Partial<FlowBoardCard> & { workspaceId: string }): FlowBoardCard {
  const hostId = overrides.hostId ?? "srv_local";
  return {
    key: overrides.key ?? JSON.stringify([hostId, overrides.workspaceId]),
    hostId,
    workspaceId: overrides.workspaceId,
    title: overrides.title ?? overrides.workspaceId,
    owner: overrides.owner !== undefined ? overrides.owner : null,
    pendingTeam: overrides.pendingTeam ?? null,
    handoffStatus: overrides.handoffStatus ?? null,
    handoffAssignedAt: overrides.handoffAssignedAt ?? null,
    lastTurnAt: overrides.lastTurnAt ?? null,
    lastTurnOwnerId: overrides.lastTurnOwnerId ?? null,
    openAnnotationCount: overrides.openAnnotationCount ?? 0,
    openActionRequiredCount: overrides.openActionRequiredCount ?? 0,
    isRunning: overrides.isRunning ?? false,
    lastActivityAtMs: overrides.lastActivityAtMs ?? 1_700_000_000_000,
    prState: overrides.prState ?? null,
    prCiFailing: overrides.prCiFailing ?? false,
    prHasConflicts: overrides.prHasConflicts ?? false,
    toTeamId: overrides.toTeamId ?? null,
  };
}

describe("handoff shared contracts & team helpers", () => {
  it("normalizes team slugs and formats/parses @team:<slug> labels", () => {
    expect(normalizeTeamSlug("  FE  ")).toBe("fe");
    expect(normalizeTeamSlug("qa-core_1.0")).toBe("qa-core_1.0");
    expect(normalizeTeamSlug("")).toBeNull();
    expect(normalizeTeamSlug("   ")).toBeNull();
    expect(normalizeTeamSlug("-bad")).toBeNull();
    expect(normalizeTeamSlug("@team:qa")).toBeNull();
    expect(normalizeTeamSlug("a".repeat(33))).toBeNull();
    expect(normalizeTeamSlug(null)).toBeNull();

    expect(formatTeamWorkspaceLabel("QA")).toBe("@team:qa");
    expect(parseTeamWorkspaceLabel("@team:QA")).toBe("qa");
    expect(parseTeamWorkspaceLabel("  @team:be-api  ")).toBe("be-api");
    expect(parseTeamWorkspaceLabel("@alice")).toBeNull();
    expect(parseTeamWorkspaceLabel("@team:")).toBeNull();
    expect(parseTeamWorkspaceLabel("@team:-bad")).toBeNull();

    expect(isTeamWorkspaceLabel("@team:fe")).toBe(true);
    expect(isTeamWorkspaceLabel("@alice")).toBe(false);
    expect(isTeamWorkspaceLabel(null)).toBe(false);

    expect(TeamSlugSchema.safeParse("be").success).toBe(true);
    expect(TeamSlugSchema.safeParse("BAD_UPPER").success).toBe(false);
  });

  it("parses pending-team metadata from raw object or workspace metadata map and preserves backward compatibility", () => {
    const meta = makePendingTeam("qa", "changes_requested");
    expect(
      parseWorkspacePendingTeamMetadata({ [TEAM_COLLAB_PENDING_TEAM_META_KEY]: meta }),
    ).toEqual(meta);
    expect(parseWorkspacePendingTeamMetadata(meta)).toEqual(meta);
    expect(
      parseWorkspacePendingTeamMetadata({ [TEAM_COLLAB_PENDING_TEAM_META_KEY]: null }),
    ).toBeNull();
    expect(parseWorkspacePendingTeamMetadata({ teamId: "INVALID!" })).toBeNull();
    expect(parseWorkspacePendingTeamMetadata(null)).toBeNull();
    expect(PendingTeamMetadataSchema.parse(meta).status).toBe("changes_requested");

    // Legacy TeamMemberProfile without teams defaults to []
    const parsedMember = TeamMemberProfileSchema.parse({
      id: "alice",
      name: "Alice",
      email: "alice@team.local",
    });
    expect(parsedMember.teams).toEqual([]);
    expect(parsedMember.enabled).toBe(true);

    // Extended TriageStage & TriageCounts & WorkspaceHandoffBrief
    expect(TriageStageSchema.options).toContain("handoff");
    expect(TriageCountsSchema.parse({}).handoff).toBe(0);
    const brief = WorkspaceHandoffBriefSchema.parse({ workspaceId: "ws_1" });
    expect(brief.workspaceId).toBe("ws_1");
    expect(brief.openAnnotationCount).toBeUndefined();

    // Five dotted handoff RPC names & validation
    expect(teamCollabHandoffCreateRpc.name).toBe("team_collab.handoff.create.request");
    expect(teamCollabHandoffClaimRpc.name).toBe("team_collab.handoff.claim.request");
    expect(teamCollabHandoffDetailRpc.name).toBe("team_collab.handoff.detail.request");
    expect(teamCollabHandoffAnnotateRpc.name).toBe("team_collab.handoff.annotate.request");
    expect(teamCollabHandoffResolveAnnotationRpc.name).toBe(
      "team_collab.handoff.resolve_annotation.request",
    );

    expect(
      teamCollabHandoffCreateRpc.input.safeParse({
        workspaceId: "ws_1",
        targetKind: "team",
        targetTeamId: "qa",
      }).success,
    ).toBe(true);
    expect(
      teamCollabHandoffCreateRpc.input.safeParse({
        workspaceId: "ws_1",
        targetKind: "team",
      }).success,
    ).toBe(false);
    expect(
      teamCollabHandoffCreateRpc.output.parse({
        workspaceId: "ws_1",
        ok: false,
        blockedByRunningAgents: [{ agentId: "ag_1", title: "API" }],
        mirrorSynced: false,
      }),
    ).toMatchObject({
      ok: false,
      mirrorSynced: false,
      blockedByRunningAgents: [{ agentId: "ag_1", title: "API" }],
      conflict: null,
    });
  });
});

describe("extractAgentHarnessSnapshot", () => {
  it("duck-types metadata.agentHarness as primary key and falls back to metadata['agent-harness']", () => {
    expect(
      extractAgentHarnessSnapshot({
        agentHarness: {
          role: "backend",
          phase: "execute",
          currentTier: "high",
          extraIgnored: true,
        },
      }),
    ).toEqual({
      role: "backend",
      phase: "execute",
      currentTier: "high",
    });

    expect(
      extractAgentHarnessSnapshot({
        agentHarness: { role: "  architect  ", phase: "", currentTier: 42 },
      }),
    ).toEqual({
      role: "architect",
      phase: null,
      currentTier: null,
    });

    // Primary camelCase key takes precedence when both keys are present
    expect(
      extractAgentHarnessSnapshot({
        agentHarness: { role: "backend", phase: "execute", currentTier: "high" },
        "agent-harness": { role: "legacy-role", phase: "plan", currentTier: "light" },
      }),
    ).toEqual({
      role: "backend",
      phase: "execute",
      currentTier: "high",
    });

    // Backward-compatible fallback to kebab-case metadata["agent-harness"]
    expect(
      extractAgentHarnessSnapshot({
        "agent-harness": { role: "qa", phase: "verify", currentTier: "standard" },
      }),
    ).toEqual({
      role: "qa",
      phase: "verify",
      currentTier: "standard",
    });

    expect(extractAgentHarnessSnapshot(null)).toBeNull();
    expect(extractAgentHarnessSnapshot({})).toBeNull();
    expect(extractAgentHarnessSnapshot({ agentHarness: null })).toBeNull();
    expect(extractAgentHarnessSnapshot({ agentHarness: { phase: "review" } })).toBeNull();
    expect(extractAgentHarnessSnapshot({ agentHarness: { role: "   " } })).toBeNull();
    expect(extractAgentHarnessSnapshot({ "agent-harness": null })).toBeNull();
  });
});

describe("buildWorkspaceAgentRoleTrack", () => {
  it("merges consecutive same-role agents chronologically, caps to last 4 with overflowCount, and aggregates subagents", () => {
    const agents: FlowBoardAgentInput[] = [
      {
        agentId: "ag_1",
        status: "idle",
        createdAt: "2026-11-28T08:00:00.000Z",
        metadata: { agentHarness: { role: "pm", phase: "spec", currentTier: "standard" } },
      },
      {
        agentId: "ag_2",
        status: "idle",
        createdAt: "2026-11-28T08:10:00.000Z",
        metadata: { agentHarness: { role: "architect", phase: "plan", currentTier: "high" } },
      },
      {
        agentId: "ag_3",
        status: "idle",
        createdAt: "2026-11-28T08:20:00.000Z",
        metadata: { agentHarness: { role: "architect", phase: "review", currentTier: "high" } },
      },
      {
        agentId: "ag_4",
        status: "running",
        createdAt: "2026-11-28T08:30:00.000Z",
        metadata: {
          agentHarness: { role: "backend", phase: "execute", currentTier: "standard" },
        },
      },
      {
        agentId: "ag_4_child_1",
        parentAgentId: "ag_4",
        status: "running",
        createdAt: "2026-11-28T08:31:00.000Z",
      },
      {
        agentId: "ag_4_child_2",
        labels: { "paseo.parent-agent-id": "ag_4" },
        status: "idle",
        createdAt: "2026-11-28T08:32:00.000Z",
      },
      {
        agentId: "ag_5",
        status: "idle",
        createdAt: "2026-11-28T08:40:00.000Z",
        metadata: { agentHarness: { role: "qa", phase: "verify", currentTier: "light" } },
      },
      {
        agentId: "ag_6",
        status: "error",
        createdAt: "2026-11-28T08:50:00.000Z",
        metadata: { agentHarness: { role: "gate", phase: "review", currentTier: "high" } },
      },
    ];

    const track = buildWorkspaceAgentRoleTrack(agents);
    expect(track.hasHarnessMetadata).toBe(true);
    // pm, architect(merged ag_2+ag_3), backend, qa, gate => 5 total nodes, capped to last 4
    expect(track.totalNodeCount).toBe(5);
    expect(track.overflowCount).toBe(1);
    expect(track.nodes).toHaveLength(MAX_AGENT_ROLE_TRACK_NODES);
    expect(track.nodes.map((n) => n.role)).toEqual(["architect", "backend", "qa", "gate"]);

    const architectNode = track.nodes[0];
    expect(architectNode.agentIds).toEqual(["ag_2", "ag_3"]);
    expect(architectNode.phase).toBe("review");
    expect(architectNode.status).toBe("done");

    const backendNode = track.nodes[1];
    expect(backendNode.status).toBe("running");
    expect(backendNode.activeSubagentCount).toBe(1);
    expect(backendNode.totalSubagentCount).toBe(2);

    const gateNode = track.nodes[3];
    expect(gateNode.status).toBe("error");

    expect(track.activeSubagentCount).toBe(1);
    expect(track.totalSubagentCount).toBe(2);
    expect(track.runningAgentCount).toBe(2); // ag_4 + ag_4_child_1
    expect(track.errorAgentCount).toBe(1); // ag_6
    expect(track.totalAgentCount).toBe(8);
  });

  it("gracefully degrades when agent-harness metadata is absent", () => {
    const track = buildWorkspaceAgentRoleTrack([
      { agentId: "ag_main", status: "running", createdAt: "2026-11-28T09:00:00.000Z" },
      {
        agentId: "ag_sub",
        parentAgentId: "ag_main",
        status: "running",
        createdAt: "2026-11-28T09:01:00.000Z",
      },
    ]);

    expect(track.hasHarnessMetadata).toBe(false);
    expect(track.nodes).toEqual([]);
    expect(track.totalNodeCount).toBe(0);
    expect(track.overflowCount).toBe(0);
    expect(track.runningAgentCount).toBe(2);
    expect(track.activeSubagentCount).toBe(1);
    expect(track.totalSubagentCount).toBe(1);
    expect(track.fallbackStatus).toBe("running");

    const idleTrack = buildWorkspaceAgentRoleTrack([{ agentId: "ag_idle", status: "idle" }]);
    expect(idleTrack.hasHarnessMetadata).toBe(false);
    expect(idleTrack.fallbackStatus).toBe("idle");
  });
});

describe("deriveWorkspaceFlowStage", () => {
  it("strictly follows changes_requested > pool > in_review > pr_ready > active precedence", () => {
    // 1. Unclaimed pending-team changes_requested -> changes_requested (even if PR open)
    expect(
      deriveWorkspaceFlowStage({
        owner: null,
        pendingTeam: makePendingTeam("be", "changes_requested"),
        prState: "open",
      }),
    ).toBe("changes_requested");

    // 1b. Claimed changes_requested while idle -> stays changes_requested
    expect(
      deriveWorkspaceFlowStage({
        owner: makeOwner("dave", "Dave"),
        handoffStatus: "changes_requested",
        isRunning: false,
        prState: "open",
      }),
    ).toBe("changes_requested");

    // 1c. Claimed changes_requested once running -> moves to active
    expect(
      deriveWorkspaceFlowStage({
        owner: makeOwner("dave", "Dave"),
        handoffStatus: "changes_requested",
        openActionRequiredCount: 2,
        isRunning: true,
      }),
    ).toBe("active");

    // 2. Active pending-team handed_off -> pool (beats pr_ready)
    expect(
      deriveWorkspaceFlowStage({
        owner: null,
        pendingTeam: makePendingTeam("qa", "handed_off"),
        prState: "open",
      }),
    ).toBe("pool");

    // 3. Direct member handoff before recipient starts a turn -> in_review
    expect(
      deriveWorkspaceFlowStage({
        owner: makeOwner("bob", "Bob"),
        handoffStatus: "handed_off",
        handoffAssignedAt: "2026-11-28T10:00:00.000Z",
        lastTurnAt: "2026-11-28T09:30:00.000Z",
        lastTurnOwnerId: "alice",
        isRunning: false,
        prState: "open",
      }),
    ).toBe("in_review");

    // 3b. Once recipient completes a new turn after handoffAssignedAt -> exits in_review
    expect(
      deriveWorkspaceFlowStage({
        owner: makeOwner("bob", "Bob"),
        handoffStatus: "handed_off",
        handoffAssignedAt: "2026-11-28T10:00:00.000Z",
        lastTurnAt: "2026-11-28T10:15:00.000Z",
        lastTurnOwnerId: "bob",
        isRunning: false,
        prState: "open",
      }),
    ).toBe("pr_ready");

    // 4. PR ready: open without failing CI / conflicts / open action_required / running
    expect(
      deriveWorkspaceFlowStage({
        owner: makeOwner("alice", "Alice"),
        handoffStatus: "claimed",
        openActionRequiredCount: 0,
        isRunning: false,
        prState: "open",
        prCiFailing: false,
        prHasConflicts: false,
      }),
    ).toBe("pr_ready");

    // 4b. Open PR blocked by openActionRequiredCount or failing CI or conflicts -> active
    expect(
      deriveWorkspaceFlowStage({
        owner: makeOwner("alice", "Alice"),
        openActionRequiredCount: 1,
        isRunning: false,
        prState: "open",
      }),
    ).toBe("active");
    expect(
      deriveWorkspaceFlowStage({
        owner: makeOwner("alice", "Alice"),
        isRunning: false,
        prState: "open",
        prCiFailing: true,
      }),
    ).toBe("active");
    expect(
      deriveWorkspaceFlowStage({
        owner: makeOwner("alice", "Alice"),
        isRunning: false,
        prState: "open",
        prHasConflicts: true,
      }),
    ).toBe("active");

    // 4c. Merged PR -> pr_ready
    expect(
      deriveWorkspaceFlowStage({
        owner: makeOwner("alice", "Alice"),
        isRunning: false,
        prState: "merged",
      }),
    ).toBe("pr_ready");

    // 5. Active development fallback & unclaimed idle fallback
    expect(
      deriveWorkspaceFlowStage({
        owner: makeOwner("alice", "Alice"),
        isRunning: true,
        prState: "open",
      }),
    ).toBe("active");
    expect(
      deriveWorkspaceFlowStage({
        owner: null,
        pendingTeam: null,
        isRunning: false,
      }),
    ).toBe("pool");
  });
});

describe("buildFlowBoardColumns", () => {
  const roster: TeamMemberProfile[] = [
    { id: "alice", name: "Alice", email: "alice@team.local", teams: ["be"], enabled: true },
    { id: "bob", name: "Bob", email: "bob@team.local", teams: ["fe", "qa"], enabled: true },
    { id: "carol", name: "Carol", email: "carol@team.local", teams: ["qa"], enabled: true },
    { id: "solo", name: "Solo", email: "solo@team.local", teams: [], enabled: true },
  ];

  const cards: FlowBoardCard[] = [
    makeCard({
      workspaceId: "ws_pool_qa",
      pendingTeam: makePendingTeam("qa", "handed_off"),
      openAnnotationCount: 1,
      lastActivityAtMs: 500,
    }),
    makeCard({
      workspaceId: "ws_changes_be",
      pendingTeam: makePendingTeam("be", "changes_requested"),
      openAnnotationCount: 3,
      openActionRequiredCount: 2,
      lastActivityAtMs: 600,
    }),
    makeCard({
      workspaceId: "ws_active_be",
      owner: makeOwner("alice", "Alice"),
      isRunning: true,
      lastActivityAtMs: 700,
    }),
    makeCard({
      workspaceId: "ws_review_bob",
      owner: makeOwner("bob", "Bob"),
      handoffStatus: "handed_off",
      handoffAssignedAt: "2026-11-28T10:00:00.000Z",
      toTeamId: "qa",
      lastActivityAtMs: 400,
    }),
    makeCard({
      workspaceId: "ws_pr_solo",
      owner: makeOwner("solo", "Solo"),
      prState: "open",
      lastActivityAtMs: 300,
    }),
    makeCard({
      workspaceId: "ws_unclaimed",
      owner: null,
      lastActivityAtMs: 200,
    }),
  ];

  it("projects all five stage columns in canonical order with accurate aggregates", () => {
    const columns = buildFlowBoardColumns(cards, "stage", roster);
    expect(columns.map((c) => c.stageId)).toEqual([...FLOW_BOARD_STAGE_ORDER]);

    const byStage = new Map(columns.map((c) => [c.stageId, c]));
    expect(byStage.get("pool")?.cards.map((c) => c.workspaceId)).toEqual([
      "ws_pool_qa",
      "ws_unclaimed",
    ]);
    expect(byStage.get("active")?.cards.map((c) => c.workspaceId)).toEqual(["ws_active_be"]);
    expect(byStage.get("active")?.runningCount).toBe(1);
    expect(byStage.get("in_review")?.cards.map((c) => c.workspaceId)).toEqual(["ws_review_bob"]);
    expect(byStage.get("changes_requested")?.cards.map((c) => c.workspaceId)).toEqual([
      "ws_changes_be",
    ]);
    expect(byStage.get("changes_requested")?.openAnnotationCount).toBe(3);
    expect(byStage.get("changes_requested")?.openActionRequiredCount).toBe(2);
    expect(byStage.get("pr_ready")?.cards.map((c) => c.workspaceId)).toEqual(["ws_pr_solo"]);
  });

  it("projects team columns including unclaimed, roster teams, and unassigned-team members", () => {
    const columns = buildFlowBoardColumns(cards, "team", roster);
    expect(columns.map((c) => c.id)).toEqual([
      "team:unclaimed",
      "team:be",
      "team:fe",
      "team:qa",
      "team:other",
    ]);

    const byId = new Map(columns.map((c) => [c.id, c]));
    expect(byId.get("team:unclaimed")?.cards.map((c) => c.workspaceId)).toEqual(["ws_unclaimed"]);
    expect(byId.get("team:be")?.title).toBe("@team:be");
    expect(byId.get("team:be")?.cards.map((c) => c.workspaceId)).toEqual([
      "ws_changes_be",
      "ws_active_be",
    ]);
    expect(byId.get("team:fe")?.cards).toEqual([]);
    // ws_review_bob uses toTeamId="qa" matching bob's teams ["fe", "qa"]
    expect(byId.get("team:qa")?.cards.map((c) => c.workspaceId)).toEqual([
      "ws_pool_qa",
      "ws_review_bob",
    ]);
    expect(byId.get("team:other")?.cards.map((c) => c.workspaceId)).toEqual(["ws_pr_solo"]);
  });
});
