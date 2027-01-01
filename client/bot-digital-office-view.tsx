import React, { useId, useMemo, useState, useEffect } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  computeOfficeLayout,
  inferOrgArchetype,
  type BotGraphOrgArchetype,
  type BotGraphTopologyAgentSummary,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyPayload,
  type BotGraphTopologyWorkspaceGroup,
  type OfficeDeskSlot,
  type OfficeGroupBy,
  type OfficeLayoutResult,
  type OfficePartitionSegment,
  type OfficePresenceInput,
  type OfficeRect,
  type OfficeRoomLayout,
} from "../shared/contracts.js";
import {
  IDENTITY_BASE_HEX,
  resolveIdentityForeground,
  type IdentityColorName,
} from "../shared/identity-palette.js";
import {
  computeContrastRatio,
  ensureContrastColor,
  pickReadableForeground,
  withColorAlpha,
} from "./appearance.js";
import type { BotGraphSelection } from "./bot-graph-detail-drawer.js";
import {
  buildTopologyNodeToBotResolver,
  computeHistoryCountsByBot,
  computeLiveBotCornerBadges,
  filterLiveWorkspaces,
  formatOutgoingSummaryLabel,
  isSilentIdleBot,
  resolveOutgoingSummaryKind,
  sanitizeLiveText,
} from "./bot-graph-live-model.js";
import {
  translateCount,
  useTeamCollabTranslation,
  type TeamCollabTranslateFn,
} from "./messages.js";

const ISO_KX = 0.64;
const ISO_KY = 0.32;
const ISO_WALL_HEIGHT = 44;
const ISO_GLASS_SOLID_RATIO = 0.38;
const ISO_FROSTED_WALL_HEIGHT = 46;
const ISO_SLAB_DEPTH = 14;
const ISO_PAD_X = 68;
const ISO_PAD_TOP = 64;
const ISO_PAD_BOTTOM = 56;
const OVERLAY_GAP = 4;

const BARE_OFFICE_ID_RE = /^(?:wks|bot|srv|thr|ag|mem)[-_][0-9a-zA-Z_-]{3,}$/i;

export interface BotDigitalOfficeViewProps {
  topology: BotGraphTopologyPayload;
  selectedKey: string | null;
  containerWidth: number;
  compact?: boolean;
  theme: PluginHostProps["theme"];
  initialGroupBy?: OfficeGroupBy;
  onSelect(selection: BotGraphSelection): void;
  onOpenBotSchedules?(bot: BotGraphTopologyBotNode): void;
  onOpenBotBlockedTasks?(bot: BotGraphTopologyBotNode): void;
  onGroupByChange?(next: OfficeGroupBy): void;
}

interface IsoPalette {
  readonly isDark: boolean;
  readonly ink: string;
  readonly inkSoft: string;
  readonly stageBg: string;
  readonly slabTop: string;
  readonly slabLeft: string;
  readonly slabRight: string;
  readonly slabGrid: string;
  readonly corridorTop: string;
  readonly corridorStripe: string;
  readonly hubFloor: string;
  readonly pantryFloor: string;
  readonly loungeFloor: string;
  readonly activeFloorBase: string;
  readonly frostedFloor: string;
  readonly frostedPane: string;
  readonly frostedFrame: string;
  readonly frostedDash: string;
  readonly frostedHatch: string;
  readonly wallBase: string;
  readonly wallBaseFrosted: string;
  readonly glassPane: string;
  readonly glassMullion: string;
  readonly glassRail: string;
  readonly doorThreshold: string;
  readonly signBg: string;
  readonly signBgOpaque: string;
  readonly signBorder: string;
  readonly signTitle: string;
  readonly signSub: string;
  readonly deskTop: string;
  readonly deskLeft: string;
  readonly deskRight: string;
  readonly deskExecTop: string;
  readonly deskExecLeft: string;
  readonly deskExecRight: string;
  readonly monitorFrame: string;
  readonly monitorBase: string;
  readonly shadow: string;
  readonly sofaTop: string;
  readonly sofaSide: string;
  readonly sofaDark: string;
  readonly plantLeaf: string;
  readonly plantHighlight: string;
  readonly plantPot: string;
  readonly rackTop: string;
  readonly rackLeft: string;
  readonly rackRight: string;
  readonly shelfTop: string;
  readonly shelfLeft: string;
  readonly shelfRight: string;
}

interface OverlayBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface OverlayItem {
  readonly key: string;
  readonly priority: number;
  readonly element: (box: OverlayBox) => React.ReactElement;
  readonly baseX: number;
  readonly baseY: number;
  readonly width: number;
  readonly height: number;
  readonly fixed?: boolean;
  readonly candidateOffsets?: readonly (readonly [number, number])[];
}

function isDarkTheme(theme: PluginHostProps["theme"]): boolean {
  const ratio = computeContrastRatio(theme.colors.surface0, "#000000");
  return ratio !== null && ratio < 4.5;
}

function buildIsoPalette(theme: PluginHostProps["theme"]): IsoPalette {
  const dark = isDarkTheme(theme);
  if (dark) {
    return {
      isDark: true,
      ink: "#0f172a",
      inkSoft: "rgba(148, 163, 184, 0.42)",
      stageBg: theme.colors.surface0,
      slabTop: "#1f2937",
      slabLeft: "#111827",
      slabRight: "#172030",
      slabGrid: "rgba(148, 163, 184, 0.09)",
      corridorTop: "#273244",
      corridorStripe: "rgba(148, 163, 184, 0.18)",
      hubFloor: "#332a20",
      pantryFloor: "#1f3028",
      loungeFloor: "#242c38",
      activeFloorBase: "#202a3a",
      frostedFloor: "#273242",
      frostedPane: "rgba(186, 204, 224, 0.36)",
      frostedFrame: "#94a3b8",
      frostedDash: "#cbd5e1",
      frostedHatch: "rgba(226, 232, 240, 0.24)",
      wallBase: "#374151",
      wallBaseFrosted: "#414f62",
      glassPane: "rgba(125, 175, 220, 0.22)",
      glassMullion: "#64748b",
      glassRail: "#94a3b8",
      doorThreshold: "rgba(148, 163, 184, 0.45)",
      signBg: "rgba(15, 23, 42, 0.94)",
      signBgOpaque: "#0f172a",
      signBorder: "rgba(148, 163, 184, 0.42)",
      signTitle: "#f1f5f9",
      signSub: "#cbd5e1",
      deskTop: "#52493f",
      deskLeft: "#3a332c",
      deskRight: "#453d34",
      deskExecTop: "#6b5039",
      deskExecLeft: "#4d3827",
      deskExecRight: "#5c4430",
      monitorFrame: "#475569",
      monitorBase: "#64748b",
      shadow: "rgba(2, 6, 23, 0.42)",
      sofaTop: "#4b6fa8",
      sofaSide: "#33517f",
      sofaDark: "#263d61",
      plantLeaf: "#3d7a47",
      plantHighlight: "#529b5e",
      plantPot: "#8c5b3b",
      rackTop: "#475569",
      rackLeft: "#1e293b",
      rackRight: "#334155",
      shelfTop: "#4f647d",
      shelfLeft: "#364659",
      shelfRight: "#42556b",
    };
  }
  return {
    isDark: false,
    ink: "#334155",
    inkSoft: "rgba(71, 85, 105, 0.28)",
    stageBg: theme.colors.surface0,
    slabTop: "#e6ecf3",
    slabLeft: "#c7d2df",
    slabRight: "#d5dee9",
    slabGrid: "rgba(100, 116, 139, 0.14)",
    corridorTop: "#f5f7fa",
    corridorStripe: "rgba(148, 163, 184, 0.28)",
    hubFloor: "#efe4d2",
    pantryFloor: "#dff0e4",
    loungeFloor: "#e7ecf3",
    activeFloorBase: "#edf2f7",
    frostedFloor: "#e8edf3",
    frostedPane: "rgba(226, 236, 246, 0.76)",
    frostedFrame: "#64748b",
    frostedDash: "#475569",
    frostedHatch: "rgba(100, 116, 139, 0.2)",
    wallBase: "#d9d2c5",
    wallBaseFrosted: "#cfd7e2",
    glassPane: "rgba(173, 206, 234, 0.42)",
    glassMullion: "#6b7f96",
    glassRail: "#7f92a6",
    doorThreshold: "rgba(71, 85, 105, 0.35)",
    signBg: theme.colors.surface1,
    signBgOpaque: theme.colors.surface1,
    signBorder: "rgba(100, 116, 139, 0.38)",
    signTitle: "#0f172a",
    signSub: "#334155",
    deskTop: "#e9dec9",
    deskLeft: "#cbbba0",
    deskRight: "#d9cab0",
    deskExecTop: "#caa57d",
    deskExecLeft: "#9c7852",
    deskExecRight: "#b38d65",
    monitorFrame: "#cbd5e1",
    monitorBase: "#94a3b8",
    shadow: "rgba(30, 41, 59, 0.14)",
    sofaTop: "#5b89cc",
    sofaSide: "#3e68a6",
    sofaDark: "#32568c",
    plantLeaf: "#4d9150",
    plantHighlight: "#67ad62",
    plantPot: "#b5774d",
    rackTop: "#546172",
    rackLeft: "#374251",
    rackRight: "#455162",
    shelfTop: "#89add1",
    shelfLeft: "#6186ad",
    shelfRight: "#7399c0",
  };
}

function sanitizeOfficeLabel(raw: string | null | undefined, fallback: string): string {
  const base = sanitizeLiveText(raw);
  if (!base) return fallback;
  if (BARE_OFFICE_ID_RE.test(base)) return fallback;
  return base;
}

function estimateTextWidth(text: string, size: number = 10): number {
  const chars = Array.from(text);
  let width = 0;
  chars.forEach((ch) => {
    const code = ch.charCodeAt(0);
    width += code > 127 ? size * 1.06 : size * 0.6;
  });
  return width;
}

function truncateLabel(text: string, maxUnits: number): string {
  const chars = Array.from(text);
  let used = 0;
  let cut = chars.length;
  chars.forEach((ch, idx) => {
    const step = ch.charCodeAt(0) > 127 ? 2 : 1;
    if (cut === chars.length && used + step > maxUnits) {
      cut = idx;
    }
    used += step;
  });
  if (cut >= chars.length) return text;
  return `${chars.slice(0, Math.max(1, cut - 1)).join("")}…`;
}

function wrapTextToLines(text: string, maxLineWidth: number, fontSize: number = 10): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (estimateTextWidth(clean, fontSize) <= maxLineWidth) {
    return [clean];
  }
  const hasSpaces = clean.includes(" ");
  if (hasSpaces) {
    const words = clean.split(/\s+/);
    const lines: string[] = [];
    let current = "";
    words.forEach((word) => {
      const next = current ? `${current} ${word}` : word;
      if (current && estimateTextWidth(next, fontSize) > maxLineWidth) {
        lines.push(current);
        current = word;
      } else {
        current = next;
      }
    });
    if (current) lines.push(current);
    return lines.slice(0, 2);
  }
  const chars = Array.from(clean);
  const lines: string[] = [];
  let current = "";
  chars.forEach((ch) => {
    const next = current + ch;
    if (current && estimateTextWidth(next, fontSize) > maxLineWidth) {
      lines.push(current);
      current = ch;
    } else {
      current = next;
    }
  });
  if (current) lines.push(current);
  return lines.slice(0, 2);
}

function boxesOverlap(a: OverlayBox, b: OverlayBox, gap: number = OVERLAY_GAP): boolean {
  return (
    a.x < b.x + b.width + gap &&
    a.x + a.width + gap > b.x &&
    a.y < b.y + b.height + gap &&
    a.y + a.height + gap > b.y
  );
}

function overlapArea(a: OverlayBox, b: OverlayBox): number {
  const ox = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const oy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return ox * oy;
}

const DEFAULT_NUDGE_OFFSETS: readonly (readonly [number, number])[] = [
  [0, 0],
  [0, -18],
  [0, 18],
  [-24, 0],
  [24, 0],
  [0, -36],
  [0, 36],
  [-48, -18],
  [48, -18],
  [-48, 18],
  [48, 18],
  [-72, 0],
  [72, 0],
  [0, -56],
  [0, 56],
  [-96, -24],
  [96, -24],
  [-96, 24],
  [96, 24],
  [0, -80],
  [0, 80],
  [-128, -32],
  [128, -32],
  [-128, 32],
  [128, 32],
];

