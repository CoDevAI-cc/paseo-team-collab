// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  OFFICE_MAX_PRIVATE_ROOMS_PER_ROW,
  OFFICE_MAX_VISIBLE_BOTS_PER_ZONE,
  OFFICE_MAX_VISIBLE_SUBAGENTS_PER_ROOM,
  computeOfficeLayout,
  type OfficeBotInput,
  type OfficeSubagentInput,
} from "../shared/bot-office-layout.js";
import {
  OFFICE_GROUP_BY_OPTIONS,
  computeOfficeLayout as reexportedComputeOfficeLayout,
} from "../shared/bot-graph-model.js";
import { IDENTITY_BASE_HEX } from "../shared/identity-palette.js";

function makeBot(botId: string, overrides: Partial<OfficeBotInput> = {}): OfficeBotInput {
  return {
    nodeKey: `bot:${botId}`,
    botId,
    name: `Bot ${botId}`,
    shortName: botId,
    scope: "team",
    hidden: false,
    ownerMemberId: "member-alpha",
    teamSlug: "alpha-unit",
    hostName: "node-primary",
    status: "running",
    avatar: { color: "sky" },
    isPrimaryPersonalBot: false,
    ...overrides,
  };
}

function makeSubagents(ownerBotId: string, count: number): OfficeSubagentInput[] {
  return Array.from({ length: count }, (_, idx) => ({
    agentId: `ag-${ownerBotId}-${idx + 1}`,
    title: `Worker ${idx + 1}`,
    ownerBotId,
    runtimeStatus: "running",
  }));
}

