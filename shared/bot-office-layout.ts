/**
 * Pure, parametric 2.5D virtual office layout engine.
 *
 * Strictly zero DOM, React, Node I/O, or hardcoded entity names, hostnames,
 * or fixed grid dimensions. Reuses `inferOrgArchetype` from
 * `shared/bot-graph-archetype.ts` and `IDENTITY_BASE_HEX` from
 * `shared/identity-palette.ts` (via `avatar.color`).
 */

import {
  inferOrgArchetype,
  type BotGraphArchetypeBotInput,
  type BotGraphArchetypeEdgeInput,
  type BotGraphArchetypeInferenceResult,
  type BotGraphArchetypeNodeResolver,
  type BotGraphArchetypeTaskOwnerInput,
  type BotGraphArchetypeThreadOwnerInput,
  type BotGraphOrgArchetype,
} from "./bot-graph-archetype.js";
import {
  IDENTITY_BASE_HEX,
  IDENTITY_COLOR_NAMES,
  type IdentityColorName,
} from "./identity-palette.js";

export const OFFICE_GROUP_BY_OPTIONS = ["team", "member", "host"] as const;
export type OfficeGroupBy = (typeof OFFICE_GROUP_BY_OPTIONS)[number];

export const OFFICE_MAX_VISIBLE_SUBAGENTS_PER_ROOM = 6 as const;
export const OFFICE_MAX_VISIBLE_BOTS_PER_ZONE = 6 as const;
export const OFFICE_MAX_PRIVATE_ROOMS_PER_ROW = 4 as const;

export const OFFICE_PROJECTION_DEFAULTS = Object.freeze({
  mode: "2.5d_iso" as const,
  isoSkew: 0.25,
  wallHeight: 28,
  partitionThickness: 4,
  corridorWidth: 44,
  roomPadding: 20,
  roomGap: 24,
  deskWidth: 112,
  deskHeight: 68,
  deskGapX: 16,
  deskGapY: 16,
  headerHeight: 34,
  outerMargin: 28,
  doorwayWidth: 44,
  privateRoomWidth: 210,
  privateRoomHeight: 118,
  loungeMinWidth: 220,
  loungeHeaderHeight: 32,
});

const DEFAULT_OFFICE_ACCENT_COLOR: IdentityColorName = "indigo";
const IDENTITY_COLOR_SET: ReadonlySet<string> = new Set(IDENTITY_COLOR_NAMES);

export type OfficeZoneKind = "hub" | "workspace" | "pantry" | "duty_lounge" | "private_rooms";
export type OfficeRoomKind = "hub" | "active" | "pantry" | "duty_lounge" | "private_frosted";
export type OfficeDeskKind = "bot" | "subagent" | "subagent_overflow" | "duty_lounge_overflow";
export type OfficeWallSide = "top" | "right" | "bottom" | "left";

export interface OfficeRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface OfficeViewBox extends OfficeRect {
  readonly string: string;
}

export interface OfficePartitionSegment {
  readonly id: string;
  readonly side: OfficeWallSide;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly material: "aluminum_glass" | "frosted_glass";
  readonly thickness: number;
  readonly height: number;
}

export interface OfficeDoorwaySegment {
  readonly side: OfficeWallSide;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly open: boolean;
}

export interface OfficePresenceInput {
  readonly roomKey: string;
  readonly memberDisplayName: string;
  readonly activeCount: number;
  readonly blockedCount: number;
  readonly hasPendingReply: boolean;
}

export interface OfficeBotAvatarInput {
  readonly color?: string | null;
}

export interface OfficeBotInput extends BotGraphArchetypeBotInput {
  readonly botId: string;
  readonly name: string;
  readonly shortName?: string | null;
  readonly roleLabel?: string | null;
  readonly officeRoom?: string | null;
  readonly roomKey?: string | null;
  readonly hostName?: string | null;
  readonly status?: string | null;
  readonly avatar?: OfficeBotAvatarInput | null;
  readonly activeTaskCount?: number | null;
  readonly waitingPermissionCount?: number | null;
  readonly needsReplyThreadCount?: number | null;
}

export interface OfficeSubagentInput {
  readonly agentId: string;
  readonly title: string;
  readonly ownerBotId?: string | null;
  readonly workspaceId?: string | null;
  readonly runtimeStatus?: string | null;
  readonly isArchived?: boolean | null;
  readonly hasPendingPermission?: boolean | null;
}

export interface OfficeWorkspaceGroupInput {
  readonly workspaceId?: string | null;
  readonly activeAgents?: readonly OfficeSubagentInput[];
}

export interface OfficeLayoutInput {
  readonly bots: readonly OfficeBotInput[];
  readonly edges?: readonly BotGraphArchetypeEdgeInput[];
  readonly threads?: readonly BotGraphArchetypeThreadOwnerInput[];
  readonly tasks?: readonly BotGraphArchetypeTaskOwnerInput[];
  readonly resolveNodeToBotKey?: BotGraphArchetypeNodeResolver;
  readonly subagents?: readonly OfficeSubagentInput[];
  readonly workspaceGroups?: readonly OfficeWorkspaceGroupInput[];
  readonly roomPresence?: readonly OfficePresenceInput[];
  readonly groupBy?: OfficeGroupBy;
  readonly hostName?: string | null;
  readonly memberLabels?: Readonly<Record<string, string>>;
}