function placeOverlayItems(items: readonly OverlayItem[]): Map<string, OverlayBox> {
  const placed = new Map<string, OverlayBox>();
  const placedList: OverlayBox[] = [];
  const ordered = [...items].sort((a, b) => a.priority - b.priority);

  ordered.forEach((item) => {
    const baseBox: OverlayBox = {
      x: item.baseX,
      y: item.baseY,
      width: item.width,
      height: item.height,
    };
    if (item.fixed) {
      placed.set(item.key, baseBox);
      placedList.push(baseBox);
      return;
    }
    const offsets = item.candidateOffsets ?? DEFAULT_NUDGE_OFFSETS;
    let bestBox = baseBox;
    let bestScore = Number.POSITIVE_INFINITY;
    offsets.forEach(([dx, dy]) => {
      if (bestScore === 0) return;
      const candidate: OverlayBox = {
        x: item.baseX + dx,
        y: item.baseY + dy,
        width: item.width,
        height: item.height,
      };
      const hit = placedList.some((other) => boxesOverlap(candidate, other));
      if (!hit) {
        bestBox = candidate;
        bestScore = 0;
        return;
      }
      let score = 0;
      placedList.forEach((other) => {
        score += overlapArea(candidate, other);
      });
      if (score < bestScore) {
        bestScore = score;
        bestBox = candidate;
      }
    });
    placed.set(item.key, bestBox);
    placedList.push(bestBox);
  });

  return placed;
}

function resolveRoomDisplayTitle(
  room: OfficeRoomLayout,
  archetype: BotGraphOrgArchetype,
  t: TeamCollabTranslateFn,
): string {
  if (room.frosted || room.roomKind === "private_frosted") {
    return t("botGraph.officeRoomPrivate");
  }
  if (room.roomKind === "pantry") {
    return t("botGraph.officeRoomPantry");
  }
  if (room.roomKind === "duty_lounge") {
    return t("botGraph.officeRoomDutyLounge");
  }
  if (room.groupKey === "workspace:active-agents") {
    return t("botGraph.officeRoomActiveAgents");
  }
  if (room.groupKey === "member:general") {
    return t("botGraph.officeRoomGeneralWorkspace");
  }
  if (room.isHubRoom) {
    const baseLabel = sanitizeOfficeLabel(room.label, "");
    const title =
      archetype === "single" ? t("botGraph.officeRoomOwner") : t("botGraph.officeRoomControlDesk");
    return baseLabel ? `${title} · ${baseLabel}` : title;
  }
  if (archetype === "single" && room.roomKind === "active") {
    return t("botGraph.officeRoomOwner");
  }
  return sanitizeOfficeLabel(room.label, t("botGraph.liveFallbackWorkspace"));
}

function resolveRoomSubtitle(room: OfficeRoomLayout, t: TeamCollabTranslateFn): string {
  if (room.frosted || room.roomKind === "private_frosted") {
    return t("botGraph.officeRoomPrivateSubtitle");
  }
  if (room.roomKind === "pantry") {
    return translateCount(
      t,
      room.botCount,
      "botGraph.officeRoomMembersCountOne",
      "botGraph.officeRoomMembersCount",
    );
  }
  if (room.roomKind === "duty_lounge") {
    return translateCount(
      t,
      room.botOverflowCount,
      "botGraph.officeRoomDutyLoungeFoldedOne",
      "botGraph.officeRoomDutyLoungeFolded",
    );
  }
  const parts: string[] = [];
  if (room.botCount > 0) {
    parts.push(
      translateCount(
        t,
        room.botCount,
        "botGraph.officeRoomMembersCountOne",
        "botGraph.officeRoomMembersCount",
      ),
    );
  }
  if (room.subagentCount > 0) {
    if (room.subagentOverflowCount > 0) {
      parts.push(
        t("botGraph.officeRoomSubagentsFolded", {
          count: room.subagentCount,
          overflow: room.subagentOverflowCount,
        }),
      );
    } else {
      parts.push(
        translateCount(
          t,
          room.subagentCount,
          "botGraph.officeRoomSubagentsCountOne",
          "botGraph.officeRoomSubagentsCount",
        ),
      );
    }
  }
  return parts.join(" · ");
}

function resolveStrictPresenceFields(presence: OfficePresenceInput | null): {
  memberDisplayName: string;
  activeCount: number;
  blockedCount: number;
  hasPendingReply: boolean;
} {
  if (!presence) {
    return {
      memberDisplayName: "",
      activeCount: 0,
      blockedCount: 0,
      hasPendingReply: false,
    };
  }
  // Strictly extract ONLY the 4 displayed privacy fields (roomKey stays internal for layout keying).
  return {
    memberDisplayName: sanitizeOfficeLabel(presence.memberDisplayName, ""),
    activeCount:
      typeof presence.activeCount === "number" && Number.isFinite(presence.activeCount)
        ? Math.max(0, Math.floor(presence.activeCount))
        : 0,
    blockedCount:
      typeof presence.blockedCount === "number" && Number.isFinite(presence.blockedCount)
        ? Math.max(0, Math.floor(presence.blockedCount))
        : 0,
    hasPendingReply: Boolean(presence.hasPendingReply),
  };
}

function resolveStatusLabel(status: string | null | undefined, t: TeamCollabTranslateFn): string {
  const normalized = (status ?? "idle").trim().toLowerCase();
  if (normalized === "waiting_permission") {
    return t("botGraph.officeStatusWaitingPermission");
  }
  if (normalized === "blocked" || normalized === "error") {
    return t("botGraph.officeStatusBlocked");
  }
  if (normalized === "needs_input") return t("botGraph.officeStatusPending");
  if (normalized === "delegation_waiting") {
    return t("botGraph.officeStatusDelegationWaiting");
  }
  if (normalized === "unread") return t("botGraph.officeStatusUnread");
  if (normalized === "running") return t("botGraph.officeStatusRunning");
  if (normalized === "paused") return t("botGraph.officeStatusPaused");
  return t("botGraph.officeStatusIdle");
}

function resolveDeskStatusTone(
  status: string | null | undefined,
): "waiting_permission" | "blocked" | "pending" | "running" | "idle" {
  const normalized = (status ?? "idle").trim().toLowerCase();
  if (normalized === "waiting_permission") {
    return "waiting_permission";
  }
  if (normalized === "blocked" || normalized === "error" || normalized === "failed") {
    return "blocked";
  }
  if (normalized === "needs_input") return "pending";
  if (normalized === "running") return "running";
  return "idle";
}

function getArchetypeLabel(archetype: BotGraphOrgArchetype, t: TeamCollabTranslateFn): string {
  if (archetype === "single") return t("botGraph.archetypeSingle");
  if (archetype === "flat") return t("botGraph.archetypeFlat");
  if (archetype === "hybrid") return t("botGraph.archetypeHybrid");
  return t("botGraph.archetypeHubSpoke");
}

function getGroupByLabel(dim: OfficeGroupBy, t: TeamCollabTranslateFn): string {
  if (dim === "member") return t("botGraph.officeGroupByMember");
  if (dim === "host") return t("botGraph.officeGroupByHost");
  return t("botGraph.officeGroupByTeam");
}

function resolveAccentHex(
  color: IdentityColorName | null,
  isDark: boolean,
  fallback: string,
): string {
  if (!color) return fallback;
  return resolveIdentityForeground(color, isDark) || IDENTITY_BASE_HEX[color] || fallback;
}

