// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { computeLiveGraphLayout } from "../client/bot-graph-live-model.js";
import {
  inferOrgArchetype,
  isStructuredCoordinatorCandidate,
  traceConnectedChain,
  type BotGraphArchetypeBotInput,
  type BotGraphArchetypeEdgeInput,
} from "../shared/bot-graph-archetype.js";
import {
  inferOrgArchetype as reexportedInferOrgArchetype,
  isStructuredCoordinatorCandidate as reexportedIsCoordinator,
  traceConnectedChain as reexportedTraceConnectedChain,
} from "../shared/bot-graph-model.js";
import type {
  BotGraphTopologyBotNode,
  BotGraphTopologyEdge,
  BotGraphTopologyPayload,
} from "../shared/contracts.js";
import { DEFAULT_BOT_AVATAR } from "../shared/bots.js";

function makeBot(
  id: string,
  overrides: Partial<BotGraphArchetypeBotInput> = {},
): BotGraphArchetypeBotInput {
  return {
    nodeKey: `bot:${id}`,
    scope: "team",
    hidden: false,
    ownerMemberId: "member-a",
    teamSlug: "core",
    isPrimaryPersonalBot: false,
    ...overrides,
  };
}

function makeEdge(
  fromId: string,
  toId: string,
  kind: BotGraphArchetypeEdgeInput["kind"] = "delegation",
  overrides: Partial<BotGraphArchetypeEdgeInput> = {},
): BotGraphArchetypeEdgeInput {
  const fromNodeKey = fromId.includes(":") ? fromId : `bot:${fromId}`;
  const toNodeKey = toId.includes(":") ? toId : `bot:${toId}`;
  return {
    edgeKey: overrides.edgeKey ?? `${kind}:${fromNodeKey}->${toNodeKey}`,
    kind,
    fromNodeKey,
    toNodeKey,
    ...overrides,
  };
}

function makeLiveBotNode(
  botId: string,
  overrides: Partial<BotGraphTopologyBotNode> = {},
): BotGraphTopologyBotNode {
  return {
    nodeKey: `bot:${botId}`,
    botId,
    name: botId,
    shortName: botId,
    scope: "team",
    hidden: false,
    teamSlug: "core",
    avatar: { ...DEFAULT_BOT_AVATAR },
    avatarDataUri: null,
    status: "idle",
    activeTaskCount: 0,
    driftAlertTaskCount: 0,
    waitingPermissionCount: 0,
    activeThreadCount: 0,
    needsReplyThreadCount: 0,
    threadSummaries: [],
    extraThreads: [],
    primaryThreadId: null,
    primaryAgentId: null,
    pendingPermissions: [],
    pendingPermissionEntries: [],
    relatedTaskIds: [],
    isPrimaryPersonalBot: false,
    ...overrides,
  };
}

function makeLivePayload(
  bots: BotGraphTopologyBotNode[],
  edges: BotGraphTopologyEdge[],
): BotGraphTopologyPayload {
  return {
    hostId: "host-test",
    generatedAt: "2026-12-30T10:00:00.000Z",
    mode: "live",
    members: [],
    triggers: [],
    bots,
    workspaceGroups: [],
    edges,
    rootTaskChoices: [],
  };
}