export interface OfficeDeskSlot extends OfficeRect {
  readonly slotId: string;
  readonly slotIndex: number;
  readonly kind: OfficeDeskKind;
  readonly label: string;
  readonly roleLabel: string | null;
  readonly botId: string | null;
  readonly agentId: string | null;
  readonly status: string | null;
  readonly avatarColor: IdentityColorName | null;
  readonly accentHex: string | null;
  readonly overflowCount: number;
  readonly foldedIds: readonly string[];
  readonly interactive: boolean;
}

export interface OfficeRoomLayout {
  readonly roomId: string;
  readonly roomKey: string;
  readonly groupKey: string;
  readonly label: string;
  readonly zoneKind: OfficeZoneKind;
  readonly roomKind: OfficeRoomKind;
  readonly interactive: boolean;
  readonly frosted: boolean;
  readonly accentColor: IdentityColorName;
  readonly accentHex: string;
  readonly bounds: OfficeRect;
  readonly partitions: readonly OfficePartitionSegment[];
  readonly doorway: OfficeDoorwaySegment;
  readonly desks: readonly OfficeDeskSlot[];
  readonly subagentCount: number;
  readonly subagentOverflowCount: number;
  readonly botCount: number;
  readonly botOverflowCount: number;
  readonly isHubRoom: boolean;
  readonly presence: OfficePresenceInput | null;
}

export interface OfficeCorridorRect extends OfficeRect {
  readonly id: string;
  readonly orientation: "horizontal" | "vertical";
}

export interface OfficeZoneSummary {
  readonly zoneId: string;
  readonly zoneKind: OfficeZoneKind;
  readonly label: string;
  readonly bounds: OfficeRect;
  readonly roomIds: readonly string[];
  readonly interactive: boolean;
}

export interface OfficeGroupByMetadata {
  readonly requested: OfficeGroupBy;
  readonly effective: OfficeGroupBy;
  readonly available: readonly OfficeGroupBy[];
  readonly hidden: readonly OfficeGroupBy[];
  readonly hiddenReasons: Readonly<Partial<Record<OfficeGroupBy, string>>>;
  readonly counts: Readonly<Record<OfficeGroupBy, number>>;
}

export interface OfficeLayoutTotals {
  readonly rooms: number;
  readonly activeBots: number;
  readonly idleOrPausedBots: number;
  readonly subagents: number;
  readonly foldedSubagents: number;
  readonly foldedBots: number;
  readonly privateRooms: number;
}

export interface OfficeLayoutResult {
  readonly archetype: BotGraphOrgArchetype;
  readonly archetypeResult: BotGraphArchetypeInferenceResult;
  readonly groupBy: OfficeGroupByMetadata;
  readonly viewBox: OfficeViewBox;
  readonly floor: OfficeRect & { readonly isoSkew: number };
  readonly projection: typeof OFFICE_PROJECTION_DEFAULTS;
  readonly corridors: readonly OfficeCorridorRect[];
  readonly zones: readonly OfficeZoneSummary[];
  readonly rooms: readonly OfficeRoomLayout[];
  readonly totals: OfficeLayoutTotals;
}

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function resolveAvatarColor(avatar: OfficeBotAvatarInput | null | undefined): IdentityColorName {
  const raw = avatar?.color?.trim().toLowerCase();
  if (raw && IDENTITY_COLOR_SET.has(raw)) {
    return raw as IdentityColorName;
  }
  return DEFAULT_OFFICE_ACCENT_COLOR;
}

function resolveAccentHex(color: IdentityColorName): string {
  return IDENTITY_BASE_HEX[color];
}

function normalizeNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toSafeNonNegativeInt(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

function isIdleOrPausedBot(bot: OfficeBotInput): boolean {
  const status = (bot.status ?? "idle").trim().toLowerCase();
  return status === "idle" || status === "paused";
}

function resolveGroupByMetadata(
  bots: readonly OfficeBotInput[],
  fallbackHostName: string | null,
  requested: OfficeGroupBy,
): OfficeGroupByMetadata {
  const teamSet = new Set<string>();
  const memberSet = new Set<string>();
  const hostSet = new Set<string>();

  for (const bot of bots) {
    const team = normalizeNonEmpty(bot.teamSlug)?.toLowerCase();
    if (team) teamSet.add(team);
    const member = normalizeNonEmpty(bot.ownerMemberId)?.toLowerCase();
    if (member) memberSet.add(member);
    const host = (
      normalizeNonEmpty(bot.hostName) ?? normalizeNonEmpty(fallbackHostName)
    )?.toLowerCase();
    if (host) hostSet.add(host);
  }

  const counts: Record<OfficeGroupBy, number> = {
    team: teamSet.size,
    member: memberSet.size,
    host: hostSet.size,
  };

  const hidden: OfficeGroupBy[] = [];
  const hiddenReasons: Partial<Record<OfficeGroupBy, string>> = {};

  if (counts.team === 0) {
    hidden.push("team");
    hiddenReasons.team = "no_teams";
  }
  if (counts.member === 0) {
    hidden.push("member");
    hiddenReasons.member = "no_members";
  }
  if (counts.host <= 1) {
    hidden.push("host");
    hiddenReasons.host = counts.host === 0 ? "no_hosts" : "single_host";
  }

  const hiddenSet = new Set<OfficeGroupBy>(hidden);
  const available = OFFICE_GROUP_BY_OPTIONS.filter((opt) => !hiddenSet.has(opt));
  const effective: OfficeGroupBy = hiddenSet.has(requested)
    ? (available[0] ?? "member")
    : requested;

  return {
    requested,
    effective,
    available,
    hidden,
    hiddenReasons,
    counts,
  };
}

function resolveBotGroupBucket(
  bot: OfficeBotInput,
  groupBy: OfficeGroupBy,
  fallbackHostName: string | null,
  memberLabels: Readonly<Record<string, string>> | undefined,
): { groupKey: string; label: string } {
  const customRoom = normalizeNonEmpty(bot.officeRoom);
  if (customRoom) {
    return {
      groupKey: `room:${customRoom.toLowerCase()}`,
      label: customRoom,
    };
  }

  if (groupBy === "team") {
    const team = normalizeNonEmpty(bot.teamSlug);
    if (team) {
      return {
        groupKey: `team:${team.toLowerCase()}`,
        label: team,
      };
    }
    const member = normalizeNonEmpty(bot.ownerMemberId);
    if (member) {
      return {
        groupKey: `member:${member.toLowerCase()}`,
        label: memberLabels?.[member] ?? member,
      };
    }
    return { groupKey: "team:general", label: "General" };
  }

  if (groupBy === "host") {
    const host = normalizeNonEmpty(bot.hostName) ?? normalizeNonEmpty(fallbackHostName);
    if (host) {
      return {
        groupKey: `host:${host.toLowerCase()}`,
        label: host,
      };
    }
    return { groupKey: "host:default", label: "Host" };
  }

  const member = normalizeNonEmpty(bot.ownerMemberId);
  if (member) {
    return {
      groupKey: `member:${member.toLowerCase()}`,
      label: memberLabels?.[member] ?? member,
    };
  }
  const team = normalizeNonEmpty(bot.teamSlug);
  if (team) {
    return {
      groupKey: `team:${team.toLowerCase()}`,
      label: team,
    };
  }
  return { groupKey: "member:general", label: "Workspace" };
}

function collectActiveSubagents(input: OfficeLayoutInput): OfficeSubagentInput[] {
  const byId = new Map<string, OfficeSubagentInput>();
  for (const agent of input.subagents ?? []) {
    if (agent.isArchived === true) continue;
    const id = normalizeNonEmpty(agent.agentId);
    if (!id) continue;
    if (!byId.has(id)) byId.set(id, { ...agent, agentId: id });
  }
  for (const group of input.workspaceGroups ?? []) {
    for (const agent of group.activeAgents ?? []) {
      if (agent.isArchived === true) continue;
      const id = normalizeNonEmpty(agent.agentId);
      if (!id) continue;
      if (!byId.has(id)) byId.set(id, { ...agent, agentId: id });
    }
  }
  return Array.from(byId.values()).sort((a, b) => compareLex(a.agentId, b.agentId));
}

function buildPartitionsAndDoorway(
  roomId: string,
  bounds: OfficeRect,
  doorSide: OfficeWallSide,
  material: "aluminum_glass" | "frosted_glass",
  doorOpen: boolean,
): { partitions: OfficePartitionSegment[]; doorway: OfficeDoorwaySegment } {
  const { x, y, width, height } = bounds;
  const p = OFFICE_PROJECTION_DEFAULTS;
  const doorW = Math.min(
    p.doorwayWidth,
    Math.max(24, (doorSide === "top" || doorSide === "bottom" ? width : height) * 0.35),
  );
  const thickness = p.partitionThickness;
  const wallHeight = p.wallHeight;
  const segments: OfficePartitionSegment[] = [];

  const pushSide = (side: OfficeWallSide, x1: number, y1: number, x2: number, y2: number) => {
    if (side !== doorSide) {
      segments.push({
        id: `${roomId}:wall:${side}`,
        side,
        x1,
        y1,
        x2,
        y2,
        material,
        thickness,
        height: wallHeight,
      });
      return;
    }
    if (side === "top" || side === "bottom") {
      const gapStart = x + (width - doorW) / 2;
      const gapEnd = gapStart + doorW;
      if (gapStart > x) {
        segments.push({
          id: `${roomId}:wall:${side}:a`,
          side,
          x1: x,
          y1,
          x2: gapStart,
          y2,
          material,
          thickness,
          height: wallHeight,
        });
      }
      if (gapEnd < x + width) {
        segments.push({
          id: `${roomId}:wall:${side}:b`,
          side,
          x1: gapEnd,
          y1,
          x2: x + width,
          y2,
          material,
          thickness,
          height: wallHeight,
        });
      }
    } else {
      const gapStart = y + (height - doorW) / 2;
      const gapEnd = gapStart + doorW;
      if (gapStart > y) {
        segments.push({
          id: `${roomId}:wall:${side}:a`,
          side,
          x1,
          y1: y,
          x2,
          y2: gapStart,
          material,
          thickness,
          height: wallHeight,
        });
      }
      if (gapEnd < y + height) {
        segments.push({
          id: `${roomId}:wall:${side}:b`,
          side,
          x1,
          y1: gapEnd,
          x2,
          y2: y + height,
          material,
          thickness,
          height: wallHeight,
        });
      }
    }
  };

  pushSide("top", x, y, x + width, y);
  pushSide("right", x + width, y, x + width, y + height);
  pushSide("bottom", x, y + height, x + width, y + height);
  pushSide("left", x, y, x, y + height);

  let doorway: OfficeDoorwaySegment;
  if (doorSide === "top") {
    doorway = { side: "top", x: x + (width - doorW) / 2, y, width: doorW, open: doorOpen };
  } else if (doorSide === "bottom") {
    doorway = {
      side: "bottom",
      x: x + (width - doorW) / 2,
      y: y + height,
      width: doorW,
      open: doorOpen,
    };
  } else if (doorSide === "left") {
    doorway = { side: "left", x, y: y + (height - doorW) / 2, width: doorW, open: doorOpen };
  } else {
    doorway = {
      side: "right",
      x: x + width,
      y: y + (height - doorW) / 2,
      width: doorW,
      open: doorOpen,
    };
  }

  return { partitions: segments, doorway };
}

function resolveGridColumns(slotCount: number, maxCols: number): number {
  if (slotCount <= 1) return 1;
  if (slotCount === 2) return 2;
  return Math.min(maxCols, Math.ceil(Math.sqrt(slotCount)));
}

function measureRoomSize(
  slotCount: number,
  maxCols: number,
): { width: number; height: number; cols: number; rows: number } {
  const p = OFFICE_PROJECTION_DEFAULTS;
  const effectiveSlots = Math.max(1, slotCount);
  const cols = resolveGridColumns(effectiveSlots, maxCols);
  const rows = Math.ceil(effectiveSlots / cols);
  const width = p.roomPadding * 2 + cols * p.deskWidth + Math.max(0, cols - 1) * p.deskGapX;
  const height =
    p.headerHeight + p.roomPadding * 2 + rows * p.deskHeight + Math.max(0, rows - 1) * p.deskGapY;
  return { width, height, cols, rows };
}

function placeDeskSlots(
  roomId: string,
  bounds: OfficeRect,
  cols: number,
  rawSlots: readonly Omit<
    OfficeDeskSlot,
    "x" | "y" | "width" | "height" | "slotId" | "slotIndex"
  >[],
): OfficeDeskSlot[] {
  const p = OFFICE_PROJECTION_DEFAULTS;
  const startX = bounds.x + p.roomPadding;
  const startY = bounds.y + p.headerHeight + p.roomPadding;

  return rawSlots.map((slot, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    return {
      ...slot,
      slotId: `${roomId}:slot:${index}`,
      slotIndex: index,
      x: startX + col * (p.deskWidth + p.deskGapX),
      y: startY + row * (p.deskHeight + p.deskGapY),
      width: p.deskWidth,
      height: p.deskHeight,
    };
  });
}

function buildZoneBounds(
  roomIds: readonly string[],
  roomById: ReadonlyMap<string, OfficeRoomLayout>,
): OfficeRect {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const id of roomIds) {
    const room = roomById.get(id);
    if (!room) continue;
    minX = Math.min(minX, room.bounds.x);
    minY = Math.min(minY, room.bounds.y);
    maxX = Math.max(maxX, room.bounds.x + room.bounds.width);
    maxY = Math.max(maxY, room.bounds.y + room.bounds.height);
  }
  if (!Number.isFinite(minX)) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

interface PendingRoomSpec {
  readonly roomId: string;
  readonly roomKey: string;
  readonly groupKey: string;
  readonly label: string;
  readonly zoneKind: OfficeZoneKind;
  readonly roomKind: OfficeRoomKind;
  readonly interactive: boolean;
  readonly frosted: boolean;
  readonly accentColor: IdentityColorName;
  readonly rawSlots: readonly Omit<
    OfficeDeskSlot,
    "x" | "y" | "width" | "height" | "slotId" | "slotIndex"
  >[];
  readonly subagentCount: number;
  readonly subagentOverflowCount: number;
  readonly botCount: number;
  readonly botOverflowCount: number;
  readonly isHubRoom: boolean;
  readonly presence: OfficePresenceInput | null;
  readonly maxCols: number;
}

function makeBotDeskSlot(
  bot: OfficeBotInput,
): Omit<OfficeDeskSlot, "x" | "y" | "width" | "height" | "slotId" | "slotIndex"> {
  const color = resolveAvatarColor(bot.avatar);
  return {
    kind: "bot",
    label: normalizeNonEmpty(bot.shortName) ?? bot.name,
    roleLabel: normalizeNonEmpty(bot.roleLabel),
    botId: bot.botId,
    agentId: null,
    status: normalizeNonEmpty(bot.status) ?? "idle",
    avatarColor: color,
    accentHex: resolveAccentHex(color),
    overflowCount: 0,
    foldedIds: [],
    interactive: true,
  };
}

function makeSubagentDeskSlot(
  agent: OfficeSubagentInput,
  accentColor: IdentityColorName,
): Omit<OfficeDeskSlot, "x" | "y" | "width" | "height" | "slotId" | "slotIndex"> {
  return {
    kind: "subagent",
    label: normalizeNonEmpty(agent.title) ?? agent.agentId,
    roleLabel: null,
    botId: normalizeNonEmpty(agent.ownerBotId),
    agentId: agent.agentId,
    status: normalizeNonEmpty(agent.runtimeStatus) ?? "running",
    avatarColor: accentColor,
    accentHex: resolveAccentHex(accentColor),
    overflowCount: 0,
    foldedIds: [],
    interactive: true,
  };
}

function foldSubagentsForRoom(
  subagents: readonly OfficeSubagentInput[],
  accentColor: IdentityColorName,
): {
  slots: Omit<OfficeDeskSlot, "x" | "y" | "width" | "height" | "slotId" | "slotIndex">[];
  overflowCount: number;
} {
  if (subagents.length <= OFFICE_MAX_VISIBLE_SUBAGENTS_PER_ROOM) {
    return {
      slots: subagents.map((ag) => makeSubagentDeskSlot(ag, accentColor)),
      overflowCount: 0,
    };
  }
  const visibleCount = OFFICE_MAX_VISIBLE_SUBAGENTS_PER_ROOM - 1;
  const visible = subagents.slice(0, visibleCount);
  const folded = subagents.slice(visibleCount);
  const overflowCount = folded.length;
  return {
    slots: [
      ...visible.map((ag) => makeSubagentDeskSlot(ag, accentColor)),
      {
        kind: "subagent_overflow",
        label: `+${overflowCount}`,
        roleLabel: null,
        botId: null,
        agentId: null,
        status: null,
        avatarColor: accentColor,
        accentHex: resolveAccentHex(accentColor),
        overflowCount,
        foldedIds: folded.map((ag) => ag.agentId),
        interactive: true,
      },
    ],
    overflowCount,
  };
}

export function computeOfficeLayout(input: OfficeLayoutInput): OfficeLayoutResult {
  const p = OFFICE_PROJECTION_DEFAULTS;
  const fallbackHostName = normalizeNonEmpty(input.hostName);
  const visibleBots = input.bots
    .filter((bot) => bot.hidden !== true)
    .sort((a, b) => compareLex(a.botId, b.botId));

  const archetypeResult = inferOrgArchetype({
    bots: visibleBots,
    edges: input.edges ?? [],
    ...(input.threads ? { threads: input.threads } : {}),
    ...(input.tasks ? { tasks: input.tasks } : {}),
    ...(input.resolveNodeToBotKey ? { resolveNodeToBotKey: input.resolveNodeToBotKey } : {}),
  });
  const archetype = archetypeResult.archetype;
  const hubBotKeySet = new Set(archetypeResult.hubBotNodeKeys);

  const requestedGroupBy: OfficeGroupBy = input.groupBy ?? "team";
  const groupByMeta = resolveGroupByMetadata(visibleBots, fallbackHostName, requestedGroupBy);
  const effectiveGroupBy = groupByMeta.effective;

  const activeBots: OfficeBotInput[] = [];
  const idleOrPausedBots: OfficeBotInput[] = [];
  for (const bot of visibleBots) {
    if (isIdleOrPausedBot(bot)) {
      idleOrPausedBots.push(bot);
    } else {
      activeBots.push(bot);
    }
  }

  const allSubagents = collectActiveSubagents(input);
  const botById = new Map(visibleBots.map((bot) => [bot.botId, bot]));

  // Group active bots according to effectiveGroupBy (and optional explicit officeRoom)
  const groupBuckets = new Map<string, { label: string; bots: OfficeBotInput[] }>();
  const botGroupKeyById = new Map<string, string>();
  for (const bot of activeBots) {
    const bucket = resolveBotGroupBucket(
      bot,
      effectiveGroupBy,
      fallbackHostName,
      input.memberLabels,
    );
    botGroupKeyById.set(bot.botId, bucket.groupKey);
    const existing = groupBuckets.get(bucket.groupKey);
    if (existing) {
      existing.bots.push(bot);
    } else {
      groupBuckets.set(bucket.groupKey, { label: bucket.label, bots: [bot] });
    }
  }

  // Assign active subagents to their owner bot's active room (or fallback room)
  const subagentsByGroupKey = new Map<string, OfficeSubagentInput[]>();
  const unassignedSubagents: OfficeSubagentInput[] = [];
  for (const agent of allSubagents) {
    const ownerId = normalizeNonEmpty(agent.ownerBotId);
    const groupKey = ownerId ? botGroupKeyById.get(ownerId) : undefined;
    if (groupKey && groupBuckets.has(groupKey)) {
      const list = subagentsByGroupKey.get(groupKey) ?? [];
      list.push(agent);
      subagentsByGroupKey.set(groupKey, list);
    } else {
      unassignedSubagents.push(agent);
    }
  }

  // Build active / hub room specs + duty lounge overflow
  const activeRoomSpecs: PendingRoomSpec[] = [];
  const hubRoomSpecs: PendingRoomSpec[] = [];
  const dutyLoungeBots: OfficeBotInput[] = [];
  let foldedSubagentsTotal = 0;
  let foldedBotsTotal = 0;

  const sortedGroupKeys = Array.from(groupBuckets.keys()).sort(compareLex);
  for (const groupKey of sortedGroupKeys) {
    const bucket = groupBuckets.get(groupKey)!;
    const roomBots = bucket.bots;
    const visibleRoomBots = roomBots.slice(0, OFFICE_MAX_VISIBLE_BOTS_PER_ZONE);
    const overflowBots = roomBots.slice(OFFICE_MAX_VISIBLE_BOTS_PER_ZONE);
    if (overflowBots.length > 0) {
      dutyLoungeBots.push(...overflowBots);
      foldedBotsTotal += overflowBots.length;
    }

    const firstColor = resolveAvatarColor(visibleRoomBots[0]?.avatar);
    const isHubRoom =
      (archetype === "hub_spoke" || archetype === "hybrid") &&
      visibleRoomBots.some((bot) => hubBotKeySet.has(bot.nodeKey));

    const roomSubagents = subagentsByGroupKey.get(groupKey) ?? [];
    const subagentFold = foldSubagentsForRoom(roomSubagents, firstColor);
    foldedSubagentsTotal += subagentFold.overflowCount;

    const rawSlots = [...visibleRoomBots.map((bot) => makeBotDeskSlot(bot)), ...subagentFold.slots];

    const spec: PendingRoomSpec = {
      roomId: `room:${groupKey}`,
      roomKey: visibleRoomBots[0]?.roomKey?.trim() || groupKey,
      groupKey,
      label: bucket.label,
      zoneKind: isHubRoom ? "hub" : "workspace",
      roomKind: isHubRoom ? "hub" : "active",
      interactive: true,
      frosted: false,
      accentColor: firstColor,
      rawSlots,
      subagentCount: roomSubagents.length,
      subagentOverflowCount: subagentFold.overflowCount,
      botCount: visibleRoomBots.length,
      botOverflowCount: overflowBots.length,
      isHubRoom,
      presence: null,
      maxCols: 3,
    };

    if (isHubRoom) {
      hubRoomSpecs.push(spec);
    } else {
      activeRoomSpecs.push(spec);
    }
  }

  // If there are active subagents whose owner bot is idle/missing, give them a dedicated work bay
  if (unassignedSubagents.length > 0) {
    const firstOwnerBot = unassignedSubagents
      .map((ag) => (ag.ownerBotId ? botById.get(ag.ownerBotId) : undefined))
      .find(Boolean);
    const accentColor = resolveAvatarColor(firstOwnerBot?.avatar);
    const subagentFold = foldSubagentsForRoom(unassignedSubagents, accentColor);
    foldedSubagentsTotal += subagentFold.overflowCount;
    activeRoomSpecs.push({
      roomId: "room:active-agents",
      roomKey: "workspace:active-agents",
      groupKey: "workspace:active-agents",
      label: "Active Agents",
      zoneKind: "workspace",
      roomKind: "active",
      interactive: true,
      frosted: false,
      accentColor,
      rawSlots: subagentFold.slots,
      subagentCount: unassignedSubagents.length,
      subagentOverflowCount: subagentFold.overflowCount,
      botCount: 0,
      botOverflowCount: 0,
      isHubRoom: false,
      presence: null,
      maxCols: 3,
    });
  }

  // Duty lounge overflow placeholder (when any zone has > 6 active bots)
  const dutyLoungeSpecs: PendingRoomSpec[] = [];
  if (dutyLoungeBots.length > 0) {
    const overflowCount = dutyLoungeBots.length;
    const accentColor = resolveAvatarColor(dutyLoungeBots[0]?.avatar);
    dutyLoungeSpecs.push({
      roomId: "room:duty-lounge",
      roomKey: "zone:duty-lounge",
      groupKey: "zone:duty-lounge",
      label: `值班休息室（+${overflowCount}）`,
      zoneKind: "duty_lounge",
      roomKind: "duty_lounge",
      interactive: true,
      frosted: false,
      accentColor,
      rawSlots: [
        {
          kind: "duty_lounge_overflow",
          label: `值班休息室（+${overflowCount}）`,
          roleLabel: null,
          botId: null,
          agentId: null,
          status: null,
          avatarColor: accentColor,
          accentHex: resolveAccentHex(accentColor),
          overflowCount,
          foldedIds: dutyLoungeBots.map((bot) => bot.botId),
          interactive: true,
        },
      ],
      subagentCount: 0,
      subagentOverflowCount: 0,
      botCount: 0,
      botOverflowCount: overflowCount,
      isHubRoom: false,
      presence: null,
      maxCols: 1,
    });
  }

  // Pantry / break room for idle & paused bots
  const pantrySpecs: PendingRoomSpec[] = [];
  if (idleOrPausedBots.length > 0) {
    const visibleIdle = idleOrPausedBots.slice(0, OFFICE_MAX_VISIBLE_BOTS_PER_ZONE);
    const foldedIdle = idleOrPausedBots.slice(OFFICE_MAX_VISIBLE_BOTS_PER_ZONE);
    const accentColor = resolveAvatarColor(visibleIdle[0]?.avatar);
    const rawSlots = visibleIdle.map((bot) => makeBotDeskSlot(bot));
    if (foldedIdle.length > 0) {
      foldedBotsTotal += foldedIdle.length;
      rawSlots.push({
        kind: "duty_lounge_overflow",
        label: `茶水间折叠（+${foldedIdle.length}）`,
        roleLabel: null,
        botId: null,
        agentId: null,
        status: null,
        avatarColor: accentColor,
        accentHex: resolveAccentHex(accentColor),
        overflowCount: foldedIdle.length,
        foldedIds: foldedIdle.map((bot) => bot.botId),
        interactive: true,
      });
    }
    pantrySpecs.push({
      roomId: "room:pantry",
      roomKey: "zone:pantry",
      groupKey: "zone:pantry",
      label: "茶水间休息区",
      zoneKind: "pantry",
      roomKind: "pantry",
      interactive: true,
      frosted: false,
      accentColor,
      rawSlots,
      subagentCount: 0,
      subagentOverflowCount: 0,
      botCount: visibleIdle.length,
      botOverflowCount: foldedIdle.length,
      isHubRoom: false,
      presence: null,
      maxCols: 3,
    });
  }

  // Frosted closed-door private rooms (strict 5-field projection, merged & sanitized, non-interactive)
  const visibleRoomKeys = new Set<string>();
  for (const bot of visibleBots) {
    const botRoomKey = normalizeNonEmpty(bot.roomKey);
    if (botRoomKey) visibleRoomKeys.add(botRoomKey);
  }
  for (const spec of [...hubRoomSpecs, ...activeRoomSpecs]) {
    if (spec.roomKey) visibleRoomKeys.add(spec.roomKey);
  }

  const mergedPresenceByKey = new Map<string, OfficePresenceInput>();
  for (const item of input.roomPresence ?? []) {
    const roomKey = normalizeNonEmpty(item.roomKey);
    if (!roomKey || visibleRoomKeys.has(roomKey)) continue;
    const memberDisplayName = normalizeNonEmpty(item.memberDisplayName) ?? "Member";
    const activeCount = toSafeNonNegativeInt(item.activeCount);
    const blockedCount = toSafeNonNegativeInt(item.blockedCount);
    const hasPendingReply = Boolean(item.hasPendingReply);
    const existing = mergedPresenceByKey.get(roomKey);
    if (existing) {
      mergedPresenceByKey.set(roomKey, {
        roomKey,
        memberDisplayName:
          existing.memberDisplayName === "Member" ? memberDisplayName : existing.memberDisplayName,
        activeCount: existing.activeCount + activeCount,
        blockedCount: existing.blockedCount + blockedCount,
        hasPendingReply: existing.hasPendingReply || hasPendingReply,
      });
    } else {
      mergedPresenceByKey.set(roomKey, {
        roomKey,
        memberDisplayName,
        activeCount,
        blockedCount,
        hasPendingReply,
      });
    }
  }

  const privateRoomSpecs: PendingRoomSpec[] = [];
  const sortedPresence = Array.from(mergedPresenceByKey.values()).sort((a, b) =>
    compareLex(a.roomKey, b.roomKey),
  );
  for (const strictPresence of sortedPresence) {
    privateRoomSpecs.push({
      roomId: `room:private:${strictPresence.roomKey}`,
      roomKey: strictPresence.roomKey,
      groupKey: `private:${strictPresence.roomKey}`,
      label: strictPresence.memberDisplayName,
      zoneKind: "private_rooms",
      roomKind: "private_frosted",
      interactive: false,
      frosted: true,
      accentColor: DEFAULT_OFFICE_ACCENT_COLOR,
      rawSlots: [],
      subagentCount: 0,
      subagentOverflowCount: 0,
      botCount: 0,
      botOverflowCount: 0,
      isHubRoom: false,
      presence: strictPresence,
      maxCols: 1,
    });
  }

  // Spatial placement (fully parametric from measured room sizes)
  const placedRooms: OfficeRoomLayout[] = [];
  const corridors: OfficeCorridorRect[] = [];
  let cursorY: number = p.outerMargin;
  let maxContentRight: number = p.outerMargin + p.loungeMinWidth;

  const finalizeRoom = (
    spec: PendingRoomSpec,
    x: number,
    y: number,
    width: number,
    height: number,
    cols: number,
    doorSide: OfficeWallSide,
  ): OfficeRoomLayout => {
    const bounds: OfficeRect = { x, y, width, height };
    const material = spec.frosted ? "frosted_glass" : "aluminum_glass";
    const { partitions, doorway } = buildPartitionsAndDoorway(
      spec.roomId,
      bounds,
      doorSide,
      material,
      !spec.frosted,
    );
    const desks = spec.frosted ? [] : placeDeskSlots(spec.roomId, bounds, cols, spec.rawSlots);
    maxContentRight = Math.max(maxContentRight, x + width);
    return {
      roomId: spec.roomId,
      roomKey: spec.roomKey,
      groupKey: spec.groupKey,
      label: spec.label,
      zoneKind: spec.zoneKind,
      roomKind: spec.roomKind,
      interactive: spec.interactive,
      frosted: spec.frosted,
      accentColor: spec.accentColor,
      accentHex: resolveAccentHex(spec.accentColor),
      bounds,
      partitions,
      doorway,
      desks,
      subagentCount: spec.subagentCount,
      subagentOverflowCount: spec.subagentOverflowCount,
      botCount: spec.botCount,
      botOverflowCount: spec.botOverflowCount,
      isHubRoom: spec.isHubRoom,
      presence: spec.presence,
    };
  };

  const placeRow = (
    specs: readonly PendingRoomSpec[],
    startY: number,
    doorSide: OfficeWallSide,
  ): { bottomY: number; rowRight: number } => {
    if (specs.length === 0) return { bottomY: startY, rowRight: p.outerMargin };
    let x = p.outerMargin;
    let rowMaxH = 0;
    for (const spec of specs) {
      const sized = spec.frosted
        ? { width: p.privateRoomWidth, height: p.privateRoomHeight, cols: 1 }
        : measureRoomSize(spec.rawSlots.length, spec.maxCols);
      placedRooms.push(
        finalizeRoom(spec, x, startY, sized.width, sized.height, sized.cols, doorSide),
      );
      x += sized.width + p.roomGap;
      rowMaxH = Math.max(rowMaxH, sized.height);
    }
    return { bottomY: startY + rowMaxH, rowRight: x - p.roomGap };
  };

  const hasHubTopRow = hubRoomSpecs.length > 0;
  if (hasHubTopRow) {
    const hubRow = placeRow(hubRoomSpecs, cursorY, "bottom");
    cursorY = hubRow.bottomY;
  }

  // Main active work rows (split into balanced rows by archetype)
  if (activeRoomSpecs.length > 0) {
    if (hasHubTopRow) {
      corridors.push({
        id: "corridor:hub-main",
        x: p.outerMargin,
        y: cursorY,
        width: Math.max(p.loungeMinWidth, maxContentRight - p.outerMargin),
        height: p.corridorWidth,
        orientation: "horizontal",
      });
      cursorY += p.corridorWidth;
    }

    let rowCap = 3;
    if (archetype === "single") {
      rowCap = 1;
    } else if (archetype === "flat") {
      rowCap = Math.max(2, Math.ceil(Math.sqrt(activeRoomSpecs.length)));
    }

    const rows: PendingRoomSpec[][] = [];
    for (let i = 0; i < activeRoomSpecs.length; i += rowCap) {
      rows.push(activeRoomSpecs.slice(i, i + rowCap));
    }

    rows.forEach((rowSpecs, rowIdx) => {
      if (rowIdx > 0) {
        corridors.push({
          id: `corridor:work-${rowIdx}`,
          x: p.outerMargin,
          y: cursorY,
          width: Math.max(p.loungeMinWidth, maxContentRight - p.outerMargin),
          height: p.corridorWidth,
          orientation: "horizontal",
        });
        cursorY += p.corridorWidth;
      }
      const placed = placeRow(rowSpecs, cursorY, rowIdx === 0 && hasHubTopRow ? "top" : "bottom");
      cursorY = placed.bottomY;
    });
  }

  // Secondary lounge band: duty overflow lounge + pantry break zone
  const loungeRowSpecs = [...dutyLoungeSpecs, ...pantrySpecs];
  if (loungeRowSpecs.length > 0) {
    if (placedRooms.length > 0) {
      corridors.push({
        id: "corridor:lounge",
        x: p.outerMargin,
        y: cursorY,
        width: Math.max(p.loungeMinWidth, maxContentRight - p.outerMargin),
        height: p.corridorWidth,
        orientation: "horizontal",
      });
      cursorY += p.corridorWidth;
    }
    const placed = placeRow(loungeRowSpecs, cursorY, "top");
    cursorY = placed.bottomY;
  }

  // Frosted private rooms band (isolated, non-interactive, wrapped by row cap)
  if (privateRoomSpecs.length > 0) {
    const privateRows: PendingRoomSpec[][] = [];
    for (let i = 0; i < privateRoomSpecs.length; i += OFFICE_MAX_PRIVATE_ROOMS_PER_ROW) {
      privateRows.push(privateRoomSpecs.slice(i, i + OFFICE_MAX_PRIVATE_ROOMS_PER_ROW));
    }
    privateRows.forEach((rowSpecs, rowIdx) => {
      if (placedRooms.length > 0 || rowIdx > 0) {
        corridors.push({
          id: rowIdx === 0 ? "corridor:private" : `corridor:private-${rowIdx}`,
          x: p.outerMargin,
          y: cursorY,
          width: Math.max(p.loungeMinWidth, maxContentRight - p.outerMargin),
          height: p.corridorWidth,
          orientation: "horizontal",
        });
        cursorY += p.corridorWidth;
      }
      const placed = placeRow(rowSpecs, cursorY, "top");
      cursorY = placed.bottomY;
    });
  }

  // Center-align corridor widths to the final content span
  const finalContentWidth = Math.max(p.loungeMinWidth, maxContentRight - p.outerMargin);
  const normalizedCorridors = corridors.map((c) => ({
    ...c,
    width: Math.max(c.width, finalContentWidth),
  }));

  // Guarantee non-empty floorplate even when 0 bots and 0 private rooms exist
  const totalWidth = Math.max(
    p.outerMargin * 2 + p.loungeMinWidth,
    maxContentRight + p.outerMargin,
  );
  const totalHeight = Math.max(p.outerMargin * 2 + p.privateRoomHeight, cursorY + p.outerMargin);

  const roomById = new Map(placedRooms.map((r) => [r.roomId, r]));
  const zoneOrder: ReadonlyArray<{ kind: OfficeZoneKind; label: string }> = [
    { kind: "hub", label: "总控区" },
    { kind: "workspace", label: "办公区" },
    { kind: "duty_lounge", label: "值班休息室" },
    { kind: "pantry", label: "茶水间休息区" },
    { kind: "private_rooms", label: "闭门办公区" },
  ];
  const zones: OfficeZoneSummary[] = [];
  for (const def of zoneOrder) {
    const roomIds = placedRooms.filter((r) => r.zoneKind === def.kind).map((r) => r.roomId);
    if (roomIds.length === 0) continue;
    zones.push({
      zoneId: `zone:${def.kind}`,
      zoneKind: def.kind,
      label: def.label,
      bounds: buildZoneBounds(roomIds, roomById),
      roomIds,
      interactive: def.kind !== "private_rooms",
    });
  }

  return {
    archetype,
    archetypeResult,
    groupBy: groupByMeta,
    viewBox: {
      x: 0,
      y: 0,
      width: totalWidth,
      height: totalHeight,
      string: `0 0 ${totalWidth} ${totalHeight}`,
    },
    floor: {
      x: p.outerMargin / 2,
      y: p.outerMargin / 2,
      width: totalWidth - p.outerMargin,
      height: totalHeight - p.outerMargin,
      isoSkew: p.isoSkew,
    },
    projection: p,
    corridors: normalizedCorridors,
    zones,
    rooms: placedRooms,
    totals: {
      rooms: placedRooms.length,
      activeBots: activeBots.length,
      idleOrPausedBots: idleOrPausedBots.length,
      subagents: allSubagents.length,
      foldedSubagents: foldedSubagentsTotal,
      foldedBots: foldedBotsTotal,
      privateRooms: privateRoomSpecs.length,
    },
  };
}