function buildIsoProjector(floor: OfficeRect) {
  const originX = floor.x;
  const originY = floor.y;
  const project = (x: number, y: number, z: number = 0): readonly [number, number] => {
    const dx = x - originX;
    const dy = y - originY;
    return [(dx - dy) * ISO_KX, (dx + dy) * ISO_KY - z];
  };
  const points = (list: readonly (readonly [number, number])[]): string =>
    list.map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`).join(" ");

  const c0 = project(floor.x, floor.y, 0);
  const c1 = project(floor.x + floor.width, floor.y, 0);
  const c2 = project(floor.x + floor.width, floor.y + floor.height, 0);
  const c3 = project(floor.x, floor.y + floor.height, 0);

  const minX = Math.min(c0[0], c1[0], c2[0], c3[0]) - ISO_PAD_X;
  const maxX = Math.max(c0[0], c1[0], c2[0], c3[0]) + ISO_PAD_X;
  const minY = Math.min(c0[1], c1[1], c2[1], c3[1]) - ISO_PAD_TOP;
  const maxY = Math.max(c0[1], c1[1], c2[1], c3[1]) + ISO_PAD_BOTTOM + ISO_SLAB_DEPTH;

  return {
    project,
    points,
    viewBox: {
      x: minX,
      y: minY,
      width: Math.max(320, maxX - minX),
      height: Math.max(220, maxY - minY),
    },
  };
}

function renderIsoBox(
  key: string,
  iso: ReturnType<typeof buildIsoProjector>,
  x: number,
  y: number,
  z: number,
  w: number,
  d: number,
  h: number,
  topFill: string,
  leftFill: string,
  rightFill: string,
  stroke: string,
  strokeWidth: number = 0.9,
  opacity: number = 1,
): React.ReactElement {
  const p010 = iso.project(x, y + d, z);
  const p110 = iso.project(x + w, y + d, z);
  const p100 = iso.project(x + w, y, z);
  const p001 = iso.project(x, y, z + h);
  const p101 = iso.project(x + w, y, z + h);
  const p111 = iso.project(x + w, y + d, z + h);
  const p011 = iso.project(x, y + d, z + h);

  return React.createElement(
    "g",
    { key, opacity },
    React.createElement("polygon", {
      points: iso.points([p010, p110, p111, p011]),
      fill: leftFill,
      stroke,
      strokeWidth,
      strokeLinejoin: "round",
    }),
    React.createElement("polygon", {
      points: iso.points([p100, p110, p111, p101]),
      fill: rightFill,
      stroke,
      strokeWidth,
      strokeLinejoin: "round",
    }),
    React.createElement("polygon", {
      points: iso.points([p001, p101, p111, p011]),
      fill: topFill,
      stroke,
      strokeWidth,
      strokeLinejoin: "round",
    }),
  );
}

function renderPartitionWall(
  seg: OfficePartitionSegment,
  iso: ReturnType<typeof buildIsoProjector>,
  palette: IsoPalette,
  accentHex: string,
  frontFacing: boolean,
  hatchPatternId: string,
): React.ReactElement {
  const isFrosted = seg.material === "frosted_glass";
  const wallH = isFrosted ? ISO_FROSTED_WALL_HEIGHT : ISO_WALL_HEIGHT;
  const solidH = wallH * (isFrosted ? 0.24 : ISO_GLASS_SOLID_RATIO);
  const b1 = iso.project(seg.x1, seg.y1, 0);
  const b2 = iso.project(seg.x2, seg.y2, 0);
  const m1 = iso.project(seg.x1, seg.y1, solidH);
  const m2 = iso.project(seg.x2, seg.y2, solidH);
  const t1 = iso.project(seg.x1, seg.y1, wallH);
  const t2 = iso.project(seg.x2, seg.y2, wallH);

  const length = Math.hypot(seg.x2 - seg.x1, seg.y2 - seg.y1);
  const mullionCount = Math.max(0, Math.floor(length / 72) - 1);
  const mullions: React.ReactElement[] = [];
  Array.from({ length: mullionCount }).forEach((_, idx) => {
    const f = (idx + 1) / (mullionCount + 1);
    const mx = seg.x1 + (seg.x2 - seg.x1) * f;
    const my = seg.y1 + (seg.y2 - seg.y1) * f;
    const pA = iso.project(mx, my, solidH);
    const pB = iso.project(mx, my, wallH);
    mullions.push(
      React.createElement("line", {
        key: `${seg.id}:m:${idx}`,
        x1: pA[0],
        y1: pA[1],
        x2: pB[0],
        y2: pB[1],
        stroke: isFrosted ? palette.frostedFrame : palette.glassMullion,
        strokeWidth: 1.15,
        opacity: frontFacing ? 0.6 : 0.85,
      }),
    );
  });

  let paneOpacity = 0.78;
  if (frontFacing) {
    paneOpacity = isFrosted ? 0.78 : 0.42;
  } else if (isFrosted) {
    paneOpacity = 0.92;
  }
  const baseFill = isFrosted ? palette.wallBaseFrosted : palette.wallBase;
  const glassFill = isFrosted ? `url(#${hatchPatternId})` : palette.glassPane;

  return React.createElement(
    "g",
    {
      key: seg.id,
      opacity: paneOpacity,
      style: { pointerEvents: "none" },
    },
    React.createElement("polygon", {
      points: iso.points([b1, b2, m2, m1]),
      fill: baseFill,
      stroke: isFrosted ? palette.frostedDash : palette.inkSoft,
      strokeWidth: 0.95,
      strokeLinejoin: "round",
    }),
    React.createElement("polygon", {
      points: iso.points([m1, m2, t2, t1]),
      fill: glassFill,
      stroke: isFrosted ? palette.frostedDash : palette.glassMullion,
      strokeWidth: isFrosted ? 1.05 : 0.9,
      strokeLinejoin: "round",
    }),
    ...mullions,
    React.createElement("line", {
      x1: t1[0],
      y1: t1[1],
      x2: t2[0],
      y2: t2[1],
      stroke: isFrosted ? palette.frostedDash : palette.glassRail,
      strokeWidth: frontFacing ? 2 : 2.5,
      strokeLinecap: "round",
    }),
    !isFrosted
      ? React.createElement("line", {
          x1: m1[0],
          y1: m1[1],
          x2: m2[0],
          y2: m2[1],
          stroke: accentHex,
          strokeWidth: 1.1,
          opacity: frontFacing ? 0.3 : 0.55,
        })
      : null,
  );
}

function renderDoorway(
  room: OfficeRoomLayout,
  iso: ReturnType<typeof buildIsoProjector>,
  palette: IsoPalette,
  accentHex: string,
  hatchPatternId: string,
): React.ReactElement {
  const dw = room.doorway;
  const horizontal = dw.side === "top" || dw.side === "bottom";
  const x1 = dw.x;
  const y1 = dw.y;
  const x2 = horizontal ? dw.x + dw.width : dw.x;
  const y2 = horizontal ? dw.y : dw.y + dw.width;

  if (!dw.open) {
    // Closed frosted door leaf + frame + handle
    const doorH = ISO_FROSTED_WALL_HEIGHT * 0.86;
    const b1 = iso.project(x1, y1, 0);
    const b2 = iso.project(x2, y2, 0);
    const t1 = iso.project(x1, y1, doorH);
    const t2 = iso.project(x2, y2, doorH);
    const hx = (x1 + x2) * 0.5 + (horizontal ? dw.width * 0.2 : 0);
    const hy = (y1 + y2) * 0.5 + (horizontal ? 0 : dw.width * 0.2);
    const [handleX, handleY] = iso.project(hx, hy, doorH * 0.48);

    return React.createElement(
      "g",
      {
        key: `${room.roomId}:door-closed`,
        "data-testid": `office-door-closed-${room.roomKey}`,
        "aria-disabled": "true",
        style: { pointerEvents: "none" },
      },
      React.createElement("polygon", {
        points: iso.points([b1, b2, t2, t1]),
        fill: `url(#${hatchPatternId})`,
        stroke: palette.frostedDash,
        strokeWidth: 1.5,
        strokeLinejoin: "round",
      }),
      React.createElement("line", {
        x1: t1[0],
        y1: t1[1],
        x2: t2[0],
        y2: t2[1],
        stroke: palette.frostedDash,
        strokeWidth: 2.2,
      }),
      React.createElement("circle", {
        cx: handleX,
        cy: handleY,
        r: 2.2,
        fill: palette.frostedDash,
      }),
    );
  }

  // Open doorway threshold strip on floor (symmetrically centered on horizontal or vertical edge)
  const depth = 6;
  const half = depth * 0.5;
  const p0 = iso.project(horizontal ? x1 : x1 - half, horizontal ? y1 - half : y1, 0.7);
  const p1 = iso.project(horizontal ? x2 : x2 - half, horizontal ? y2 - half : y2, 0.7);
  const p2 = iso.project(horizontal ? x2 : x2 + half, horizontal ? y2 + half : y2, 0.7);
  const p3 = iso.project(horizontal ? x1 : x1 + half, horizontal ? y1 + half : y1, 0.7);
  return React.createElement("polygon", {
    key: `${room.roomId}:door-open`,
    "data-testid": `office-door-open-${room.roomId}`,
    points: iso.points([p0, p1, p2, p3]),
    fill: withColorAlpha(accentHex, palette.isDark ? 0.3 : 0.18),
    stroke: palette.doorThreshold,
    strokeWidth: 0.75,
    style: { pointerEvents: "none" },
  });
}

function renderPottedPlant(
  key: string,
  iso: ReturnType<typeof buildIsoProjector>,
  palette: IsoPalette,
  x: number,
  y: number,
): React.ReactElement {
  const [sx, sy] = iso.project(x, y, 0);
  return React.createElement(
    "g",
    { key, style: { pointerEvents: "none" } },
    React.createElement("ellipse", {
      cx: sx,
      cy: sy + 1.5,
      rx: 7.5,
      ry: 3.6,
      fill: palette.shadow,
    }),
    React.createElement("polygon", {
      points: `${sx - 5.5},${sy - 8} ${sx + 5.5},${sy - 8} ${sx + 4},${sy + 1} ${sx - 4},${sy + 1}`,
      fill: palette.plantPot,
      stroke: palette.ink,
      strokeWidth: 0.85,
    }),
    React.createElement("rect", {
      x: sx - 1.2,
      y: sy - 16,
      width: 2.4,
      height: 8.5,
      fill: palette.plantPot,
    }),
    React.createElement("circle", {
      cx: sx,
      cy: sy - 20,
      r: 8.5,
      fill: palette.plantLeaf,
      stroke: palette.ink,
      strokeWidth: 0.9,
    }),
    React.createElement("circle", {
      cx: sx - 2.6,
      cy: sy - 22.5,
      r: 4.5,
      fill: palette.plantHighlight,
    }),
  );
}

function renderRoomFurniture(
  room: OfficeRoomLayout,
  iso: ReturnType<typeof buildIsoProjector>,
  palette: IsoPalette,
  theme: PluginHostProps["theme"],
): React.ReactElement | null {
  if (room.frosted || room.roomKind === "private_frosted") {
    return null;
  }
  const b = room.bounds;
  const props: React.ReactElement[] = [];

  if (room.roomKind === "hub") {
    props.push(
      renderIsoBox(
        `${room.roomId}:shelf`,
        iso,
        b.x + 8,
        b.y + 8,
        0,
        24,
        14,
        30,
        palette.shelfTop,
        palette.shelfLeft,
        palette.shelfRight,
        palette.ink,
        0.75,
      ),
    );
    props.push(
      renderPottedPlant(`${room.roomId}:plant`, iso, palette, b.x + b.width - 14, b.y + 18),
    );
    const wb1 = iso.project(b.x + b.width * 0.34, b.y + 2, 16);
    const wb2 = iso.project(b.x + b.width * 0.72, b.y + 2, 16);
    const wb3 = iso.project(b.x + b.width * 0.72, b.y + 2, 33);
    const wb4 = iso.project(b.x + b.width * 0.34, b.y + 2, 33);
    props.push(
      React.createElement("polygon", {
        key: `${room.roomId}:whiteboard`,
        points: iso.points([wb1, wb2, wb3, wb4]),
        fill: palette.isDark ? theme.colors.surface2 : theme.colors.surface1,
        stroke: palette.glassMullion,
        strokeWidth: 1,
      }),
    );
  } else if (room.roomKind === "pantry") {
    props.push(
      renderIsoBox(
        `${room.roomId}:sofa-base`,
        iso,
        b.x + 12,
        b.y + 12,
        0,
        42,
        16,
        9,
        palette.sofaTop,
        palette.sofaSide,
        palette.sofaDark,
        palette.ink,
        0.75,
      ),
    );
    props.push(
      renderIsoBox(
        `${room.roomId}:sofa-back`,
        iso,
        b.x + 12,
        b.y + 12,
        9,
        42,
        5,
        9,
        palette.sofaTop,
        palette.sofaSide,
        palette.sofaDark,
        palette.ink,
        0.7,
      ),
    );
    props.push(
      renderIsoBox(
        `${room.roomId}:espresso`,
        iso,
        b.x + b.width - 42,
        b.y + 12,
        0,
        28,
        14,
        16,
        palette.deskTop,
        palette.deskLeft,
        palette.deskRight,
        palette.ink,
        0.7,
      ),
    );
    props.push(
      renderPottedPlant(
        `${room.roomId}:plant`,
        iso,
        palette,
        b.x + b.width - 14,
        b.y + b.height - 16,
      ),
    );
  } else if (room.roomKind === "duty_lounge") {
    props.push(
      renderIsoBox(
        `${room.roomId}:bench`,
        iso,
        b.x + b.width - 48,
        b.y + 10,
        0,
        34,
        14,
        10,
        palette.sofaTop,
        palette.sofaSide,
        palette.sofaDark,
        palette.ink,
        0.7,
        0.82,
      ),
    );
    props.push(renderPottedPlant(`${room.roomId}:plant`, iso, palette, b.x + 14, b.y + 20));
  } else {
    props.push(
      renderPottedPlant(`${room.roomId}:plant`, iso, palette, b.x + b.width - 13, b.y + 17),
    );
    if (room.subagentCount > 0) {
      props.push(
        renderIsoBox(
          `${room.roomId}:rack`,
          iso,
          b.x + b.width - 28,
          b.y + b.height - 26,
          0,
          18,
          14,
          28,
          palette.rackTop,
          palette.rackLeft,
          palette.rackRight,
          palette.ink,
          0.75,
        ),
      );
      const [ledX, ledY] = iso.project(b.x + b.width - 22, b.y + b.height - 12, 18);
      props.push(
        React.createElement("circle", {
          key: `${room.roomId}:rack-led`,
          cx: ledX,
          cy: ledY,
          r: 1.9,
          fill: theme.colors.statusSuccess,
        }),
      );
    }
  }

  return React.createElement(
    "g",
    { key: `${room.roomId}:furniture`, style: { pointerEvents: "none" } },
    ...props,
  );
}

function OfficeIsometricSvg({
  layout,
  resolvedArchetype,
  topology,
  botById,
  agentById,
  historyCountsByBot,
  selectedKey,
  theme,
  t,
  onSelectBot,
  onSelectAgent,
  onSelectOverflow,
  onOpenBotSchedules,
  onOpenBotBlockedTasks,
}: {
  layout: OfficeLayoutResult;
  resolvedArchetype: BotGraphOrgArchetype;
  topology: BotGraphTopologyPayload;
  botById: ReadonlyMap<string, BotGraphTopologyBotNode>;
  agentById: ReadonlyMap<string, BotGraphTopologyAgentSummary>;
  historyCountsByBot: ReadonlyMap<string, number>;
  selectedKey: string | null;
  theme: PluginHostProps["theme"];
  t: TeamCollabTranslateFn;
  onSelectBot(bot: BotGraphTopologyBotNode): void;
  onSelectAgent(agent: BotGraphTopologyAgentSummary): void;
  onSelectOverflow(slot: OfficeDeskSlot): void;
  onOpenBotSchedules?(bot: BotGraphTopologyBotNode): void;
  onOpenBotBlockedTasks?(bot: BotGraphTopologyBotNode): void;
}): React.ReactElement {
  const rawPatternId = useId();
  const hatchPatternId = `office-hatch-${rawPatternId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const palette = useMemo(() => buildIsoPalette(theme), [theme]);
  const iso = useMemo(() => buildIsoProjector(layout.floor), [layout.floor]);

  const f = layout.floor;
  const slabTop = [
    iso.project(f.x, f.y, 0),
    iso.project(f.x + f.width, f.y, 0),
    iso.project(f.x + f.width, f.y + f.height, 0),
    iso.project(f.x, f.y + f.height, 0),
  ];
  const slabLeft = [
    iso.project(f.x, f.y + f.height, 0),
    iso.project(f.x + f.width, f.y + f.height, 0),
    iso.project(f.x + f.width, f.y + f.height, -ISO_SLAB_DEPTH),
    iso.project(f.x, f.y + f.height, -ISO_SLAB_DEPTH),
  ];
  const slabRight = [
    iso.project(f.x + f.width, f.y, 0),
    iso.project(f.x + f.width, f.y + f.height, 0),
    iso.project(f.x + f.width, f.y + f.height, -ISO_SLAB_DEPTH),
    iso.project(f.x + f.width, f.y, -ISO_SLAB_DEPTH),
  ];

  // Subtle floor grid derived parametrically from floor dimensions
  const gridStep = 64;
  const gridCols = Math.max(2, Math.floor(f.width / gridStep));
  const gridRows = Math.max(2, Math.floor(f.height / gridStep));
  const gridLines: React.ReactElement[] = [];
  Array.from({ length: gridCols - 1 }).forEach((_, i) => {
    const gx = f.x + (i + 1) * (f.width / gridCols);
    const p1 = iso.project(gx, f.y, 0);
    const p2 = iso.project(gx, f.y + f.height, 0);
    gridLines.push(
      React.createElement("line", {
        key: `gx:${i}`,
        x1: p1[0],
        y1: p1[1],
        x2: p2[0],
        y2: p2[1],
        stroke: palette.slabGrid,
        strokeWidth: 0.75,
      }),
    );
  });
  Array.from({ length: gridRows - 1 }).forEach((_, i) => {
    const gy = f.y + (i + 1) * (f.height / gridRows);
    const p1 = iso.project(f.x, gy, 0);
    const p2 = iso.project(f.x + f.width, gy, 0);
    gridLines.push(
      React.createElement("line", {
        key: `gy:${i}`,
        x1: p1[0],
        y1: p1[1],
        x2: p2[0],
        y2: p2[1],
        stroke: palette.slabGrid,
        strokeWidth: 0.75,
      }),
    );
  });

  // Sort rooms back-to-front by isometric depth (x + y)
  const sortedRooms = [...layout.rooms].sort(
    (a, b) => a.bounds.x + a.bounds.y - (b.bounds.x + b.bounds.y),
  );

  // Collect ALL labels, badges, room signs, and frosted privacy cards into a single top-level overlay
  const overlayItems: OverlayItem[] = [];

  const renderDeskGeometryAndCollectOverlay = (
    room: OfficeRoomLayout,
    slot: OfficeDeskSlot,
  ): React.ReactElement => {
    const isSelected = Boolean(
      selectedKey &&
      ((slot.botId && selectedKey === `bot:${slot.botId}`) ||
        (slot.agentId && selectedKey === `agent:${slot.agentId}`)),
    );
    const bot = slot.botId ? botById.get(slot.botId) : undefined;
    const agent = slot.agentId ? agentById.get(slot.agentId) : undefined;
    const accentHex = resolveAccentHex(
      slot.avatarColor,
      palette.isDark,
      room.accentHex || theme.colors.accent,
    );
    const tone = resolveDeskStatusTone(slot.status);
    let screenColor = palette.isDark ? "#475569" : "#a8bed6";
    if (tone === "running") screenColor = theme.colors.statusSuccess;
    else if (tone === "blocked") screenColor = theme.colors.statusDanger;
    else if (tone === "waiting_permission" || tone === "pending") {
      screenColor = theme.colors.statusWarning;
    }

    const handleActivate = () => {
      if (slot.kind === "bot" && bot) {
        onSelectBot(bot);
      } else if (slot.kind === "subagent" && agent) {
        onSelectAgent(agent);
      } else if (slot.kind === "subagent" && bot) {
        onSelectBot(bot);
      } else {
        onSelectOverflow(slot);
      }
    };

    const handleKeyDown = (ev: { key?: string; preventDefault?: () => void }) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault?.();
        handleActivate();
      }
    };

    const isOverflow = slot.kind === "subagent_overflow" || slot.kind === "duty_lounge_overflow";
    if (isOverflow) {
      const [cx, cy] = iso.project(slot.x + slot.width * 0.5, slot.y + slot.height * 0.5, 10);
      const isDutyLoungeOverflow =
        slot.kind === "duty_lounge_overflow" && room.roomKind === "duty_lounge";
      let badgeLabel = t("botGraph.officeRoomDutyLoungeCount", { count: slot.overflowCount });
      if (slot.kind === "subagent_overflow") {
        badgeLabel = t("botGraph.officeRoomOverflowDesk", { count: slot.overflowCount });
      } else if (room.roomKind === "pantry") {
        badgeLabel = t("botGraph.officeRoomPantryOverflow", { count: slot.overflowCount });
      }
      const bw = Math.min(144, Math.max(88, estimateTextWidth(badgeLabel, 10) + 18));

      // Omit duplicate interior capsule inside duty_lounge (the single outer room sign carries the folded count)
      if (!isDutyLoungeOverflow) {
        overlayItems.push({
          key: `${slot.slotId}:overflow-pill`,
          priority: 10,
          baseX: cx - bw / 2,
          baseY: cy - 22,
          width: bw,
          height: 21,
          element: (box) =>
            React.createElement(
              "g",
              {
                key: `${slot.slotId}:overflow-pill`,
                "data-testid": `office-overflow-pill-${slot.kind}-${slot.slotIndex}`,
                transform: `translate(${box.x.toFixed(1)}, ${box.y.toFixed(1)})`,
                style: { pointerEvents: "none" },
              },
              React.createElement("rect", {
                x: 0,
                y: 0,
                width: box.width,
                height: box.height,
                rx: 10.5,
                fill: palette.signBgOpaque,
                stroke: accentHex,
                strokeWidth: 1.2,
              }),
              React.createElement(
                "text",
                {
                  x: box.width / 2,
                  y: 14,
                  textAnchor: "middle",
                  fontSize: 10,
                  fontWeight: 600,
                  fill: palette.signTitle,
                },
                badgeLabel,
              ),
            ),
        });
      }

      return React.createElement(
        "g",
        {
          key: slot.slotId,
          "data-testid": `office-slot-${slot.kind}-${slot.slotIndex}`,
          role: "button",
          tabIndex: 0,
          "aria-label": badgeLabel,
          onClick: handleActivate,
          onKeyDown: handleKeyDown,
          style: { cursor: "pointer" },
        },
        renderIsoBox(
          `${slot.slotId}:table`,
          iso,
          slot.x + 14,
          slot.y + 16,
          0,
          slot.width - 28,
          slot.height - 30,
          12,
          withColorAlpha(accentHex, palette.isDark ? 0.35 : 0.2),
          palette.deskLeft,
          palette.deskRight,
          isSelected ? theme.colors.accent : palette.ink,
          isSelected ? 1.8 : 0.9,
        ),
      );
    }

    const isSubagent = slot.kind === "subagent";
    const isHubDesk = room.isHubRoom && !isSubagent;
    const deskW = isSubagent ? 52 : 66;
    const deskD = isSubagent ? 26 : 32;
    const deskX = slot.x + (slot.width - deskW) * 0.5;
    const deskY = slot.y + 12;
    const personX = deskX + deskW * 0.5;
    const personY = deskY + deskD + 13;
    const [px, py] = iso.project(personX, personY, 0);
    const [dxCenter, dyCenter] = iso.project(deskX + deskW * 0.5, deskY + deskD * 0.5, 16);

    const rawLabel = sanitizeOfficeLabel(
      slot.label,
      isSubagent ? t("botGraph.liveFallbackWorkspace") : t("botGraph.liveFallbackBot"),
    );
    const displayLabel = truncateLabel(rawLabel, isSubagent ? 15 : 13);
    const labelW = Math.min(118, Math.max(40, estimateTextWidth(displayLabel, 10) + 10));

    // Locked compact desk nameplate pill on top overlay
    overlayItems.push({
      key: `${slot.slotId}:pill`,
      priority: 1,
      fixed: true,
      baseX: px - labelW / 2,
      baseY: py + 6,
      width: labelW,
      height: 15,
      element: (box) =>
        React.createElement(
          "g",
          {
            key: `${slot.slotId}:pill`,
            transform: `translate(${box.x.toFixed(1)}, ${box.y.toFixed(1)})`,
            style: { pointerEvents: "none" },
          },
          React.createElement("rect", {
            x: 0,
            y: 0,
            width: box.width,
            height: box.height,
            rx: 7.5,
            fill: palette.signBgOpaque,
            stroke: isSelected ? theme.colors.accent : accentHex,
            strokeWidth: isSelected ? 1.5 : 1,
          }),
          React.createElement(
            "text",
            {
              x: box.width / 2,
              y: 11,
              textAnchor: "middle",
              fontSize: 10,
              fontWeight: 600,
              fill: palette.signTitle,
            },
            displayLabel,
          ),
        ),
    });

    // Clear muted pill for paused assistants so pantry idle/paused state is unambiguous
    if (slot.kind === "bot" && (slot.status ?? "").toLowerCase() === "paused") {
      const pausedLabel = t("botGraph.officeStatusPaused");
      const pausedW = Math.max(38, estimateTextWidth(pausedLabel, 10) + 10);
      overlayItems.push({
        key: `${slot.slotId}:paused`,
        priority: 3,
        baseX: px - pausedW / 2,
        baseY: py + 23,
        width: pausedW,
        height: 15,
        element: (box) =>
          React.createElement(
            "g",
            {
              key: `${slot.slotId}:paused`,
              "data-testid": `office-badge-paused-${slot.botId}`,
              transform: `translate(${box.x.toFixed(1)}, ${box.y.toFixed(1)})`,
              style: { pointerEvents: "none" },
            },
            React.createElement("rect", {
              x: 0,
              y: 0,
              width: box.width,
              height: box.height,
              rx: 7.5,
              fill: theme.colors.surface2,
              stroke: theme.colors.border,
              strokeWidth: 0.9,
            }),
            React.createElement(
              "text",
              {
                x: box.width / 2,
                y: 11,
                textAnchor: "middle",
                fontSize: 10,
                fontWeight: 500,
                fill: theme.colors.foregroundMuted,
              },
              pausedLabel,
            ),
          ),
      });
    }

    const badges =
      slot.kind === "bot" && bot
        ? computeLiveBotCornerBadges({
            bot,
            historyCount: historyCountsByBot.get(bot.botId) ?? 0,
            referenceIso: topology.generatedAt,
          })
        : null;

    const outgoingText =
      slot.kind === "bot" && bot?.outgoingSummary
        ? formatOutgoingSummaryLabel(bot.outgoingSummary, {
            wsAgents: (ws, ag) =>
              t(
                ag === 1 ? "botGraph.liveOutSummaryWsAgentsOne" : "botGraph.liveOutSummaryWsAgents",
                { ws, agents: ag },
              ),
            agents: (ag) =>
              translateCount(
                t,
                ag,
                "botGraph.liveOutSummaryAgentsOne",
                "botGraph.liveOutSummaryAgents",
              ),
            blocked: (count) => t("botGraph.liveOutSummaryBlocked", { count }),
            activeTasks: (count) =>
              translateCount(
                t,
                count,
                "botGraph.liveOutSummaryActiveTasksOne",
                "botGraph.liveOutSummaryActiveTasks",
              ),
          })
        : null;
    const outgoingKind =
      slot.kind === "bot" && bot?.outgoingSummary
        ? resolveOutgoingSummaryKind(bot.outgoingSummary)
        : null;

    const hasPendingApproval = Boolean(
      slot.kind === "bot" &&
      bot &&
      (bot.waitingPermissionCount > 0 || bot.status === "waiting_permission"),
    );

    let statusBadgeText: string | null = null;
    let statusBadgeColor = theme.colors.statusSuccess;
    if (hasPendingApproval && bot) {
      statusBadgeText = translateCount(
        t,
        Math.max(1, bot.waitingPermissionCount),
        "botGraph.officeBadgeApprovalShortOne",
        "botGraph.officeBadgeApprovalShort",
      );
      statusBadgeColor = theme.colors.statusWarning;
    } else if (badges?.status.kind === "blocked") {
      statusBadgeText = `!${badges.status.count}`;
      statusBadgeColor = theme.colors.statusDanger;
    } else if (badges?.status.kind === "pending") {
      statusBadgeText = t("botGraph.officeBadgePendingShort", { count: badges.status.count });
      statusBadgeColor = theme.colors.statusWarning;
    } else if (badges?.status.kind === "downstream") {
      statusBadgeText = t("botGraph.blockedByCalleeCount", { count: badges.status.count });
      statusBadgeColor = theme.colors.statusWarning;
    } else if (badges?.status.kind === "upstream") {
      statusBadgeText = t("botGraph.officeStatusDelegationWaiting");
      statusBadgeColor = theme.colors.foregroundMuted;
    } else if (badges?.status.kind === "unread") {
      statusBadgeText = t("botGraph.officeStatusUnread");
      statusBadgeColor = theme.colors.accent;
    } else if (tone === "waiting_permission") {
      statusBadgeText = t("botGraph.officeBadgeApprovalShortOne", { count: 1 });
      statusBadgeColor = theme.colors.statusWarning;
    } else if (tone === "blocked") {
      statusBadgeText = "!";
      statusBadgeColor = theme.colors.statusDanger;
    } else if (tone === "pending") {
      statusBadgeText = "?";
      statusBadgeColor = theme.colors.statusWarning;
    }

    let scheduleText: string | null = null;
    if (badges?.firstScheduleTime) {
      scheduleText =
        badges.extraScheduleCount > 0
          ? `${badges.firstScheduleTime} +${badges.extraScheduleCount}`
          : badges.firstScheduleTime;
    }

    // Status badge (priority 2): bots above right shoulder; subagents centered left of monitor to avoid covering adjacent bot heads
    if (statusBadgeText) {
      const badgeW = Math.max(20, estimateTextWidth(statusBadgeText, 10) + 12);
      const badgeFg = pickReadableForeground(statusBadgeColor, theme.colors.accentForeground);
      const badgeBaseX = isSubagent ? dxCenter - badgeW - 6 : dxCenter + 10;
      const badgeBaseY = isSubagent ? dyCenter - 16 : dyCenter - 36;
      overlayItems.push({
        key: `${slot.slotId}:status`,
        priority: 2,
        baseX: badgeBaseX,
        baseY: badgeBaseY,
        width: badgeW,
        height: 17,
        candidateOffsets: isSubagent
          ? [
              [0, 0],
              [-14, 0],
              [0, -14],
              [-16, -14],
              [0, 14],
            ]
          : undefined,
        element: (box) =>
          React.createElement(
            "g",
            {
              key: `${slot.slotId}:status`,
              "data-testid": `office-badge-status-${slot.botId ?? slot.agentId ?? slot.slotIndex}`,
              transform: `translate(${box.x.toFixed(1)}, ${box.y.toFixed(1)})`,
              style: { pointerEvents: "none" },
            },
            React.createElement("rect", {
              x: 0,
              y: 0,
              width: box.width,
              height: box.height,
              rx: 8.5,
              fill: statusBadgeColor,
              stroke: palette.signBgOpaque,
              strokeWidth: 1.1,
            }),
            React.createElement(
              "text",
              {
                x: box.width / 2,
                y: 12,
                textAnchor: "middle",
                fontSize: 10,
                fontWeight: 600,
                fill: badgeFg,
              },
              statusBadgeText,
            ),
          ),
      });
    } else if (tone === "running") {
      overlayItems.push({
        key: `${slot.slotId}:running-dot`,
        priority: 3,
        fixed: true,
        baseX: px + 6,
        baseY: py - (isSubagent ? 29 : 34),
        width: 8,
        height: 8,
        element: (box) =>
          React.createElement("circle", {
            key: `${slot.slotId}:running-dot`,
            cx: box.x + 4,
            cy: box.y + 4,
            r: 3.6,
            fill: theme.colors.statusSuccess,
            stroke: palette.signBgOpaque,
            strokeWidth: 1.2,
            style: { pointerEvents: "none" },
          }),
      });
    }

    // Sibling clickable schedule badge (priority 3) — strictly outside parent <g role="button">
    if (scheduleText && bot) {
      const schedulePillW = Math.max(40, estimateTextWidth(scheduleText, 10) + 12);
      const triggerSchedules = () => {
        onOpenBotSchedules?.(bot);
      };
      const scheduleKeyDown = (ev: { key?: string; preventDefault?: () => void }) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault?.();
          triggerSchedules();
        }
      };
      overlayItems.push({
        key: `${slot.slotId}:schedule`,
        priority: 3,
        baseX: dxCenter - schedulePillW - 2,
        baseY: dyCenter - 36,
        width: schedulePillW,
        height: 16.5,
        candidateOffsets: [
          [0, 0],
          [-10, 0],
          [-22, 0],
          [0, -18],
          [-14, -18],
          [0, 18],
        ],
        element: (box) =>
          React.createElement(
            "g",
            {
              key: `${slot.slotId}:schedule`,
              "data-testid": `office-badge-schedule-${slot.botId}`,
              role: onOpenBotSchedules ? "button" : undefined,
              tabIndex: onOpenBotSchedules ? 0 : undefined,
              "aria-label": `${rawLabel} · ${scheduleText}`,
              transform: `translate(${box.x.toFixed(1)}, ${box.y.toFixed(1)})`,
              onClick: onOpenBotSchedules
                ? (ev: { stopPropagation?: () => void }) => {
                    ev.stopPropagation?.();
                    triggerSchedules();
                  }
                : undefined,
              onKeyDown: onOpenBotSchedules ? scheduleKeyDown : undefined,
              style: {
                cursor: onOpenBotSchedules ? "pointer" : "default",
                ...(onOpenBotSchedules ? {} : { pointerEvents: "none" }),
              },
            },
            React.createElement("rect", {
              x: 0,
              y: 0,
              width: box.width,
              height: box.height,
              rx: 8,
              fill: palette.signBgOpaque,
              stroke: palette.signBorder,
              strokeWidth: 0.95,
            }),
            React.createElement(
              "text",
              {
                x: box.width / 2,
                y: 11.6,
                textAnchor: "middle",
                fontSize: 10,
                fontWeight: 500,
                fill: palette.signSub,
              },
              scheduleText,
            ),
          ),
      });
    }

    // Sibling outgoing / blocked badge (priority 4) — anchored cleanly BELOW nameplate pill
    if (outgoingText && bot) {
      const displayOutgoing = truncateLabel(outgoingText, 18);
      const outgoingPillW = Math.min(
        126,
        Math.max(44, estimateTextWidth(displayOutgoing, 10) + 12),
      );
      const isBlockedOut = outgoingKind === "blocked";
      const outColor = isBlockedOut
        ? ensureContrastColor(theme.colors.statusDanger, palette.signBgOpaque, 4.5)
        : palette.signSub;
      const triggerBlocked = () => {
        if (isBlockedOut) onOpenBotBlockedTasks?.(bot);
      };
      const blockedKeyDown = (ev: { key?: string; preventDefault?: () => void }) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault?.();
          triggerBlocked();
        }
      };
      overlayItems.push({
        key: `${slot.slotId}:outgoing`,
        priority: 4,
        baseX: px - outgoingPillW / 2,
        baseY: py + 23,
        width: outgoingPillW,
        height: 15.5,
        element: (box) =>
          React.createElement(
            "g",
            {
              key: `${slot.slotId}:outgoing`,
              "data-testid": `office-badge-outgoing-${slot.botId}`,
              role: isBlockedOut && onOpenBotBlockedTasks ? "button" : undefined,
              tabIndex: isBlockedOut && onOpenBotBlockedTasks ? 0 : undefined,
              "aria-label": `${rawLabel} · ${displayOutgoing}`,
              transform: `translate(${box.x.toFixed(1)}, ${box.y.toFixed(1)})`,
              onClick:
                isBlockedOut && onOpenBotBlockedTasks
                  ? (ev: { stopPropagation?: () => void }) => {
                      ev.stopPropagation?.();
                      triggerBlocked();
                    }
                  : undefined,
              onKeyDown: isBlockedOut && onOpenBotBlockedTasks ? blockedKeyDown : undefined,
              style: {
                cursor: isBlockedOut && onOpenBotBlockedTasks ? "pointer" : "default",
                ...(isBlockedOut && onOpenBotBlockedTasks ? {} : { pointerEvents: "none" }),
              },
            },
            React.createElement("rect", {
              x: 0,
              y: 0,
              width: box.width,
              height: box.height,
              rx: 7.5,
              fill: palette.signBgOpaque,
              stroke: isBlockedOut ? outColor : palette.signBorder,
              strokeWidth: 0.95,
            }),
            React.createElement(
              "text",
              {
                x: box.width / 2,
                y: 11.2,
                textAnchor: "middle",
                fontSize: 10,
                fontWeight: 500,
                fill: outColor,
              },
              displayOutgoing,
            ),
          ),
      });
    }

    return React.createElement(
      "g",
      {
        key: slot.slotId,
        "data-testid":
          slot.kind === "bot" && slot.botId
            ? `office-bot-desk-${slot.botId}`
            : `office-agent-desk-${slot.agentId ?? slot.slotId}`,
        role: "button",
        tabIndex: 0,
        "aria-label": `${rawLabel} · ${resolveStatusLabel(slot.status, t)}`,
        onClick: handleActivate,
        onKeyDown: handleKeyDown,
        style: { cursor: "pointer" },
      },
      isSelected
        ? React.createElement("polygon", {
            points: iso.points([
              iso.project(slot.x + 2, slot.y + 4, 0.5),
              iso.project(slot.x + slot.width - 2, slot.y + 4, 0.5),
              iso.project(slot.x + slot.width - 2, slot.y + slot.height - 2, 0.5),
              iso.project(slot.x + 2, slot.y + slot.height - 2, 0.5),
            ]),
            fill: withColorAlpha(theme.colors.accent, 0.14),
            stroke: theme.colors.accent,
            strokeWidth: 1.5,
          })
        : null,
      React.createElement("polygon", {
        points: iso.points([
          iso.project(deskX + 2, deskY + 2, 0),
          iso.project(deskX + deskW + 2, deskY + 2, 0),
          iso.project(deskX + deskW + 2, deskY + deskD + 2, 0),
          iso.project(deskX + 2, deskY + deskD + 2, 0),
        ]),
        fill: palette.shadow,
      }),
      renderIsoBox(
        `${slot.slotId}:desk-top`,
        iso,
        deskX,
        deskY,
        11,
        deskW,
        deskD,
        3,
        isHubDesk ? palette.deskExecTop : palette.deskTop,
        isHubDesk ? palette.deskExecLeft : palette.deskLeft,
        isHubDesk ? palette.deskExecRight : palette.deskRight,
        isSelected ? theme.colors.accent : palette.ink,
        isSelected ? 1.4 : 0.85,
      ),
      renderIsoBox(
        `${slot.slotId}:leg-l`,
        iso,
        deskX + 3,
        deskY + 3,
        0,
        10,
        deskD - 6,
        11,
        palette.deskLeft,
        palette.deskLeft,
        palette.deskRight,
        palette.ink,
        0.65,
      ),
      renderIsoBox(
        `${slot.slotId}:mon`,
        iso,
        deskX + deskW * 0.28,
        deskY + 5,
        14,
        deskW * 0.46,
        4,
        15,
        palette.monitorFrame,
        palette.monitorBase,
        palette.monitorFrame,
        palette.ink,
        0.7,
      ),
      React.createElement("polygon", {
        points: iso.points([
          iso.project(deskX + deskW * 0.3, deskY + 8, 17),
          iso.project(deskX + deskW * 0.72, deskY + 8, 17),
          iso.project(deskX + deskW * 0.72, deskY + 8, 28),
          iso.project(deskX + deskW * 0.3, deskY + 8, 28),
        ]),
        fill: screenColor,
        stroke: palette.ink,
        strokeWidth: 0.65,
      }),
      renderIsoBox(
        `${slot.slotId}:chair`,
        iso,
        personX - 7,
        personY - 6,
        3,
        14,
        12,
        6,
        accentHex,
        palette.ink,
        withColorAlpha(accentHex, 0.78),
        palette.ink,
        0.7,
      ),
      React.createElement("ellipse", {
        cx: px,
        cy: py + 1.5,
        rx: isSubagent ? 7 : 8.5,
        ry: 3.4,
        fill: palette.shadow,
      }),
      React.createElement("rect", {
        x: px - (isSubagent ? 5 : 6.2),
        y: py - (isSubagent ? 16 : 19),
        width: isSubagent ? 10 : 12.4,
        height: isSubagent ? 12 : 14,
        rx: 4.5,
        fill: accentHex,
        stroke: palette.ink,
        strokeWidth: 0.9,
      }),
      React.createElement("circle", {
        cx: px,
        cy: py - (isSubagent ? 21 : 24.5),
        r: isSubagent ? 4.8 : 5.8,
        fill: palette.isDark ? "#e2c3a4" : "#f5cfa9",
        stroke: palette.ink,
        strokeWidth: 0.85,
      }),
    );
  };

  // Render all rooms back-to-front (geometry only) and register room signs / frosted cards in overlay
  const roomElements = sortedRooms.map((room) => {
    const b = room.bounds;
    const isFrosted = room.frosted || room.roomKind === "private_frosted";
    const accentHex = isFrosted
      ? palette.frostedFrame
      : resolveAccentHex(room.accentColor, palette.isDark, theme.colors.accent);
    let floorFill = palette.activeFloorBase;
    if (isFrosted) floorFill = palette.frostedFloor;
    else if (room.roomKind === "hub") floorFill = palette.hubFloor;
    else if (room.roomKind === "pantry") floorFill = palette.pantryFloor;
    else if (room.roomKind === "duty_lounge") floorFill = palette.loungeFloor;
    else floorFill = withColorAlpha(accentHex, palette.isDark ? 0.16 : 0.11);

    const backWalls = room.partitions.filter((w) => w.side === "top" || w.side === "left");
    const frontWalls = room.partitions.filter((w) => w.side === "bottom" || w.side === "right");
    const doorIsBack = room.doorway.side === "top" || room.doorway.side === "left";
    const sortedDesks = [...room.desks].sort((a, bSlot) => a.x + a.y - (bSlot.x + bSlot.y));

    if (isFrosted) {
      const safe = resolveStrictPresenceFields(room.presence);
      const statusParts: string[] = [];
      if (safe.activeCount > 0) {
        statusParts.push(t("botGraph.officeRoomPrivateActive", { count: safe.activeCount }));
      }
      if (safe.blockedCount > 0) {
        statusParts.push(t("botGraph.officeRoomPrivateBlocked", { count: safe.blockedCount }));
      }
      if (safe.hasPendingReply) {
        statusParts.push(t("botGraph.officeRoomPrivatePendingReply"));
      }
      const summaryLine =
        statusParts.length > 0 ? statusParts.join(" · ") : t("botGraph.officeRoomPrivateIdle");
      const titleLine = t("botGraph.officeRoomPrivate");
      const subtitleLines = wrapTextToLines(t("botGraph.officeRoomPrivateSubtitle"), 260, 10);
      const maxSubW = subtitleLines.reduce(
        (max, line) => Math.max(max, estimateTextWidth(line, 10)),
        0,
      );
      const cardW = Math.max(
        184,
        estimateTextWidth(titleLine, 10) + 38,
        estimateTextWidth(summaryLine, 10) + 26,
        maxSubW + 26,
      );
      const cardH = 38 + subtitleLines.length * 13;
      const [cx, cy] = iso.project(b.x + b.width * 0.5, b.y + b.height + 24, 0);

      let summaryFill = palette.signSub;
      if (safe.blockedCount > 0) {
        summaryFill = ensureContrastColor(theme.colors.statusDanger, palette.signBgOpaque, 4.5);
      } else if (safe.hasPendingReply) {
        summaryFill = ensureContrastColor(theme.colors.statusWarning, palette.signBgOpaque, 4.5);
      }

      overlayItems.push({
        key: `${room.roomId}:presence-overlay`,
        priority: 5,
        baseX: cx - cardW / 2,
        baseY: cy - cardH * 0.15,
        width: cardW,
        height: cardH,
        candidateOffsets: [
          [0, 0],
          [-24, 18],
          [24, 18],
          [0, 30],
          [-44, 30],
          [44, 30],
          [-72, 16],
          [72, 16],
        ],
        element: (box) =>
          React.createElement(
            "g",
            {
              key: `${room.roomId}:presence-overlay`,
              "data-testid": `office-private-room-${room.roomKey}`,
              "aria-disabled": "true",
              role: "group",
              "aria-label": `${titleLine} ${summaryLine}`.trim(),
              transform: `translate(${box.x.toFixed(1)}, ${box.y.toFixed(1)})`,
              style: { pointerEvents: "none" },
            },
            React.createElement("rect", {
              x: 0,
              y: 0,
              width: box.width,
              height: box.height,
              rx: 8,
              fill: palette.signBgOpaque,
              stroke: palette.frostedDash,
              strokeWidth: 1.15,
              strokeDasharray: "4 2.5",
            }),
            React.createElement("rect", {
              x: 10,
              y: 10,
              width: 9,
              height: 7,
              rx: 1.5,
              fill: "none",
              stroke: palette.frostedFrame,
              strokeWidth: 1.2,
            }),
            React.createElement("path", {
              d: "M12 10 v-2.5 a2.5 2.5 0 0 1 5 0 v2.5",
              fill: "none",
              stroke: palette.frostedFrame,
              strokeWidth: 1.2,
            }),
            React.createElement(
              "text",
              {
                x: 24,
                y: 17,
                fontSize: 10,
                fontWeight: 600,
                fill: palette.signTitle,
              },
              titleLine,
            ),
            React.createElement(
              "text",
              {
                x: 10,
                y: 31,
                fontSize: 10,
                fontWeight: 500,
                fill: summaryFill,
              },
              summaryLine,
            ),
            ...subtitleLines.map((line, idx) =>
              React.createElement(
                "text",
                {
                  key: `sub:${idx}`,
                  x: 10,
                  y: 44 + idx * 13,
                  fontSize: 10,
                  fontWeight: 400,
                  fill: palette.signSub,
                },
                line,
              ),
            ),
          ),
      });
    } else {
      // Non-frosted room sign anchored near exterior edge to avoid crossing upper corridors
      const title = resolveRoomDisplayTitle(room, resolvedArchetype, t);
      const subtitle = resolveRoomSubtitle(room, t);
      const subLines = subtitle ? wrapTextToLines(subtitle, 240, 10) : [];
      const maxW = Math.max(
        estimateTextWidth(title, 10.5),
        subLines.reduce((max, line) => Math.max(max, estimateTextWidth(line, 10)), 0),
      );
      const pillW = Math.max(84, maxW + 22);
      const pillH = subLines.length > 0 ? 19 + subLines.length * 13 : 21;

      let anchorPt: readonly [number, number];
      let offsets: readonly (readonly [number, number])[];
      if (room.roomKind === "pantry" || room.roomKind === "duty_lounge") {
        anchorPt = iso.project(b.x + 16, b.y + b.height - 4, 0);
        offsets = [
          [-pillW * 0.6, 12],
          [-pillW * 0.35, 24],
          [-pillW * 0.85, 0],
          [0, 28],
          [-pillW, 20],
          [-pillW * 0.5, -20],
        ];
      } else if (room.isHubRoom) {
        anchorPt = iso.project(b.x + b.width * 0.68, b.y - 6, ISO_WALL_HEIGHT + 2);
        offsets = [
          [0, 0],
          [28, -14],
          [0, -24],
          [-32, -18],
          [56, 0],
        ];
      } else {
        anchorPt = iso.project(b.x + b.width * 0.86, b.y + 8, ISO_WALL_HEIGHT - 8);
        offsets = [
          [0, 0],
          [32, 0],
          [36, -18],
          [0, -24],
          [64, 16],
          [-24, -28],
        ];
      }

      overlayItems.push({
        key: `${room.roomId}:sign`,
        priority: 6,
        baseX: anchorPt[0] - pillW * 0.35,
        baseY: anchorPt[1] - pillH * 0.5,
        width: pillW,
        height: pillH,
        candidateOffsets: offsets,
        element: (box) =>
          React.createElement(
            "g",
            {
              key: `${room.roomId}:sign`,
              "data-testid": `office-room-sign-${room.roomId}`,
              transform: `translate(${box.x.toFixed(1)}, ${box.y.toFixed(1)})`,
              style: { pointerEvents: "none" },
            },
            React.createElement("rect", {
              x: 0,
              y: 0,
              width: box.width,
              height: box.height,
              rx: 6,
              fill: palette.signBgOpaque,
              stroke: accentHex,
              strokeWidth: 1.15,
            }),
            React.createElement("rect", {
              x: 0,
              y: 0,
              width: 3.5,
              height: box.height,
              rx: 2,
              fill: accentHex,
            }),
            React.createElement(
              "text",
              {
                x: 10,
                y: subLines.length > 0 ? 14 : 14,
                fontSize: 10.5,
                fontWeight: 600,
                fill: palette.signTitle,
              },
              title,
            ),
            ...subLines.map((line, idx) =>
              React.createElement(
                "text",
                {
                  key: `sub:${idx}`,
                  x: 10,
                  y: 27 + idx * 13,
                  fontSize: 10,
                  fontWeight: 400,
                  fill: palette.signSub,
                },
                line,
              ),
            ),
          ),
      });
    }

    return React.createElement(
      "g",
      {
        key: room.roomId,
        "data-testid": isFrosted
          ? `office-room-frosted-${room.roomKey}`
          : `office-room-${room.roomId}`,
        ...(isFrosted ? { "aria-disabled": "true" } : {}),
      },
      React.createElement("polygon", {
        points: iso.points([
          iso.project(b.x, b.y, 0.4),
          iso.project(b.x + b.width, b.y, 0.4),
          iso.project(b.x + b.width, b.y + b.height, 0.4),
          iso.project(b.x, b.y + b.height, 0.4),
        ]),
        fill: floorFill,
        stroke: isFrosted ? palette.frostedDash : withColorAlpha(accentHex, 0.35),
        strokeWidth: isFrosted ? 1.35 : 0.9,
        strokeDasharray: isFrosted ? "5 3" : undefined,
      }),
      ...backWalls.map((seg) =>
        renderPartitionWall(seg, iso, palette, accentHex, false, hatchPatternId),
      ),
      doorIsBack ? renderDoorway(room, iso, palette, accentHex, hatchPatternId) : null,
      renderRoomFurniture(room, iso, palette, theme),
      ...sortedDesks.map((slot) => renderDeskGeometryAndCollectOverlay(room, slot)),
      ...frontWalls.map((seg) =>
        renderPartitionWall(seg, iso, palette, accentHex, true, hatchPatternId),
      ),
      !doorIsBack ? renderDoorway(room, iso, palette, accentHex, hatchPatternId) : null,
    );
  });

  // Resolve deterministic non-overlapping overlay positions and expand viewBox to fit all items
  const placedBoxes = placeOverlayItems(overlayItems);
  let minX = iso.viewBox.x;
  let minY = iso.viewBox.y;
  let maxX = iso.viewBox.x + iso.viewBox.width;
  let maxY = iso.viewBox.y + iso.viewBox.height;
  placedBoxes.forEach((box) => {
    minX = Math.min(minX, box.x - 16);
    minY = Math.min(minY, box.y - 16);
    maxX = Math.max(maxX, box.x + box.width + 16);
    maxY = Math.max(maxY, box.y + box.height + 16);
  });
  const vbWidth = Math.max(320, maxX - minX);
  const vbHeight = Math.max(220, maxY - minY);

  return React.createElement(
    "svg",
    {
      "data-testid": "office-iso-svg",
      width: "100%",
      viewBox: `${minX.toFixed(1)} ${minY.toFixed(1)} ${vbWidth.toFixed(1)} ${vbHeight.toFixed(1)}`,
      preserveAspectRatio: "xMidYMid meet",
      style: {
        display: "block",
        width: "100%",
        height: "auto",
        maxHeight: 680,
        backgroundColor: palette.stageBg,
      },
    },
    React.createElement(
      "defs",
      null,
      React.createElement(
        "pattern",
        {
          id: hatchPatternId,
          width: 8,
          height: 8,
          patternUnits: "userSpaceOnUse",
          patternTransform: "rotate(35)",
        },
        React.createElement("rect", {
          width: 8,
          height: 8,
          fill: palette.frostedPane,
        }),
        React.createElement("line", {
          x1: 0,
          y1: 0,
          x2: 0,
          y2: 8,
          stroke: palette.frostedHatch,
          strokeWidth: 2,
        }),
      ),
    ),
    React.createElement("polygon", {
      points: iso.points(slabLeft),
      fill: palette.slabLeft,
      stroke: palette.inkSoft,
      strokeWidth: 0.9,
    }),
    React.createElement("polygon", {
      points: iso.points(slabRight),
      fill: palette.slabRight,
      stroke: palette.inkSoft,
      strokeWidth: 0.9,
    }),
    React.createElement("polygon", {
      points: iso.points(slabTop),
      fill: palette.slabTop,
      stroke: palette.inkSoft,
      strokeWidth: 1,
    }),
    ...gridLines,
    ...layout.corridors.map((c) =>
      React.createElement(
        "g",
        { key: c.id, style: { pointerEvents: "none" } },
        React.createElement("polygon", {
          points: iso.points([
            iso.project(c.x, c.y, 0.2),
            iso.project(c.x + c.width, c.y, 0.2),
            iso.project(c.x + c.width, c.y + c.height, 0.2),
            iso.project(c.x, c.y + c.height, 0.2),
          ]),
          fill: palette.corridorTop,
          stroke: palette.corridorStripe,
          strokeWidth: 0.75,
        }),
        React.createElement("line", {
          x1: iso.project(c.x + 8, c.y + c.height * 0.5, 0.3)[0],
          y1: iso.project(c.x + 8, c.y + c.height * 0.5, 0.3)[1],
          x2: iso.project(c.x + c.width - 8, c.y + c.height * 0.5, 0.3)[0],
          y2: iso.project(c.x + c.width - 8, c.y + c.height * 0.5, 0.3)[1],
          stroke: palette.corridorStripe,
          strokeWidth: 1,
          strokeDasharray: "6 5",
        }),
      ),
    ),
    ...roomElements,
    // Unified top-level overlay: zero occlusion by monitors, walls, or foreground rooms
    React.createElement(
      "g",
      {
        "data-testid": "office-label-overlay",
      },
      ...overlayItems.map((item) => {
        const box = placedBoxes.get(item.key) ?? {
          x: item.baseX,
          y: item.baseY,
          width: item.width,
          height: item.height,
        };
        return item.element(box);
      }),
    ),
  );
}

function formatShortBranchSuffix(rawBranch: string | null | undefined): string | null {
  const clean = sanitizeLiveText(rawBranch);
  if (!clean) return null;
  if (clean.length <= 20) return clean;
  const parts = clean.split("/").filter(Boolean);
  const tail = parts[parts.length - 1] ?? clean;
  return tail.length <= 20 ? tail : `${tail.slice(0, 19)}…`;
}

function OfficeFallbackList({
  layout,
  resolvedArchetype,
  botById,
  agentById,
  workspaceById,
  selectedKey,
  theme,
  t,
  onSelectBot,
  onSelectAgent,
  onSelectOverflow,
}: {
  layout: OfficeLayoutResult;
  resolvedArchetype: BotGraphOrgArchetype;
  botById: ReadonlyMap<string, BotGraphTopologyBotNode>;
  agentById: ReadonlyMap<string, BotGraphTopologyAgentSummary>;
  workspaceById: ReadonlyMap<string, BotGraphTopologyWorkspaceGroup>;
  selectedKey: string | null;
  theme: PluginHostProps["theme"];
  t: TeamCollabTranslateFn;
  onSelectBot(bot: BotGraphTopologyBotNode): void;
  onSelectAgent(agent: BotGraphTopologyAgentSummary): void;
  onSelectOverflow(slot: OfficeDeskSlot): void;
}): React.ReactElement {
  const isDark = isDarkTheme(theme);

  return React.createElement(
    View,
    { testID: "office-fallback-list", style: styles.fallbackList },
    ...layout.rooms.map((room) => {
      const isFrosted = room.frosted || room.roomKind === "private_frosted";
      const title = resolveRoomDisplayTitle(room, resolvedArchetype, t);
      const subtitle = resolveRoomSubtitle(room, t);
      const accentHex = isFrosted
        ? theme.colors.foregroundMuted
        : resolveAccentHex(room.accentColor, isDark, theme.colors.accent);

      if (isFrosted) {
        const safe = resolveStrictPresenceFields(room.presence);
        const pills: React.ReactElement[] = [];
        if (safe.activeCount > 0) {
          pills.push(
            <View
              key="active"
              style={[
                styles.fallbackMetaPill,
                {
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.fallbackMetaText, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.officeRoomPrivateActive", { count: safe.activeCount })}
              </Text>
            </View>,
          );
        }
        if (safe.blockedCount > 0) {
          const dangerBg = withColorAlpha(theme.colors.statusDanger, isDark ? 0.2 : 0.12);
          const dangerFg = ensureContrastColor(
            theme.colors.statusDanger,
            theme.colors.surface1,
            4.5,
          );
          pills.push(
            <View
              key="blocked"
              style={[
                styles.fallbackMetaPill,
                {
                  backgroundColor: dangerBg,
                  borderColor: withColorAlpha(dangerFg, 0.45),
                },
              ]}
            >
              <Text style={[styles.fallbackMetaText, { color: dangerFg }]}>
                {t("botGraph.officeRoomPrivateBlocked", { count: safe.blockedCount })}
              </Text>
            </View>,
          );
        }
        if (safe.hasPendingReply) {
          const warnBg = withColorAlpha(theme.colors.statusWarning, isDark ? 0.2 : 0.14);
          const warnFg = ensureContrastColor(
            theme.colors.statusWarning,
            theme.colors.surface1,
            4.5,
          );
          pills.push(
            <View
              key="reply"
              style={[
                styles.fallbackMetaPill,
                {
                  backgroundColor: warnBg,
                  borderColor: withColorAlpha(warnFg, 0.45),
                },
              ]}
            >
              <Text style={[styles.fallbackMetaText, { color: warnFg }]}>
                {t("botGraph.officeRoomPrivatePendingReply")}
              </Text>
            </View>,
          );
        }
        if (pills.length === 0) {
          pills.push(
            <View
              key="idle"
              style={[
                styles.fallbackMetaPill,
                {
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.fallbackMetaText, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.officeRoomPrivateIdle")}
              </Text>
            </View>,
          );
        }

        return (
          <View
            key={room.roomId}
            testID={`office-private-card-${room.roomKey}`}
            accessibilityState={{ disabled: true }}
            aria-disabled={true}
            style={[
              styles.roomCard,
              styles.roomCardFrosted,
              {
                backgroundColor: withColorAlpha(theme.colors.surface2, isDark ? 0.8 : 0.72),
                borderColor: isDark ? "#94a3b8" : theme.colors.border,
              },
            ]}
          >
            <View style={styles.roomCardHeader}>
              <View style={styles.roomCardTitleRow}>
                <Icon name="Lock" size={13} color={theme.colors.foregroundMuted} />
                <Text
                  numberOfLines={1}
                  style={[styles.roomCardTitle, { color: theme.colors.foreground }]}
                >
                  {safe.memberDisplayName ? `${title} · ${safe.memberDisplayName}` : title}
                </Text>
              </View>
            </View>
            <Text style={[styles.roomCardSubtitle, { color: theme.colors.foregroundMuted }]}>
              {subtitle}
            </Text>
            <View style={styles.fallbackPillRow}>{pills}</View>
          </View>
        );
      }

      return (
        <View
          key={room.roomId}
          testID={`office-room-card-${room.roomId}`}
          style={[
            styles.roomCard,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
              borderLeftColor: accentHex,
              borderLeftWidth: 3,
            },
          ]}
        >
          <View style={styles.roomCardHeader}>
            <Text
              numberOfLines={1}
              style={[styles.roomCardTitle, { color: theme.colors.foreground }]}
            >
              {title}
            </Text>
            {subtitle ? (
              <Text
                numberOfLines={1}
                style={[styles.roomCardSubtitle, { color: theme.colors.foregroundMuted }]}
              >
                {subtitle}
              </Text>
            ) : null}
          </View>
          <View style={styles.fallbackSlotsWrap}>
            {(() => {
              const baseLabelCounts = new Map<string, number>();
              const baseLabels = room.desks.map((slot) => {
                const isOverflow =
                  slot.kind === "subagent_overflow" || slot.kind === "duty_lounge_overflow";
                if (isOverflow) {
                  if (slot.kind === "subagent_overflow") {
                    return t("botGraph.officeRoomOverflowDesk", { count: slot.overflowCount });
                  }
                  if (room.roomKind === "pantry") {
                    return t("botGraph.officeRoomPantryOverflow", { count: slot.overflowCount });
                  }
                  return t("botGraph.officeRoomDutyLoungeCount", { count: slot.overflowCount });
                }
                const fallbackName =
                  slot.kind === "subagent"
                    ? t("botGraph.liveFallbackWorkspace")
                    : t("botGraph.liveFallbackBot");
                const lbl = sanitizeOfficeLabel(slot.label, fallbackName);
                baseLabelCounts.set(lbl, (baseLabelCounts.get(lbl) ?? 0) + 1);
                return lbl;
              });
              const candidateCounts = new Map<string, number>();
              const disambiguatedLabels = room.desks.map((slot, idx) => {
                const base = baseLabels[idx]!;
                const isOverflow =
                  slot.kind === "subagent_overflow" || slot.kind === "duty_lounge_overflow";
                if (isOverflow || (baseLabelCounts.get(base) ?? 0) <= 1) {
                  return base;
                }
                const agent = slot.agentId ? agentById.get(slot.agentId) : undefined;
                const ws = agent?.workspaceId ? workspaceById.get(agent.workspaceId) : undefined;
                const branchSuffix = formatShortBranchSuffix(ws?.branch);
                const wsShort = sanitizeLiveText(ws?.workspaceId ?? agent?.workspaceId);
                const idShort = sanitizeLiveText(slot.agentId ?? slot.botId);
                let lbl = base;
                if (branchSuffix) lbl = `${base} · ${branchSuffix}`;
                else if (wsShort) lbl = `${base} · ${wsShort.slice(0, 6)}`;
                else if (idShort) lbl = `${base} · ${idShort.slice(0, 6)}`;
                candidateCounts.set(lbl, (candidateCounts.get(lbl) ?? 0) + 1);
                return lbl;
              });
              const seenDupIndex = new Map<string, number>();

              return room.desks.map((slot, idx) => {
                const bot = slot.botId ? botById.get(slot.botId) : undefined;
                const agent = slot.agentId ? agentById.get(slot.agentId) : undefined;
                const isSelected = Boolean(
                  selectedKey &&
                  ((slot.botId && selectedKey === `bot:${slot.botId}`) ||
                    (slot.agentId && selectedKey === `agent:${slot.agentId}`)),
                );
                const tone = resolveDeskStatusTone(slot.status);
                const slotAccent = resolveAccentHex(slot.avatarColor, isDark, accentHex);
                const isOverflow =
                  slot.kind === "subagent_overflow" || slot.kind === "duty_lounge_overflow";
                let slotLabel = disambiguatedLabels[idx]!;
                if (!isOverflow && (candidateCounts.get(slotLabel) ?? 0) > 1) {
                  const nextNum = (seenDupIndex.get(slotLabel) ?? 0) + 1;
                  seenDupIndex.set(slotLabel, nextNum);
                  slotLabel = `${slotLabel} #${nextNum}`;
                }
                let dotColor = theme.colors.foregroundMuted;
                if (tone === "blocked") dotColor = theme.colors.statusDanger;
                else if (tone === "waiting_permission" || tone === "pending") {
                  dotColor = theme.colors.statusWarning;
                } else if (tone === "running") dotColor = theme.colors.statusSuccess;

                return (
                  <Pressable
                    key={slot.slotId}
                    testID={`office-fallback-slot-${slot.botId ?? slot.agentId ?? slot.slotId}`}
                    accessibilityRole="button"
                    onPress={() => {
                      if (slot.kind === "bot" && bot) {
                        onSelectBot(bot);
                      } else if (slot.kind === "subagent" && agent) {
                        onSelectAgent(agent);
                      } else if (slot.kind === "subagent" && bot) {
                        onSelectBot(bot);
                      } else {
                        onSelectOverflow(slot);
                      }
                    }}
                    style={[
                      styles.fallbackSlotRow,
                      {
                        backgroundColor: isSelected ? theme.colors.surface2 : theme.colors.surface0,
                        borderColor: isSelected ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <View style={styles.fallbackSlotLeft}>
                      <View style={[styles.avatarSwatch, { backgroundColor: slotAccent }]} />
                      <View style={styles.fallbackSlotTextWrap}>
                        <Text
                          numberOfLines={1}
                          style={[styles.fallbackSlotLabel, { color: theme.colors.foreground }]}
                        >
                          {slotLabel}
                        </Text>
                        {slot.roleLabel ? (
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.fallbackSlotRole,
                              { color: theme.colors.foregroundMuted },
                            ]}
                          >
                            {slot.roleLabel}
                          </Text>
                        ) : null}
                      </View>
                    </View>
                    <View style={styles.fallbackSlotRight}>
                      {!isOverflow ? (
                        <>
                          <View style={[styles.legendDot, { backgroundColor: dotColor }]} />
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.fallbackMetaText,
                              { color: theme.colors.foregroundMuted },
                            ]}
                          >
                            {resolveStatusLabel(slot.status, t)}
                          </Text>
                        </>
                      ) : (
                        <Icon name="ChevronRight" size={13} color={theme.colors.foregroundMuted} />
                      )}
                    </View>
                  </Pressable>
                );
              });
            })()}
          </View>
        </View>
      );
    }),
  );
}