describe("shared/bot-graph-archetype", () => {
  it("is re-exported cleanly from shared/bot-graph-model.ts", () => {
    expect(reexportedInferOrgArchetype).toBe(inferOrgArchetype);
    expect(reexportedIsCoordinator).toBe(isStructuredCoordinatorCandidate);
    expect(reexportedTraceConnectedChain).toBe(traceConnectedChain);
  });

  describe("inferOrgArchetype", () => {
    it("returns single for 0 bots, 1 bot, or 1 non-hidden plus hidden bots", () => {
      expect(inferOrgArchetype({ bots: [], edges: [] }).archetype).toBe("single");
      expect(inferOrgArchetype({ bots: [makeBot("alpha")], edges: [] }).archetype).toBe("single");
      const withHidden = inferOrgArchetype({
        bots: [
          makeBot("alpha"),
          makeBot("secret-1", { hidden: true }),
          makeBot("secret-2", { hidden: true }),
        ],
        edges: [makeEdge("alpha", "secret-1", "delegation")],
      });
      expect(withHidden.archetype).toBe("single");
      expect(withHidden.nonHiddenBotCount).toBe(1);
      expect(withHidden.collabEdgeCount).toBe(0);
    });

    it("returns flat for same-scope bots with no active bot-to-bot edges (ignoring self-loops, non-collab, hidden, and history_30d)", () => {
      const result = inferOrgArchetype({
        bots: [
          makeBot("alpha"),
          makeBot("beta"),
          makeBot("gamma"),
          makeBot("hidden-b", { hidden: true }),
        ],
        edges: [
          makeEdge("alpha", "alpha", "delegation"),
          makeEdge("alpha", "hidden-b", "delegation"),
          makeEdge("alpha", "beta", "bot_bot_history_30d"),
          makeEdge("alpha", "beta", "delegation", { layer: "history_30d" }),
          makeEdge("member:m1", "bot:alpha", "member_bot"),
          makeEdge("bot:alpha", "ws:w1", "bot_workspace"),
        ],
      });
      expect(result.archetype).toBe("flat");
      expect(result.nonHiddenBotCount).toBe(3);
      expect(result.hubBotNodeKeys).toEqual([]);
      expect(result.collabEdgeCount).toBe(0);
      expect(result.hasLateralEdge).toBe(false);
      expect(result.hasCycle).toBe(false);
    });

    it("preserves hub_spoke when there are 0 active collab edges but 1 explicit primary hub and >= 2 visible bots", () => {
      const result = inferOrgArchetype({
        bots: [
          makeBot("node-one", { isPrimaryPersonalBot: true }),
          makeBot("node-two"),
          makeBot("node-three"),
          makeBot("node-hidden", { hidden: true }),
        ],
        edges: [
          makeEdge("node-one", "node-two", "bot_bot_history_30d"),
          makeEdge("node-one", "node-three", "delegation", { layer: "history_30d" }),
          makeEdge("node-one", "node-hidden", "delegation"),
          makeEdge("member:m1", "bot:node-one", "member_bot"),
        ],
      });
      expect(result.archetype).toBe("hub_spoke");
      expect(result.nonHiddenBotCount).toBe(3);
      expect(result.hubBotNodeKeys).toEqual(["bot:node-one"]);
      expect(result.collabEdgeCount).toBe(0);
      expect(result.hasLateralEdge).toBe(false);
      expect(result.hasCycle).toBe(false);
      expect(result.reasons).toEqual(["single_primary_hub", "no_collab_edges"]);
    });

    it("returns single when there are 0 active collab edges and explicit primary hub has < 2 visible bots", () => {
      const onlyPrimary = inferOrgArchetype({
        bots: [
          makeBot("node-one", { isPrimaryPersonalBot: true }),
          makeBot("node-hidden", { hidden: true }),
        ],
        edges: [makeEdge("node-one", "node-hidden", "delegation")],
      });
      expect(onlyPrimary.archetype).toBe("single");
      expect(onlyPrimary.nonHiddenBotCount).toBe(1);
      expect(onlyPrimary.hubBotNodeKeys).toEqual([]);
      expect(onlyPrimary.collabEdgeCount).toBe(0);
    });

    it("returns hybrid when there are 0 active collab edges and multiple explicit primary hubs", () => {
      const twoPrimaryNoEdges = inferOrgArchetype({
        bots: [
          makeBot("node-one", { isPrimaryPersonalBot: true }),
          makeBot("node-two", { isPrimaryPersonalBot: true }),
        ],
        edges: [],
      });
      expect(twoPrimaryNoEdges.archetype).toBe("hybrid");
      expect(twoPrimaryNoEdges.hubBotNodeKeys).toEqual(["bot:node-one", "bot:node-two"]);
      expect(twoPrimaryNoEdges.collabEdgeCount).toBe(0);
      expect(twoPrimaryNoEdges.reasons).toEqual(["multiple_hubs", "no_collab_edges"]);
    });

    it("returns hub_spoke for a single isPrimaryPersonalBot hub with star edges", () => {
      const result = inferOrgArchetype({
        bots: [makeBot("alpha", { isPrimaryPersonalBot: true }), makeBot("beta"), makeBot("gamma")],
        edges: [
          makeEdge("alpha", "beta", "cross_bot_task"),
          makeEdge("alpha", "gamma", "bot_bot_active"),
        ],
      });
      expect(result.archetype).toBe("hub_spoke");
      expect(result.hubBotNodeKeys).toEqual(["bot:alpha"]);
      expect(result.collabEdgeCount).toBe(2);
      expect(result.hasLateralEdge).toBe(false);
      expect(result.hasCycle).toBe(false);
      expect(result.reasons).toContain("single_primary_hub");
    });

    it("returns hub_spoke purely from real delegation out-degree when no bot sets isPrimaryPersonalBot", () => {
      const result = inferOrgArchetype({
        bots: [makeBot("alpha"), makeBot("beta"), makeBot("gamma")],
        edges: [makeEdge("beta", "alpha", "delegation"), makeEdge("beta", "gamma", "delegation")],
      });
      expect(result.archetype).toBe("hub_spoke");
      expect(result.hubBotNodeKeys).toEqual(["bot:beta"]);
      expect(result.collabEdgeCount).toBe(2);
      expect(result.hasLateralEdge).toBe(false);
      expect(result.hasCycle).toBe(false);
      expect(result.reasons).toContain("single_delegation_hub");
    });

    it("returns hybrid for mixed personal and team scopes", () => {
      const result = inferOrgArchetype({
        bots: [
          makeBot("alpha", { scope: "personal", teamSlug: null }),
          makeBot("beta", { scope: "team", teamSlug: "core" }),
        ],
        edges: [],
      });
      expect(result.archetype).toBe("hybrid");
      expect(result.scopes).toEqual(["personal", "team"]);
      expect(result.reasons).toContain("mixed_scope");
    });

    it("returns hybrid for multiple distinct ownerMemberId values and normalizes case", () => {
      const sameOwnerCase = inferOrgArchetype({
        bots: [
          makeBot("alpha", { ownerMemberId: "Member-A" }),
          makeBot("beta", { ownerMemberId: "member-a" }),
        ],
        edges: [],
      });
      expect(sameOwnerCase.archetype).toBe("flat");

      const multiOwner = inferOrgArchetype({
        bots: [
          makeBot("alpha", { ownerMemberId: "member-a" }),
          makeBot("beta", { ownerMemberId: "member-b" }),
        ],
        edges: [],
      });
      expect(multiOwner.archetype).toBe("hybrid");
      expect(multiOwner.ownerMemberIds).toEqual(["member-a", "member-b"]);
      expect(multiOwner.reasons).toContain("multiple_owners");
    });

    it("returns hybrid for multiple distinct teamSlug values", () => {
      const result = inferOrgArchetype({
        bots: [makeBot("alpha", { teamSlug: "core" }), makeBot("beta", { teamSlug: "platform" })],
        edges: [],
      });
      expect(result.archetype).toBe("hybrid");
      expect(result.teamSlugs).toEqual(["core", "platform"]);
      expect(result.reasons).toContain("multiple_teams");
    });

    it("returns hybrid for multiple hubs, peer-only collab without hub, lateral edges, and cycles", () => {
      const twoPrimary = inferOrgArchetype({
        bots: [
          makeBot("alpha", { isPrimaryPersonalBot: true }),
          makeBot("beta", { isPrimaryPersonalBot: true }),
          makeBot("gamma"),
        ],
        edges: [makeEdge("alpha", "gamma", "delegation")],
      });
      expect(twoPrimary.archetype).toBe("hybrid");
      expect(twoPrimary.hubBotNodeKeys).toEqual(["bot:alpha", "bot:beta"]);
      expect(twoPrimary.hasLateralEdge).toBe(false);
      expect(twoPrimary.reasons).toContain("multiple_hubs");
      expect(twoPrimary.reasons).not.toContain("lateral_edge");

      const twoDelegationHubs = inferOrgArchetype({
        bots: [makeBot("alpha"), makeBot("beta"), makeBot("gamma")],
        edges: [makeEdge("alpha", "beta", "delegation"), makeEdge("beta", "gamma", "delegation")],
      });
      expect(twoDelegationHubs.archetype).toBe("hybrid");
      expect(twoDelegationHubs.hubBotNodeKeys).toEqual(["bot:alpha", "bot:beta"]);

      const primaryPlusOtherDelegator = inferOrgArchetype({
        bots: [makeBot("alpha", { isPrimaryPersonalBot: true }), makeBot("beta"), makeBot("gamma")],
        edges: [
          makeEdge("beta", "alpha", "delegation"),
          makeEdge("alpha", "gamma", "cross_bot_task"),
        ],
      });
      expect(primaryPlusOtherDelegator.archetype).toBe("hybrid");
      expect(primaryPlusOtherDelegator.hubBotNodeKeys).toEqual(["bot:alpha", "bot:beta"]);

      const peerOnlyNoHub = inferOrgArchetype({
        bots: [makeBot("alpha"), makeBot("beta")],
        edges: [makeEdge("alpha", "beta", "cross_bot_task")],
      });
      expect(peerOnlyNoHub.archetype).toBe("hybrid");
      expect(peerOnlyNoHub.reasons).toContain("no_hub_collab");

      const lateral = inferOrgArchetype({
        bots: [makeBot("alpha", { isPrimaryPersonalBot: true }), makeBot("beta"), makeBot("gamma")],
        edges: [
          makeEdge("alpha", "beta", "delegation"),
          makeEdge("alpha", "gamma", "delegation"),
          makeEdge("beta", "gamma", "cross_bot_task"),
        ],
      });
      expect(lateral.archetype).toBe("hybrid");
      expect(lateral.hasLateralEdge).toBe(true);
      expect(lateral.reasons).toContain("lateral_edge");

      const cyclic = inferOrgArchetype({
        bots: [makeBot("a"), makeBot("b"), makeBot("c")],
        edges: [
          makeEdge("a", "b", "delegation"),
          makeEdge("b", "c", "cross_bot_task"),
          makeEdge("c", "a", "bot_bot_active"),
        ],
      });
      expect(cyclic.archetype).toBe("hybrid");
      expect(cyclic.hasCycle).toBe(true);
      expect(cyclic.reasons).toContain("cycle");
    });

    it("produces deterministic output regardless of bot and edge ordering", () => {
      const botsA = [makeBot("c"), makeBot("a"), makeBot("b")];
      const botsB = [makeBot("b"), makeBot("c"), makeBot("a")];
      const edgesA = [makeEdge("c", "a", "delegation"), makeEdge("c", "b", "delegation")];
      const edgesB = [makeEdge("c", "b", "delegation"), makeEdge("c", "a", "delegation")];
      expect(inferOrgArchetype({ bots: botsA, edges: edgesA })).toEqual(
        inferOrgArchetype({ bots: botsB, edges: edgesB }),
      );
    });
  });

  describe("traceConnectedChain", () => {
    const chainEdges = [
      { edgeKey: "e:U3->U2", fromNodeKey: "U3", toNodeKey: "U2", kind: "delegation" },
      { edgeKey: "e:U2->U1", fromNodeKey: "U2", toNodeKey: "U1", kind: "delegation" },
      { edgeKey: "e:U1->M", fromNodeKey: "U1", toNodeKey: "M", kind: "cross_bot_task" },
      {
        edgeKey: "e:M->D1",
        edgeId: "id-m-d1",
        fromNodeKey: "M",
        toNodeKey: "D1",
        kind: "delegation",
      },
      { edgeKey: "e:D1->D2", fromNodeKey: "D1", toNodeKey: "D2", kind: "bot_bot_active" },
      { edgeKey: "e:D2->D3", fromNodeKey: "D2", toNodeKey: "D3", kind: "bot_bot_active" },
      { edgeKey: "e:X1->X2", fromNodeKey: "X1", toNodeKey: "X2", kind: "delegation" },
    ];
    const chainNodes = ["U3", "U2", "U1", "M", "D1", "D2", "D3", "X1", "X2"].map((nodeKey) => ({
      nodeKey,
    }));

    it("traces multi-hop (>= 3 hops) upstream and downstream from a middle node", () => {
      const result = traceConnectedChain({
        nodes: chainNodes,
        edges: chainEdges,
        startNodeKey: "M",
      });
      expect(result).toEqual({
        found: true,
        startKind: "node",
        startId: "M",
        seedNodeKeys: ["M"],
        upstreamNodeKeys: ["U1", "U2", "U3"],
        downstreamNodeKeys: ["D1", "D2", "D3"],
        allNodeKeys: ["D1", "D2", "D3", "M", "U1", "U2", "U3"],
        upstreamEdgeKeys: ["e:U1->M", "e:U2->U1", "e:U3->U2"],
        downstreamEdgeKeys: ["e:D1->D2", "e:D2->D3", "e:M->D1"],
        allEdgeKeys: ["e:D1->D2", "e:D2->D3", "e:M->D1", "e:U1->M", "e:U2->U1", "e:U3->U2"],
        truncated: false,
      });
    });

    it("traces multi-hop upstream and downstream starting from an edgeKey or edgeId", () => {
      const byKey = traceConnectedChain({
        edges: chainEdges,
        startEdgeKey: "e:M->D1",
      });
      const byId = traceConnectedChain({
        edges: chainEdges,
        startEdgeId: "id-m-d1",
      });
      const expected = {
        found: true,
        startKind: "edge" as const,
        startId: "e:M->D1",
        seedNodeKeys: ["D1", "M"],
        upstreamNodeKeys: ["U1", "U2", "U3"],
        downstreamNodeKeys: ["D2", "D3"],
        allNodeKeys: ["D1", "D2", "D3", "M", "U1", "U2", "U3"],
        upstreamEdgeKeys: ["e:U1->M", "e:U2->U1", "e:U3->U2"],
        downstreamEdgeKeys: ["e:D1->D2", "e:D2->D3"],
        allEdgeKeys: ["e:D1->D2", "e:D2->D3", "e:M->D1", "e:U1->M", "e:U2->U1", "e:U3->U2"],
        truncated: false,
      };
      expect(byKey).toEqual(expected);
      expect(byId).toEqual(expected);
    });

    it("terminates safely on cycles, self-loops, and duplicate edges with sorted output", () => {
      const edges = [
        { edgeKey: "e:A->B:1", fromNodeKey: "A", toNodeKey: "B" },
        { edgeKey: "e:A->B:2", fromNodeKey: "A", toNodeKey: "B" },
        { edgeKey: "e:B->C", fromNodeKey: "B", toNodeKey: "C" },
        { edgeKey: "e:C->A", fromNodeKey: "C", toNodeKey: "A" },
        { edgeKey: "e:A->A", fromNodeKey: "A", toNodeKey: "A" },
      ];
      const forward = traceConnectedChain({ edges, startNodeKey: "A" });
      const reversed = traceConnectedChain({ edges: [...edges].reverse(), startNodeKey: "A" });
      expect(forward).toEqual(reversed);
      expect(forward.found).toBe(true);
      expect(forward.truncated).toBe(false);
      expect(forward.allNodeKeys).toEqual(["A", "B", "C"]);
      expect(forward.upstreamNodeKeys).toEqual(["B", "C"]);
      expect(forward.downstreamNodeKeys).toEqual(["B", "C"]);
      expect(forward.allEdgeKeys).not.toContain("e:A->A");
      expect(forward.allEdgeKeys).toEqual(["e:A->B:1", "e:A->B:2", "e:B->C", "e:C->A"]);

      // Starting from a self-loop edge returns found=false.
      expect(traceConnectedChain({ edges, startEdgeKey: "e:A->A" }).found).toBe(false);

      // Starting from an edge inside a cycle terminates deterministically with all cycle nodes/edges.
      const fromCycleEdge = traceConnectedChain({
        edges: [
          { edgeKey: "e:A->B", fromNodeKey: "A", toNodeKey: "B" },
          { edgeKey: "e:B->C", fromNodeKey: "B", toNodeKey: "C" },
          { edgeKey: "e:C->A", fromNodeKey: "C", toNodeKey: "A" },
        ],
        startEdgeKey: "e:B->C",
      });
      expect(fromCycleEdge.found).toBe(true);
      expect(fromCycleEdge.startKind).toBe("edge");
      expect(fromCycleEdge.startId).toBe("e:B->C");
      expect(fromCycleEdge.seedNodeKeys).toEqual(["B", "C"]);
      expect(fromCycleEdge.upstreamNodeKeys).toEqual(["A", "C"]);
      expect(fromCycleEdge.downstreamNodeKeys).toEqual(["A", "B"]);
      expect(fromCycleEdge.allNodeKeys).toEqual(["A", "B", "C"]);
      expect(fromCycleEdge.allEdgeKeys).toEqual(["e:A->B", "e:B->C", "e:C->A"]);
      expect(fromCycleEdge.truncated).toBe(false);
    });

    it("ignores dangling edges, respects allowedEdgeKinds, and returns found=false for missing starts", () => {
      const danglingEdges = [
        { edgeKey: "e:ok", fromNodeKey: "A", toNodeKey: "B", kind: "delegation" },
        { edgeKey: "e:dangling", fromNodeKey: "B", toNodeKey: "MISSING", kind: "delegation" },
        { edgeKey: "e:other", fromNodeKey: "B", toNodeKey: "C", kind: "handoff" },
      ];
      const nodes = [{ nodeKey: "A" }, { nodeKey: "B" }, { nodeKey: "C" }];

      const res = traceConnectedChain({
        nodes,
        edges: danglingEdges,
        startNodeKey: "A",
        allowedEdgeKinds: ["delegation"],
      });
      expect(res.found).toBe(true);
      expect(res.allNodeKeys).toEqual(["A", "B"]);
      expect(res.allEdgeKeys).toEqual(["e:ok"]);

      expect(
        traceConnectedChain({ nodes, edges: danglingEdges, startNodeKey: "NO_SUCH" }).found,
      ).toBe(false);
      expect(
        traceConnectedChain({ nodes, edges: danglingEdges, startEdgeKey: "e:dangling" }).found,
      ).toBe(false);
      expect(traceConnectedChain({ nodes, edges: danglingEdges }).found).toBe(false);
    });

    it("enforces maxDepth and maxNodes and sets truncated=true without dangling edges", () => {
      const depthTrunc = traceConnectedChain({
        nodes: chainNodes,
        edges: chainEdges,
        startNodeKey: "M",
        maxDepth: 1,
      });
      expect(depthTrunc.found).toBe(true);
      expect(depthTrunc.truncated).toBe(true);
      expect(depthTrunc.upstreamNodeKeys).toEqual(["U1"]);
      expect(depthTrunc.downstreamNodeKeys).toEqual(["D1"]);
      expect(depthTrunc.allNodeKeys).toEqual(["D1", "M", "U1"]);

      const exactDepth = traceConnectedChain({
        nodes: chainNodes,
        edges: chainEdges,
        startNodeKey: "M",
        maxDepth: 3,
      });
      expect(exactDepth.truncated).toBe(false);
      expect(exactDepth.allNodeKeys).toEqual(["D1", "D2", "D3", "M", "U1", "U2", "U3"]);

      const nodeTrunc = traceConnectedChain({
        nodes: chainNodes,
        edges: chainEdges,
        startNodeKey: "M",
        maxNodes: 3,
      });
      expect(nodeTrunc.found).toBe(true);
      expect(nodeTrunc.truncated).toBe(true);
      expect(nodeTrunc.allNodeKeys.length).toBeLessThanOrEqual(3);
      const keptNodes = new Set(nodeTrunc.allNodeKeys);
      for (const edgeKey of nodeTrunc.allEdgeKeys) {
        const edge = chainEdges.find((e) => e.edgeKey === edgeKey)!;
        expect(keptNodes.has(edge.fromNodeKey)).toBe(true);
        expect(keptNodes.has(edge.toNodeKey)).toBe(true);
      }

      // Starting from an edge with maxNodes=1 truncates the second endpoint, blocks traversal,
      // and omits the edge itself so every returned edge has both endpoints in allNodeKeys.
      const edgeOneNodeTrunc = traceConnectedChain({
        nodes: chainNodes,
        edges: chainEdges,
        startEdgeKey: "e:M->D1",
        maxNodes: 1,
      });
      expect(edgeOneNodeTrunc.found).toBe(true);
      expect(edgeOneNodeTrunc.startKind).toBe("edge");
      expect(edgeOneNodeTrunc.truncated).toBe(true);
      expect(edgeOneNodeTrunc.seedNodeKeys).toEqual(["M"]);
      expect(edgeOneNodeTrunc.allNodeKeys).toEqual(["M"]);
      expect(edgeOneNodeTrunc.upstreamNodeKeys).toEqual([]);
      expect(edgeOneNodeTrunc.downstreamNodeKeys).toEqual([]);
      expect(edgeOneNodeTrunc.allEdgeKeys).toEqual([]);
      const oneNodeKept = new Set(edgeOneNodeTrunc.allNodeKeys);
      for (const edgeKey of edgeOneNodeTrunc.allEdgeKeys) {
        const edge = chainEdges.find((e) => e.edgeKey === edgeKey)!;
        expect(oneNodeKept.has(edge.fromNodeKey)).toBe(true);
        expect(oneNodeKept.has(edge.toNodeKey)).toBe(true);
      }

      // 2-node directed cycle (A <-> B) at maxDepth=1 must not pull depth-2 return edges.
      const twoCycleDepth1 = traceConnectedChain({
        edges: [
          { edgeKey: "e1", fromNodeKey: "A", toNodeKey: "B" },
          { edgeKey: "e2", fromNodeKey: "B", toNodeKey: "A" },
        ],
        startNodeKey: "A",
        maxDepth: 1,
      });
      expect(twoCycleDepth1.found).toBe(true);
      expect(twoCycleDepth1.allNodeKeys).toEqual(["A", "B"]);
      expect(twoCycleDepth1.downstreamEdgeKeys).toEqual(["e1"]);
      expect(twoCycleDepth1.upstreamEdgeKeys).toEqual(["e2"]);
      expect(twoCycleDepth1.truncated).toBe(false);

      // Identical duplicate edges (same id, from, to) are deduplicated.
      const deduped = traceConnectedChain({
        edges: [
          { edgeKey: "e:dup", fromNodeKey: "A", toNodeKey: "B" },
          { edgeKey: "e:dup", fromNodeKey: "A", toNodeKey: "B" },
        ],
        startNodeKey: "A",
      });
      expect(deduped.downstreamEdgeKeys).toEqual(["e:dup"]);
      expect(deduped.allEdgeKeys).toEqual(["e:dup"]);
    });
  });

  describe("client/bot-graph-live-model structured coordinator regression", () => {
    const legacyRoleWords = [
      ["c", "o", "o"].join(""),
      ["co", "ord"].join(""),
      ["coordi", "nator"].join(""),
      ["conduc", "tor"].join(""),
      ["orches", "trator"].join(""),
    ];

    it("does not classify a bot as coordinator based on role-like botId or shortName alone", () => {
      for (const roleWord of legacyRoleWords) {
        const layout = computeLiveGraphLayout({
          topology: makeLivePayload(
            [
              makeLiveBotNode(`${roleWord}-bot`, { shortName: roleWord }),
              makeLiveBotNode("worker-bot", { shortName: "worker" }),
            ],
            [],
          ),
          visibleBots: [
            makeLiveBotNode(`${roleWord}-bot`, { shortName: roleWord }),
            makeLiveBotNode("worker-bot", { shortName: "worker" }),
          ],
          visibleWorkspaces: [],
          show30dOverlay: false,
          width: 960,
        });
        expect(layout.columnCount).toBe(3);
        expect(layout.columns.map((c) => c.role)).toEqual(["owner", "exec", "ws"]);
      }
    });

    it("places bots in coordinator column when hub_spoke has isPrimaryPersonalBot or active outgoing bot edge, omitting it for true flat or single", () => {
      const botA = makeLiveBotNode("alpha", { isPrimaryPersonalBot: true });
      const botB = makeLiveBotNode("beta");
      // Without collaboration edges but with explicit primary hub and >= 2 visible bots -> hub_spoke (4 columns)
      const flatPrimaryLayout = computeLiveGraphLayout({
        topology: makeLivePayload([botA, botB], []),
        visibleBots: [botA, botB],
        visibleWorkspaces: [],
        show30dOverlay: false,
        width: 960,
      });
      expect(flatPrimaryLayout.archetype).toBe("hub_spoke");
      expect(flatPrimaryLayout.columnCount).toBe(4);
      expect(flatPrimaryLayout.columns.map((c) => c.role)).toEqual([
        "owner",
        "coord",
        "exec",
        "ws",
      ]);

      // With active collaboration edge + isPrimaryPersonalBot, archetype is hub_spoke -> 4 columns
      const primaryHubEdge: BotGraphTopologyEdge = {
        edgeKey: "delegation:active:bot:alpha->bot:beta",
        kind: "delegation",
        layer: "active",
        fromNodeKey: "bot:alpha",
        toNodeKey: "bot:beta",
        count: 1,
        severity: "normal",
        rootTaskIds: [],
        items: [],
      };
      const primaryLayout = computeLiveGraphLayout({
        topology: makeLivePayload([botA, botB], [primaryHubEdge]),
        visibleBots: [botA, botB],
        visibleWorkspaces: [],
        show30dOverlay: false,
        width: 960,
      });
      expect(primaryLayout.archetype).toBe("hub_spoke");
      expect(primaryLayout.columnCount).toBe(4);
      expect(primaryLayout.columns.map((c) => c.role)).toEqual(["owner", "coord", "exec", "ws"]);

      const botX = makeLiveBotNode("x-bot");
      const botY = makeLiveBotNode("y-bot");
      const historyEdge: BotGraphTopologyEdge = {
        edgeKey: "delegation:history:bot:x-bot->bot:y-bot",
        kind: "delegation",
        layer: "history_30d",
        fromNodeKey: "bot:x-bot",
        toNodeKey: "bot:y-bot",
        count: 1,
        severity: "normal",
        rootTaskIds: [],
        items: [],
      };
      const histOnlyLayout = computeLiveGraphLayout({
        topology: makeLivePayload([botX, botY], [historyEdge]),
        visibleBots: [botX, botY],
        visibleWorkspaces: [],
        show30dOverlay: false,
        width: 960,
      });
      expect(histOnlyLayout.columnCount).toBe(3);

      const activeEdge: BotGraphTopologyEdge = {
        edgeKey: "delegation:active:bot:x-bot->bot:y-bot",
        kind: "delegation",
        layer: "active",
        fromNodeKey: "bot:x-bot",
        toNodeKey: "bot:y-bot",
        count: 1,
        severity: "normal",
        rootTaskIds: [],
        items: [],
      };
      const activeLayout = computeLiveGraphLayout({
        topology: makeLivePayload([botX, botY], [activeEdge]),
        visibleBots: [botX, botY],
        visibleWorkspaces: [],
        show30dOverlay: false,
        width: 960,
      });
      expect(activeLayout.columnCount).toBe(4);
    });
  });

  describe("source zero-hardcoding scan", () => {
    it("ensures archetype and live-model sources contain no legacy role-name regex or host/env hardcoding", () => {
      const repoRoot = path.resolve(import.meta.dirname, "..");
      const targetFiles = ["shared/bot-graph-archetype.ts", "client/bot-graph-live-model.ts"];
      const roleTokens = [
        ["c", "o", "o"].join(""),
        ["co", "ord"].join(""),
        ["coordi", "nator"].join(""),
        ["conduc", "tor"].join(""),
        ["orches", "trator"].join(""),
      ];
      const roleRegexPattern = new RegExp(`\\\\b\\((?:${roleTokens.join("|")})`, "i");
      const roleRegexLiteralCheck = new RegExp(`\\b(?:${roleTokens.join("|")})\\b`, "i");
      const forbiddenHostEnvPatterns = [
        /process\.env/,
        /os\.hostname/,
        /\/Users\//,
        /\/home\//,
        /https?:\/\/(?!example\.com)/i,
      ];

      for (const relPath of targetFiles) {
        const content = fs.readFileSync(path.join(repoRoot, relPath), "utf8");
        expect(roleRegexPattern.test(content), `${relPath} legacy role regex`).toBe(false);

        const regexLiterals = content.match(/\/(?:\\.|[^/\\\n])+\/[gimsuy]*/g) ?? [];
        for (const lit of regexLiterals) {
          expect(
            roleRegexLiteralCheck.test(lit),
            `${relPath} regex literal should not match role names: ${lit}`,
          ).toBe(false);
        }

        for (const pattern of forbiddenHostEnvPatterns) {
          expect(pattern.test(content), `${relPath} should not contain ${pattern.source}`).toBe(
            false,
          );
        }
      }
    });
  });
});