describe("shared/bot-office-layout", () => {
  it("is re-exported cleanly from shared/bot-graph-model.ts", () => {
    expect(reexportedComputeOfficeLayout).toBe(computeOfficeLayout);
    expect(OFFICE_GROUP_BY_OPTIONS).toEqual(["team", "member", "host"]);
  });

  it("handles all four organization archetypes with distinct parametric layouts", () => {
    const single = computeOfficeLayout({
      bots: [makeBot("solo-1", { avatar: { color: "emerald" } })],
      edges: [],
    });
    expect(single.archetype).toBe("single");
    expect(single.rooms).toHaveLength(1);
    expect(single.viewBox.width).toBeGreaterThan(0);
    expect(single.viewBox.height).toBeGreaterThan(0);
    expect(single.viewBox.string).toBe(`0 0 ${single.viewBox.width} ${single.viewBox.height}`);

    const flat = computeOfficeLayout({
      bots: [
        makeBot("peer-1", { avatar: { color: "sky" } }),
        makeBot("peer-2", { avatar: { color: "amber" } }),
        makeBot("peer-3", { avatar: { color: "pink" } }),
      ],
      edges: [],
    });
    expect(flat.archetype).toBe("flat");
    expect(flat.rooms.every((r) => !r.isHubRoom)).toBe(true);
    expect(flat.rooms[0]?.desks.map((d) => d.accentHex)).toEqual([
      IDENTITY_BASE_HEX.sky,
      IDENTITY_BASE_HEX.amber,
      IDENTITY_BASE_HEX.pink,
    ]);

    const hubSpoke = computeOfficeLayout({
      bots: [
        makeBot("hub-1", {
          isPrimaryPersonalBot: true,
          teamSlug: "alpha-unit",
          officeRoom: "command-bay",
          avatar: { color: "violet" },
        }),
        makeBot("spoke-1", { teamSlug: "alpha-unit", officeRoom: "bay-one" }),
        makeBot("spoke-2", { teamSlug: "alpha-unit", officeRoom: "bay-two" }),
      ],
      edges: [
        {
          kind: "delegation",
          fromNodeKey: "bot:hub-1",
          toNodeKey: "bot:spoke-1",
        },
        {
          kind: "delegation",
          fromNodeKey: "bot:hub-1",
          toNodeKey: "bot:spoke-2",
        },
      ],
    });
    expect(hubSpoke.archetype).toBe("hub_spoke");
    expect(hubSpoke.rooms.some((r) => r.isHubRoom && r.roomKind === "hub")).toBe(true);
    expect(hubSpoke.corridors.some((c) => c.id === "corridor:hub-main")).toBe(true);

    const hybrid = computeOfficeLayout({
      bots: [
        makeBot("hyb-1", { ownerMemberId: "member-alpha", teamSlug: "alpha-unit" }),
        makeBot("hyb-2", { ownerMemberId: "member-beta", teamSlug: "beta-unit" }),
      ],
      edges: [
        {
          kind: "cross_bot_task",
          fromNodeKey: "bot:hyb-1",
          toNodeKey: "bot:hyb-2",
        },
      ],
    });
    expect(hybrid.archetype).toBe("hybrid");
    expect(hybrid.rooms.length).toBeGreaterThanOrEqual(2);

    const hybridWithHub = computeOfficeLayout({
      bots: [
        makeBot("hub-hyb", {
          isPrimaryPersonalBot: true,
          ownerMemberId: "member-alpha",
          teamSlug: "alpha-unit",
          officeRoom: "command-hub",
        }),
        makeBot("spoke-hyb", {
          ownerMemberId: "member-beta",
          teamSlug: "beta-unit",
          officeRoom: "team-wing",
        }),
      ],
      edges: [
        {
          kind: "delegation",
          fromNodeKey: "bot:hub-hyb",
          toNodeKey: "bot:spoke-hyb",
        },
      ],
    });
    expect(hybridWithHub.archetype).toBe("hybrid");
    const hubZone = hybridWithHub.zones.find((z) => z.zoneKind === "hub")!;
    const workspaceZone = hybridWithHub.zones.find((z) => z.zoneKind === "workspace")!;
    expect(hubZone).toBeDefined();
    expect(workspaceZone).toBeDefined();
    expect(hybridWithHub.corridors.some((c) => c.id === "corridor:hub-main")).toBe(true);
    const hubBottom = hubZone.bounds.y + hubZone.bounds.height;
    expect(hubBottom).toBeLessThanOrEqual(workspaceZone.bounds.y);
  });

  it("supports groupBy switching across team/member/host and hides empty or single-host dimensions", () => {
    const singleHostLayout = computeOfficeLayout({
      bots: [
        makeBot("b1", { teamSlug: null, ownerMemberId: "member-a", hostName: "node-only" }),
        makeBot("b2", { teamSlug: null, ownerMemberId: "member-b", hostName: "node-only" }),
      ],
      groupBy: "host",
      memberLabels: { "member-a": "Alpha Member", "member-b": "Beta Member" },
    });
    expect(singleHostLayout.groupBy.hidden).toContain("host");
    expect(singleHostLayout.groupBy.hidden).toContain("team");
    expect(singleHostLayout.groupBy.hiddenReasons.host).toBe("single_host");
    expect(singleHostLayout.groupBy.hiddenReasons.team).toBe("no_teams");
    expect(singleHostLayout.groupBy.effective).toBe("member");
    expect(singleHostLayout.rooms.map((r) => r.label).sort()).toEqual([
      "Alpha Member",
      "Beta Member",
    ]);

    const multiHostLayout = computeOfficeLayout({
      bots: [
        makeBot("b1", { hostName: "node-east", teamSlug: "core" }),
        makeBot("b2", { hostName: "node-west", teamSlug: "edge" }),
      ],
      groupBy: "host",
    });
    expect(multiHostLayout.groupBy.hidden).not.toContain("host");
    expect(multiHostLayout.groupBy.effective).toBe("host");
    expect(multiHostLayout.rooms.map((r) => r.label).sort()).toEqual(["node-east", "node-west"]);

    const byTeam = computeOfficeLayout({
      bots: [
        makeBot("b1", { hostName: "node-east", teamSlug: "core" }),
        makeBot("b2", { hostName: "node-west", teamSlug: "edge" }),
      ],
      groupBy: "team",
    });
    expect(byTeam.groupBy.effective).toBe("team");
    expect(byTeam.rooms.map((r) => r.label).sort()).toEqual(["core", "edge"]);
  });

  it("folds subagents > 6 into slot 6 (+N) and active bots > 6 into duty lounge (+M)", () => {
    const manyBots = Array.from({ length: 8 }, (_, idx) =>
      makeBot(`worker-${idx + 1}`, {
        teamSlug: "guild",
        status: "running",
        roleLabel: `Role ${idx + 1}`,
      }),
    );
    const subagents = makeSubagents("worker-1", 9);
    const layout = computeOfficeLayout({
      bots: manyBots,
      subagents,
      groupBy: "team",
    });

    expect(OFFICE_MAX_VISIBLE_BOTS_PER_ZONE).toBe(6);
    expect(OFFICE_MAX_VISIBLE_SUBAGENTS_PER_ROOM).toBe(6);

    const workRoom = layout.rooms.find((r) => r.roomKind === "active")!;
    expect(workRoom.botCount).toBe(6);
    expect(workRoom.botOverflowCount).toBe(2);

    const subSlots = workRoom.desks.filter(
      (d) => d.kind === "subagent" || d.kind === "subagent_overflow",
    );
    expect(subSlots).toHaveLength(6);
    const overflowSlot = subSlots[5]!;
    expect(overflowSlot.kind).toBe("subagent_overflow");
    expect(overflowSlot.label).toBe("+4");
    expect(overflowSlot.overflowCount).toBe(4);
    expect(overflowSlot.foldedIds).toHaveLength(4);

    const loungeRoom = layout.rooms.find((r) => r.roomKind === "duty_lounge")!;
    expect(loungeRoom).toBeDefined();
    expect(loungeRoom.zoneKind).toBe("duty_lounge");
    expect(loungeRoom.label).toBe("值班休息室（+2）");
    expect(loungeRoom.desks[0]?.kind).toBe("duty_lounge_overflow");
    expect(loungeRoom.desks[0]?.overflowCount).toBe(2);
    expect(loungeRoom.desks[0]?.foldedIds).toEqual(["worker-7", "worker-8"]);

    expect(layout.totals.foldedSubagents).toBe(4);
    expect(layout.totals.foldedBots).toBe(2);
  });

  it("places idle and paused bots into the pantry rest zone and scales viewBox dynamically", () => {
    const small = computeOfficeLayout({
      bots: [makeBot("a1", { status: "running" })],
    });
    const withPantry = computeOfficeLayout({
      bots: [
        makeBot("a1", { status: "running" }),
        makeBot("i1", { status: "idle" }),
        makeBot("p1", { status: "paused" }),
      ],
    });

    const pantryZone = withPantry.zones.find((z) => z.zoneKind === "pantry");
    expect(pantryZone).toBeDefined();
    const pantryRoom = withPantry.rooms.find((r) => r.roomKind === "pantry")!;
    expect(pantryRoom.label).toBe("茶水间休息区");
    expect(pantryRoom.desks.map((d) => d.botId).sort()).toEqual(["i1", "p1"]);
    expect(withPantry.totals.activeBots).toBe(1);
    expect(withPantry.totals.idleOrPausedBots).toBe(2);
    expect(withPantry.viewBox.height).toBeGreaterThan(small.viewBox.height);
  });

  it("renders roomPresence entries as non-interactive frosted private rooms and excludes hidden bots", () => {
    const layout = computeOfficeLayout({
      bots: [
        makeBot("vis-1", { avatar: { color: "teal" }, roleLabel: "Lead" }),
        makeBot("hid-1", { hidden: true }),
      ],
      roomPresence: [
        {
          roomKey: "member:peer-1",
          memberDisplayName: "Peer One",
          activeCount: 2,
          blockedCount: 1,
          hasPendingReply: true,
        },
      ],
    });

    expect(layout.rooms.some((r) => r.desks.some((d) => d.botId === "hid-1"))).toBe(false);

    const frosted = layout.rooms.find((r) => r.roomKind === "private_frosted")!;
    expect(frosted).toBeDefined();
    expect(frosted.interactive).toBe(false);
    expect(frosted.frosted).toBe(true);
    expect(frosted.zoneKind).toBe("private_rooms");
    expect(frosted.desks).toEqual([]);
    expect(frosted.doorway.open).toBe(false);
    expect(frosted.partitions.every((seg) => seg.material === "frosted_glass")).toBe(true);
    expect(Object.keys(frosted.presence!).sort()).toEqual([
      "activeCount",
      "blockedCount",
      "hasPendingReply",
      "memberDisplayName",
      "roomKey",
    ]);

    const privateZone = layout.zones.find((z) => z.zoneKind === "private_rooms")!;
    expect(privateZone.interactive).toBe(false);
    expect(layout.totals.privateRooms).toBe(1);
  });

  it("reuses avatar.color without introducing themeColor", () => {
    const layout = computeOfficeLayout({
      bots: [
        makeBot("b1", { avatar: { color: "teal" } }),
        makeBot("b2", { avatar: { color: "unknown-color" } }),
      ],
    });
    const room = layout.rooms[0]!;
    expect(room.accentColor).toBe("teal");
    expect(room.accentHex).toBe(IDENTITY_BASE_HEX.teal);
    expect(room.desks[0]?.avatarColor).toBe("teal");
    expect(room.desks[0]?.accentHex).toBe(IDENTITY_BASE_HEX.teal);
    expect(room.desks[1]?.avatarColor).toBe("indigo");
    expect(room.desks[1]?.accentHex).toBe(IDENTITY_BASE_HEX.indigo);
    expect(JSON.stringify(layout)).not.toContain("themeColor");
  });

  it("sanitizes malformed roomPresence, merges duplicate keys, skips visible keys, and wraps private rows", () => {
    const layout = computeOfficeLayout({
      bots: [makeBot("vis-1", { roomKey: "member:visible-owner" })],
      roomPresence: [
        {
          roomKey: "   ",
          memberDisplayName: "BlankKey",
          activeCount: 5,
          blockedCount: 1,
          hasPendingReply: true,
        },
        {
          roomKey: "member:visible-owner",
          memberDisplayName: "VisibleDuplicate",
          activeCount: 9,
          blockedCount: 9,
          hasPendingReply: true,
        },
        {
          roomKey: "member:dup",
          memberDisplayName: "   ",
          activeCount: Number.NaN,
          blockedCount: Number.POSITIVE_INFINITY,
          hasPendingReply: false,
        },
        {
          roomKey: "member:dup",
          memberDisplayName: "Merged Member",
          activeCount: 2.9,
          blockedCount: -3,
          hasPendingReply: true,
        },
        {
          roomKey: "member:extra-1",
          memberDisplayName: "Extra 1",
          activeCount: 1,
          blockedCount: 0,
          hasPendingReply: false,
        },
        {
          roomKey: "member:extra-2",
          memberDisplayName: "Extra 2",
          activeCount: 0,
          blockedCount: 0,
          hasPendingReply: false,
        },
        {
          roomKey: "member:extra-3",
          memberDisplayName: "Extra 3",
          activeCount: 0,
          blockedCount: 0,
          hasPendingReply: false,
        },
        {
          roomKey: "member:extra-4",
          memberDisplayName: "Extra 4",
          activeCount: 0,
          blockedCount: 0,
          hasPendingReply: false,
        },
      ],
    });

    expect(OFFICE_MAX_PRIVATE_ROOMS_PER_ROW).toBe(4);
    const privateRooms = layout.rooms.filter((r) => r.roomKind === "private_frosted");
    expect(privateRooms).toHaveLength(5);
    const dupRoom = privateRooms.find((r) => r.roomKey === "member:dup")!;
    expect(dupRoom.presence).toEqual({
      roomKey: "member:dup",
      memberDisplayName: "Merged Member",
      activeCount: 2,
      blockedCount: 0,
      hasPendingReply: true,
    });
    expect(privateRooms.some((r) => r.roomKey === "member:visible-owner")).toBe(false);

    // 5 rooms wrapped at rowCap=4 must occupy 2 distinct Y rows and keep width bounded to 4 rooms
    const distinctRowYs = Array.from(new Set(privateRooms.map((r) => r.bounds.y)));
    expect(distinctRowYs).toHaveLength(2);
    expect(layout.corridors.some((c) => c.id === "corridor:private-1")).toBe(true);
    const rowWidth4 =
      layout.projection.outerMargin * 2 +
      4 * layout.projection.privateRoomWidth +
      3 * layout.projection.roomGap;
    expect(layout.viewBox.width).toBe(rowWidth4);
  });

  it("uses distinct overflow label for pantry break room vs standalone duty lounge", () => {
    const activeBots = Array.from({ length: 7 }, (_, idx) =>
      makeBot(`act-${idx + 1}`, { teamSlug: "team-a", status: "running" }),
    );
    const idleBots = Array.from({ length: 7 }, (_, idx) =>
      makeBot(`idle-${idx + 1}`, { teamSlug: "team-a", status: "idle" }),
    );
    const layout = computeOfficeLayout({ bots: [...activeBots, ...idleBots] });
    const dutyLounge = layout.rooms.find((r) => r.roomKind === "duty_lounge")!;
    const pantry = layout.rooms.find((r) => r.roomKind === "pantry")!;
    const pantryOverflow = pantry.desks.find((d) => d.kind === "duty_lounge_overflow")!;
    expect(dutyLounge.label).toBe("值班休息室（+1）");
    expect(pantryOverflow.label).toBe("茶水间折叠（+1）");
    expect(pantryOverflow.label).not.toBe(dutyLounge.label);
  });

  it("passes strict zero-hardcoding and pure-module source scan on shared/bot-office-layout.ts", () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), "shared/bot-office-layout.ts"), "utf8");
    expect(src).not.toMatch(/\b(COO|CTO|OPS|CMO)\b/i);
    expect(src).not.toMatch(/jerry/i);
    expect(src).not.toMatch(/@lin\b/i);
    expect(src).not.toMatch(/\bm4\b/i);
    expect(src).not.toMatch(/15\s*[×x]\s*14/i);
    expect(src).not.toMatch(/themeColor/);
    expect(src).not.toMatch(/from\s+["'](node:|react|react-native)/);
    expect(src).not.toMatch(/\b(document|window)\./);
  });
});