export function BotDigitalOfficeView({
  topology,
  selectedKey,
  containerWidth,
  compact = false,
  theme,
  initialGroupBy = "team",
  onSelect,
  onOpenBotSchedules,
  onOpenBotBlockedTasks,
  onGroupByChange,
}: BotDigitalOfficeViewProps): React.ReactElement {
  const { t } = useTeamCollabTranslation();
  const [groupBy, setGroupBy] = useState<OfficeGroupBy>(initialGroupBy);

  const botById = useMemo(() => {
    const map = new Map<string, BotGraphTopologyBotNode>();
    topology.bots.forEach((b) => {
      map.set(b.botId, b);
    });
    return map;
  }, [topology.bots]);

  const agentById = useMemo(() => {
    const map = new Map<string, BotGraphTopologyAgentSummary>();
    topology.workspaceGroups.forEach((wg) => {
      wg.activeAgents.forEach((ag) => {
        map.set(ag.agentId, ag);
      });
    });
    return map;
  }, [topology.workspaceGroups]);

  const workspaceById = useMemo(() => {
    const map = new Map<string, BotGraphTopologyWorkspaceGroup>();
    topology.workspaceGroups.forEach((wg) => {
      if (wg.workspaceId) {
        map.set(wg.workspaceId, wg);
      }
    });
    return map;
  }, [topology.workspaceGroups]);

  const memberLabels = useMemo(() => {
    const record: Record<string, string> = {};
    topology.members.forEach((m) => {
      const clean = sanitizeOfficeLabel(m.name, "");
      if (clean) record[m.memberId] = clean;
    });
    return record;
  }, [topology.members]);

  const historyCountsByBot = useMemo(() => computeHistoryCountsByBot(topology), [topology]);

  const officeLayout = useMemo(() => {
    const subagents = topology.workspaceGroups.flatMap((wg) =>
      wg.activeAgents
        .filter((ag) => !ag.isArchived)
        .map((ag) => ({
          agentId: ag.agentId,
          title: sanitizeOfficeLabel(ag.title, t("botGraph.liveFallbackWorkspace")),
          ownerBotId: ag.ownerBotId,
          workspaceId: ag.workspaceId,
          runtimeStatus: ag.runtimeStatus,
          isArchived: ag.isArchived,
          hasPendingPermission: ag.pendingPermissions.length > 0,
        })),
    );

    const botInputs = topology.bots.map((bot) => ({
      nodeKey: bot.nodeKey,
      botId: bot.botId,
      name: sanitizeOfficeLabel(bot.name, t("botGraph.liveFallbackBot")),
      shortName: bot.shortName,
      roleLabel: bot.roleLabel ?? null,
      officeRoom: bot.officeRoom ?? null,
      roomKey: bot.roomKey ?? null,
      hostName: bot.hostName ?? topology.hostName ?? null,
      scope: bot.scope,
      hidden: bot.hidden,
      ownerMemberId: bot.ownerMemberId ?? null,
      isPrimaryPersonalBot: bot.isPrimaryPersonalBot === true,
      teamSlug: bot.teamSlug ?? null,
      status: bot.status,
      avatar: { color: bot.avatar?.color ?? null },
      activeTaskCount: bot.activeTaskCount,
      waitingPermissionCount: bot.waitingPermissionCount,
      needsReplyThreadCount: bot.needsReplyThreadCount,
    }));

    const resolveNodeToBotKey = buildTopologyNodeToBotResolver(topology);

    return computeOfficeLayout({
      bots: botInputs,
      edges: topology.edges,
      threads: topology.threads,
      tasks: topology.tasks,
      resolveNodeToBotKey,
      subagents,
      roomPresence: topology.roomPresence,
      groupBy,
      hostName: topology.hostName ?? null,
      memberLabels,
    });
  }, [topology, groupBy, memberLabels, t]);

  // Align archetype with Flow Graph (`BotGraphLiveView`) by filtering silent idle bots before `inferOrgArchetype`
  const resolvedArchetype = useMemo<BotGraphOrgArchetype>(() => {
    const liveWorkspaces = filterLiveWorkspaces(topology.workspaceGroups).visible;
    const activeVisibleBots = topology.bots.filter(
      (b) => b.hidden !== true && !isSilentIdleBot(b, liveWorkspaces),
    );
    if (activeVisibleBots.length === 0) {
      return officeLayout.archetype;
    }
    const resolveNodeToBotKey = buildTopologyNodeToBotResolver(topology);
    return inferOrgArchetype({
      bots: activeVisibleBots,
      edges: topology.edges,
      threads: topology.threads,
      tasks: topology.tasks,
      resolveNodeToBotKey,
    }).archetype;
  }, [topology, officeLayout.archetype]);

  useEffect(() => {
    if (officeLayout.groupBy.effective !== groupBy) {
      setGroupBy(officeLayout.groupBy.effective);
    }
  }, [officeLayout.groupBy.effective, groupBy]);

  const handleSelectOverflow = (slot: OfficeDeskSlot) => {
    if (slot.foldedIds.length === 0) return;
    const firstId = slot.foldedIds[0]!;
    const bot = botById.get(firstId);
    if (bot) {
      onSelect({ kind: "bot", bot });
      return;
    }
    const agent = agentById.get(firstId);
    if (agent) {
      onSelect({ kind: "agent", agent });
      return;
    }
    if (slot.botId) {
      const ownerBot = botById.get(slot.botId);
      if (ownerBot) onSelect({ kind: "bot", bot: ownerBot });
    }
  };

  const useFallbackList = compact || Platform.OS !== "web" || containerWidth < 640;
  const availableDims = officeLayout.groupBy.available;
  const isEmpty = officeLayout.rooms.length === 0;

  return (
    <View testID="bot-digital-office-view" style={styles.root}>
      <View
        testID="office-toolbar"
        style={[
          styles.toolbar,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <View style={styles.toolbarLeft}>
          {availableDims.length > 0 ? (
            <View
              testID="office-groupby-toggle"
              style={[
                styles.groupByWrap,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              {availableDims.map((dim) => {
                const active = officeLayout.groupBy.effective === dim;
                return (
                  <Pressable
                    key={dim}
                    testID={`office-groupby-${dim}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => {
                      setGroupBy(dim);
                      onGroupByChange?.(dim);
                    }}
                    style={[
                      styles.groupByBtn,
                      active && { backgroundColor: theme.colors.surface2 },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.groupByText,
                        {
                          color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                          fontWeight: active ? "600" : "400",
                        },
                      ]}
                    >
                      {getGroupByLabel(dim, t)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          <View
            testID="office-archetype-pill"
            style={[
              styles.metaPill,
              {
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Text style={[styles.metaPillText, { color: theme.colors.foreground }]}>
              {getArchetypeLabel(resolvedArchetype, t)}
            </Text>
          </View>
        </View>

        <View style={styles.toolbarRight}>
          <Text style={[styles.summaryStat, { color: theme.colors.foregroundMuted }]}>
            {translateCount(
              t,
              officeLayout.totals.rooms,
              "botGraph.officeSummaryRoomsOne",
              "botGraph.officeSummaryRooms",
            )}
          </Text>
          <Text style={[styles.summaryStat, { color: theme.colors.foregroundMuted }]}>
            {t("botGraph.officeSummaryActive", { count: officeLayout.totals.activeBots })}
          </Text>
          {officeLayout.totals.subagents > 0 ? (
            <Text style={[styles.summaryStat, { color: theme.colors.foregroundMuted }]}>
              {translateCount(
                t,
                officeLayout.totals.subagents,
                "botGraph.officeSummarySubagentsCountOne",
                "botGraph.officeSummarySubagents",
              )}
            </Text>
          ) : null}
          {officeLayout.totals.privateRooms > 0 ? (
            <Text style={[styles.summaryStat, { color: theme.colors.foregroundMuted }]}>
              {t("botGraph.officeSummaryPrivate", { count: officeLayout.totals.privateRooms })}
            </Text>
          ) : null}
        </View>
      </View>

      {isEmpty ? (
        <View
          testID="office-empty-state"
          style={[
            styles.emptyCard,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="Layers" size={20} color={theme.colors.foregroundMuted} />
          <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
            {t("botGraph.officeEmptyTitle")}
          </Text>
          <Text style={[styles.emptyBody, { color: theme.colors.foregroundMuted }]}>
            {t("botGraph.officeEmptyBody")}
          </Text>
        </View>
      ) : null}
      {!isEmpty && useFallbackList ? (
        <ScrollView
          style={styles.fallbackScroll}
          contentContainerStyle={styles.fallbackScrollContent}
        >
          <Text
            testID="office-fallback-hint"
            style={[styles.fallbackHintBar, { color: theme.colors.foregroundMuted }]}
          >
            {t("botGraph.officeFallbackHint")}
          </Text>
          <OfficeFallbackList
            layout={officeLayout}
            resolvedArchetype={resolvedArchetype}
            botById={botById}
            agentById={agentById}
            workspaceById={workspaceById}
            selectedKey={selectedKey}
            theme={theme}
            t={t}
            onSelectBot={(bot) => onSelect({ kind: "bot", bot })}
            onSelectAgent={(agent) => onSelect({ kind: "agent", agent })}
            onSelectOverflow={handleSelectOverflow}
          />
        </ScrollView>
      ) : null}
      {!isEmpty && !useFallbackList ? (
        <View
          testID="office-iso-stage"
          style={[
            styles.isoStage,
            {
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <View style={styles.legendRow}>
            <View style={styles.legendItem}>
              <View style={[styles.legendDot, { backgroundColor: theme.colors.statusSuccess }]} />
              <Text style={[styles.legendText, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.officeLegendRunning")}
              </Text>
            </View>
            <View style={styles.legendItem}>
              <View style={[styles.legendDot, { backgroundColor: theme.colors.statusWarning }]} />
              <Text style={[styles.legendText, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.officeLegendWaitingPermission")}
              </Text>
            </View>
            <View style={styles.legendItem}>
              <View
                style={[
                  styles.legendDot,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderWidth: 1.5,
                    borderColor: theme.colors.statusWarning,
                  },
                ]}
              />
              <Text style={[styles.legendText, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.officeLegendPending")}
              </Text>
            </View>
            <View style={styles.legendItem}>
              <View style={[styles.legendDot, { backgroundColor: theme.colors.foregroundMuted }]} />
              <Text style={[styles.legendText, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.officeLegendDelegationWaiting")}
              </Text>
            </View>
            <View style={styles.legendItem}>
              <View style={[styles.legendDot, { backgroundColor: theme.colors.statusDanger }]} />
              <Text style={[styles.legendText, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.officeLegendBlocked")}
              </Text>
            </View>
            <View style={styles.legendItem}>
              <Icon name="Lock" size={11} color={theme.colors.foregroundMuted} />
              <Text style={[styles.legendText, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.officeLegendPrivate")}
              </Text>
            </View>
          </View>

          <OfficeIsometricSvg
            layout={officeLayout}
            resolvedArchetype={resolvedArchetype}
            topology={topology}
            botById={botById}
            agentById={agentById}
            historyCountsByBot={historyCountsByBot}
            selectedKey={selectedKey}
            theme={theme}
            t={t}
            onSelectBot={(bot) => onSelect({ kind: "bot", bot })}
            onSelectAgent={(agent) => onSelect({ kind: "agent", agent })}
            onSelectOverflow={handleSelectOverflow}
            onOpenBotSchedules={onOpenBotSchedules}
            onOpenBotBlockedTasks={onOpenBotBlockedTasks}
          />

          <Text
            testID="office-canvas-hint"
            style={[styles.hintText, { color: theme.colors.foregroundMuted }]}
          >
            {t("botGraph.officeCanvasHint")}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    gap: 10,
    minWidth: 0,
    minHeight: 0,
  },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  toolbarLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  toolbarRight: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 10,
  },
  groupByWrap: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 8,
    padding: 2,
    gap: 2,
  },
  groupByBtn: {
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  groupByText: {
    fontSize: 11,
  },
  metaPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  metaPillText: {
    fontSize: 11,
    fontWeight: "500",
  },
  summaryStat: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  isoStage: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 8,
    minHeight: 320,
    overflow: "hidden",
  },
  legendRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 12,
  },
  legendItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  legendDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  legendText: {
    fontSize: 11,
  },
  hintText: {
    fontSize: 11,
    paddingTop: 2,
  },
  fallbackHintBar: {
    fontSize: 11,
    paddingHorizontal: 2,
  },
  emptyCard: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 24,
    paddingVertical: 40,
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    minHeight: 240,
  },
  emptyTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  emptyBody: {
    fontSize: 12,
    textAlign: "center",
    maxWidth: 320,
  },
  fallbackScroll: {
    flex: 1,
  },
  fallbackScrollContent: {
    gap: 8,
    paddingBottom: 12,
  },
  fallbackList: {
    gap: 10,
  },
  roomCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 8,
  },
  roomCardFrosted: {
    borderStyle: "dashed",
  },
  roomCardHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 6,
  },
  roomCardTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  roomCardTitle: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
  },
  roomCardSubtitle: {
    fontSize: 11,
  },
  fallbackPillRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  fallbackMetaPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  fallbackMetaText: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  fallbackSlotsWrap: {
    gap: 6,
  },
  fallbackSlotRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  fallbackSlotLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  avatarSwatch: {
    width: 10,
    height: 10,
    borderRadius: 5,
    flexShrink: 0,
  },
  fallbackSlotTextWrap: {
    flex: 1,
    minWidth: 0,
  },
  fallbackSlotLabel: {
    fontSize: 12,
    fontWeight: "500",
  },
  fallbackSlotRole: {
    fontSize: 11,
  },
  fallbackSlotRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
  },
});
