import React, { useEffect, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  computeOfficeLayout,
  type BotGraphOrgArchetype,
  type BotGraphTopologyAgentSummary,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyPayload,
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
import { computeContrastRatio, pickReadableForeground, withColorAlpha } from "./appearance.js";
import type { BotGraphSelection } from "./bot-graph-detail-drawer.js";
import {
  computeHistoryCountsByBot,
  computeLiveBotCornerBadges,
  formatOutgoingSummaryLabel,
  resolveOutgoingSummaryKind,
  sanitizeLiveText,
} from "./bot-graph-live-model.js";
import {
  translateCount,
  useTeamCollabTranslation,
  type TeamCollabTranslateFn,
} from "./messages.js";

const OFFICE_NARROW_BREAKPOINT = 390;
const ISO_KX = 0.62;
const ISO_KY = 0.31;
const ISO_WALL_HEIGHT = 44;
const ISO_GLASS_SOLID_RATIO = 0.38;
const ISO_FROSTED_WALL_HEIGHT = 46;
const ISO_SLAB_DEPTH = 14;
const ISO_PAD_X = 64;
const ISO_PAD_TOP = 84;
const ISO_PAD_BOTTOM = 52;

const BARE_OFFICE_ID_RE = /^(?:wks|bot|srv|thr|ag|mem)[-_][0-9a-zA-Z_-]{3,}$/i;

export interface BotDigitalOfficeViewProps {
  topology: BotGraphTopologyPayload;
  selectedKey: string | null;
  containerWidth: number;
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
  readonly frostedHatch: string;
  readonly wallBase: string;
  readonly wallBaseFrosted: string;
  readonly glassPane: string;
  readonly glassMullion: string;
  readonly glassRail: string;
  readonly signBg: string;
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
      inkSoft: "rgba(148, 163, 184, 0.36)",
      stageBg: theme.colors.surface0,
      slabTop: "#1f2937",
      slabLeft: "#111827",
      slabRight: "#172030",
      slabGrid: "rgba(148, 163, 184, 0.09)",
      corridorTop: "#273244",
      corridorStripe: "rgba(148, 163, 184, 0.16)",
      hubFloor: "#332a20",
      pantryFloor: "#1f3028",
      loungeFloor: "#242c38",
      activeFloorBase: "#202a3a",
      frostedFloor: "#26303d",
      frostedPane: "rgba(186, 204, 224, 0.34)",
      frostedFrame: "#64748b",
      frostedHatch: "rgba(226, 232, 240, 0.22)",
      wallBase: "#374151",
      wallBaseFrosted: "#3b4756",
      glassPane: "rgba(125, 175, 220, 0.22)",
      glassMullion: "#64748b",
      glassRail: "#94a3b8",
      signBg: "rgba(15, 23, 42, 0.92)",
      signBorder: "rgba(148, 163, 184, 0.35)",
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
    inkSoft: "rgba(71, 85, 105, 0.26)",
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
    frostedPane: "rgba(226, 236, 246, 0.72)",
    frostedFrame: "#7c8ea3",
    frostedHatch: "rgba(100, 116, 139, 0.18)",
    wallBase: "#d9d2c5",
    wallBaseFrosted: "#cfd7e2",
    glassPane: "rgba(173, 206, 234, 0.42)",
    glassMullion: "#6b7f96",
    glassRail: "#7f92a6",
    signBg: "rgba(255, 255, 255, 0.96)",
    signBorder: "rgba(100, 116, 139, 0.35)",
    signTitle: "#0f172a",
    signSub: "#475569",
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
    width += code > 127 ? size * 1.02 : size * 0.58;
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
    return t("botGraph.officeRoomDutyLoungeCount", { count: room.botOverflowCount });
  }
  if (room.groupKey === "workspace:active-agents") {
    return t("botGraph.officeRoomActiveAgents");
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
    return t("botGraph.officeRoomMembersCount", { count: room.botCount });
  }
  if (room.roomKind === "duty_lounge") {
    return t("botGraph.officeOverflowSummaryNote", { count: room.botOverflowCount });
  }
  const parts: string[] = [];
  if (room.botCount > 0) {
    parts.push(t("botGraph.officeRoomMembersCount", { count: room.botCount }));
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
      parts.push(t("botGraph.officeRoomSubagentsCount", { count: room.subagentCount }));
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
  if (normalized === "blocked" || normalized === "error" || normalized === "waiting_permission") {
    return t("botGraph.officeStatusBlocked");
  }
  if (normalized === "needs_input") return t("botGraph.officeStatusPending");
  if (normalized === "running") return t("botGraph.officeStatusRunning");
  if (normalized === "paused") return t("botGraph.officeStatusPaused");
  return t("botGraph.officeStatusIdle");
}

function resolveDeskStatusTone(
  status: string | null | undefined,
  theme: PluginHostProps["theme"],
): "blocked" | "pending" | "running" | "idle" {
  const normalized = (status ?? "idle").trim().toLowerCase();
  if (
    normalized === "blocked" ||
    normalized === "error" ||
    normalized === "waiting_permission" ||
    normalized === "failed"
  ) {
    return "blocked";
  }
  if (normalized === "needs_input") return "pending";
  if (normalized === "running") return "running";
  void theme;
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
  const glassFill = isFrosted ? "url(#office-frosted-hatch)" : palette.glassPane;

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
      stroke: palette.inkSoft,
      strokeWidth: 0.95,
      strokeLinejoin: "round",
    }),
    React.createElement("polygon", {
      points: iso.points([m1, m2, t2, t1]),
      fill: glassFill,
      stroke: isFrosted ? palette.frostedFrame : palette.glassMullion,
      strokeWidth: 0.9,
      strokeLinejoin: "round",
    }),
    ...mullions,
    React.createElement("line", {
      x1: t1[0],
      y1: t1[1],
      x2: t2[0],
      y2: t2[1],
      stroke: isFrosted ? palette.frostedFrame : palette.glassRail,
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
    // Crisp whiteboard on upper edge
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

function renderRoomSign(
  room: OfficeRoomLayout,
  archetype: BotGraphOrgArchetype,
  iso: ReturnType<typeof buildIsoProjector>,
  palette: IsoPalette,
  theme: PluginHostProps["theme"],
  t: TeamCollabTranslateFn,
): React.ReactElement {
  const b = room.bounds;
  const title = resolveRoomDisplayTitle(room, archetype, t);
  const subtitle = resolveRoomSubtitle(room, t);
  const isFrosted = room.frosted || room.roomKind === "private_frosted";
  const accentHex = isFrosted
    ? palette.frostedFrame
    : resolveAccentHex(room.accentColor, palette.isDark, theme.colors.accent);

  const [sx, sy] = iso.project(b.x + b.width * 0.52, b.y + 2, ISO_WALL_HEIGHT + 18);
  const displayTitle = truncateLabel(title, 28);
  const displaySub = subtitle && !isFrosted ? truncateLabel(subtitle, 34) : "";
  const maxW = Math.max(
    estimateTextWidth(displayTitle, 10.5),
    displaySub ? estimateTextWidth(displaySub, 10) : 0,
  );
  const pillW = Math.min(256, Math.max(84, maxW + 22));
  const pillH = displaySub ? 31 : 21;

  return React.createElement(
    "g",
    {
      key: `${room.roomId}:sign`,
      transform: `translate(${sx.toFixed(1)}, ${sy.toFixed(1)})`,
      style: { pointerEvents: "none" },
    },
    React.createElement("rect", {
      x: -pillW / 2,
      y: -pillH / 2,
      width: pillW,
      height: pillH,
      rx: 6,
      fill: palette.signBg,
      stroke: isFrosted ? palette.frostedFrame : accentHex,
      strokeWidth: 1.15,
    }),
    React.createElement("rect", {
      x: -pillW / 2,
      y: -pillH / 2,
      width: 3.5,
      height: pillH,
      rx: 2,
      fill: accentHex,
    }),
    React.createElement(
      "text",
      {
        x: -pillW / 2 + 10,
        y: displaySub ? -2 : 3.5,
        fontSize: 10.5,
        fontWeight: 600,
        fill: palette.signTitle,
        textAnchor: "start",
      },
      displayTitle,
    ),
    displaySub
      ? React.createElement(
          "text",
          {
            x: -pillW / 2 + 10,
            y: 10.5,
            fontSize: 10,
            fontWeight: 400,
            fill: palette.signSub,
            textAnchor: "start",
          },
          displaySub,
        )
      : null,
  );
}

function renderFrostedRoomOverlay(
  room: OfficeRoomLayout,
  iso: ReturnType<typeof buildIsoProjector>,
  palette: IsoPalette,
  theme: PluginHostProps["theme"],
  t: TeamCollabTranslateFn,
): React.ReactElement {
  const b = room.bounds;
  const safe = resolveStrictPresenceFields(room.presence);
  const [cx, cy] = iso.project(b.x + b.width * 0.5, b.y + b.height * 0.52, 8);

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
  const displaySummary = truncateLabel(summaryLine, 38);
  const subtitleText = truncateLabel(t("botGraph.officeRoomPrivateSubtitle"), 38);
  const titleText = truncateLabel(safe.memberDisplayName || t("botGraph.officeRoomPrivate"), 22);
  const cardW = Math.min(
    260,
    Math.max(
      148,
      estimateTextWidth(displaySummary, 10) + 22,
      estimateTextWidth(subtitleText, 10) + 22,
      estimateTextWidth(titleText, 10) + 36,
    ),
  );
  const cardH = safe.memberDisplayName ? 54 : 52;
  let summaryFill = palette.signSub;
  if (safe.blockedCount > 0) {
    summaryFill = theme.colors.statusDanger;
  } else if (safe.hasPendingReply) {
    summaryFill = theme.colors.statusWarning;
  }

  return React.createElement(
    "g",
    {
      key: `${room.roomId}:presence-overlay`,
      "data-testid": `office-private-room-${room.roomKey}`,
      "aria-disabled": "true",
      role: "group",
      "aria-label":
        `${t("botGraph.officeRoomPrivate")} ${safe.memberDisplayName} ${summaryLine}`.trim(),
      transform: `translate(${cx.toFixed(1)}, ${cy.toFixed(1)})`,
      style: { pointerEvents: "none" },
    },
    React.createElement("rect", {
      x: -cardW / 2,
      y: -cardH / 2,
      width: cardW,
      height: cardH,
      rx: 8,
      fill: palette.signBg,
      stroke: palette.frostedFrame,
      strokeWidth: 1,
      strokeDasharray: "3 2",
      opacity: 0.94,
    }),
    // Crisp lock glyph
    React.createElement("rect", {
      x: -cardW / 2 + 10,
      y: -cardH / 2 + 11,
      width: 9,
      height: 7,
      rx: 1.5,
      fill: "none",
      stroke: palette.frostedFrame,
      strokeWidth: 1.2,
    }),
    React.createElement("path", {
      d: `M${-cardW / 2 + 12} ${-cardH / 2 + 11} v-2.5 a2.5 2.5 0 0 1 5 0 v2.5`,
      fill: "none",
      stroke: palette.frostedFrame,
      strokeWidth: 1.2,
    }),
    React.createElement(
      "text",
      {
        x: -cardW / 2 + 24,
        y: -cardH / 2 + 17.5,
        fontSize: 10,
        fontWeight: 600,
        fill: palette.signTitle,
      },
      titleText,
    ),
    React.createElement(
      "text",
      {
        x: -cardW / 2 + 10,
        y: -cardH / 2 + 32,
        fontSize: 10,
        fontWeight: 500,
        fill: summaryFill,
      },
      displaySummary,
    ),
    React.createElement(
      "text",
      {
        x: -cardW / 2 + 10,
        y: -cardH / 2 + 45,
        fontSize: 10,
        fontWeight: 400,
        fill: palette.signSub,
      },
      subtitleText,
    ),
  );
}

function OfficeIsometricSvg({
  layout,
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
  const palette = useMemo(() => buildIsoPalette(theme), [theme]);
  const iso = useMemo(() => buildIsoProjector(layout.floor), [layout.floor]);
  const vb = iso.viewBox;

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

  const renderDeskSlot = (room: OfficeRoomLayout, slot: OfficeDeskSlot): React.ReactElement => {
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
    const tone = resolveDeskStatusTone(slot.status, theme);
    let screenColor = palette.isDark ? "#475569" : "#a8bed6";
    if (tone === "running") screenColor = theme.colors.statusSuccess;
    else if (tone === "blocked") screenColor = theme.colors.statusDanger;
    else if (tone === "pending") screenColor = theme.colors.statusWarning;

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
      let badgeLabel = t("botGraph.officeRoomDutyLoungeCount", { count: slot.overflowCount });
      if (slot.kind === "subagent_overflow") {
        badgeLabel = t("botGraph.officeRoomOverflowDesk", { count: slot.overflowCount });
      } else if (room.roomKind === "pantry") {
        badgeLabel = t("botGraph.officeRoomPantryOverflow", { count: slot.overflowCount });
      }
      const bw = Math.min(138, Math.max(84, estimateTextWidth(badgeLabel, 10) + 18));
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
        React.createElement(
          "g",
          { transform: `translate(${cx.toFixed(1)}, ${(cy - 12).toFixed(1)})` },
          React.createElement("rect", {
            x: -bw / 2,
            y: -11,
            width: bw,
            height: 21,
            rx: 10,
            fill: palette.signBg,
            stroke: accentHex,
            strokeWidth: 1.2,
          }),
          React.createElement(
            "text",
            {
              x: 0,
              y: 3,
              textAnchor: "middle",
              fontSize: 10,
              fontWeight: 600,
              fill: palette.signTitle,
            },
            truncateLabel(badgeLabel, 18),
          ),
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
    const displayLabel = truncateLabel(rawLabel, isSubagent ? 16 : 14);
    const labelW = Math.min(126, Math.max(44, estimateTextWidth(displayLabel, 10) + 14));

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

    const statusBadgeText = (() => {
      if (badges?.status.kind === "blocked") return `!${badges.status.count}`;
      if (badges?.status.kind === "pending") {
        return t("botGraph.officeBadgePendingShort", { count: badges.status.count });
      }
      if (tone === "blocked") return "!";
      if (tone === "pending") return "?";
      return null;
    })();

    let statusBadgeColor = theme.colors.statusSuccess;
    if (tone === "blocked" || badges?.status.kind === "blocked") {
      statusBadgeColor = theme.colors.statusDanger;
    } else if (tone === "pending" || badges?.status.kind === "pending") {
      statusBadgeColor = theme.colors.statusWarning;
    }

    const screenP0 = iso.project(deskX + deskW * 0.3, deskY + 8, 17);
    const screenP1 = iso.project(deskX + deskW * 0.72, deskY + 8, 17);
    const screenP2 = iso.project(deskX + deskW * 0.72, deskY + 8, 28);
    const screenP3 = iso.project(deskX + deskW * 0.3, deskY + 8, 28);

    let scheduleText: string | null = null;
    if (badges?.firstScheduleTime) {
      scheduleText =
        badges.extraScheduleCount > 0
          ? `${badges.firstScheduleTime} +${badges.extraScheduleCount}`
          : badges.firstScheduleTime;
    }

    let statusBadgeEl: React.ReactElement | null = null;
    if (statusBadgeText) {
      const badgeW = Math.max(18, estimateTextWidth(statusBadgeText, 10) + 10);
      statusBadgeEl = React.createElement(
        "g",
        {
          "data-testid": `office-badge-status-${slot.botId ?? slot.agentId ?? slot.slotIndex}`,
          transform: `translate(${(dxCenter + 16).toFixed(1)}, ${(dyCenter - 25).toFixed(1)})`,
        },
        React.createElement("rect", {
          x: -badgeW / 2,
          y: -9,
          width: badgeW,
          height: 17,
          rx: 8.5,
          fill: statusBadgeColor,
          stroke: palette.signBg,
          strokeWidth: 1.1,
        }),
        React.createElement(
          "text",
          {
            x: 0,
            y: 3,
            textAnchor: "middle",
            fontSize: 10,
            fontWeight: 600,
            fill: pickReadableForeground(statusBadgeColor, theme.colors.accentForeground),
          },
          statusBadgeText,
        ),
      );
    } else if (tone === "running") {
      statusBadgeEl = React.createElement("circle", {
        cx: px + 8,
        cy: py - (isSubagent ? 26 : 30),
        r: 3.6,
        fill: theme.colors.statusSuccess,
        stroke: palette.signBg,
        strokeWidth: 1.2,
      });
    }

    const schedulePillW = scheduleText ? Math.max(40, estimateTextWidth(scheduleText, 10) + 12) : 0;
    const displayOutgoing = outgoingText ? truncateLabel(outgoingText, 18) : null;
    const outgoingPillW = displayOutgoing
      ? Math.min(122, Math.max(44, estimateTextWidth(displayOutgoing, 10) + 12))
      : 0;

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
      // Selection floor halo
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
      // Shadow under desk
      React.createElement("polygon", {
        points: iso.points([
          iso.project(deskX + 2, deskY + 2, 0),
          iso.project(deskX + deskW + 2, deskY + 2, 0),
          iso.project(deskX + deskW + 2, deskY + deskD + 2, 0),
          iso.project(deskX + 2, deskY + deskD + 2, 0),
        ]),
        fill: palette.shadow,
      }),
      // Desk body + legs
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
      // Monitor frame + status screen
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
        points: iso.points([screenP0, screenP1, screenP2, screenP3]),
        fill: screenColor,
        stroke: palette.ink,
        strokeWidth: 0.65,
      }),
      // Chair cushion tinted by avatar.color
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
      // Little character tinted by avatar.color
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
      // Nameplate pill
      React.createElement(
        "g",
        { transform: `translate(${px.toFixed(1)}, ${(py + 12).toFixed(1)})` },
        React.createElement("rect", {
          x: -labelW / 2,
          y: -8,
          width: labelW,
          height: 16,
          rx: 8,
          fill: palette.signBg,
          stroke: isSelected ? theme.colors.accent : accentHex,
          strokeWidth: isSelected ? 1.5 : 1,
        }),
        React.createElement(
          "text",
          {
            x: 0,
            y: 3.2,
            textAnchor: "middle",
            fontSize: 10,
            fontWeight: 600,
            fill: palette.signTitle,
          },
          displayLabel,
        ),
      ),
      // Top-left corner badge: upcoming schedule time
      scheduleText
        ? React.createElement(
            "g",
            {
              "data-testid": `office-badge-schedule-${slot.botId}`,
              transform: `translate(${(dxCenter - 26).toFixed(1)}, ${(dyCenter - 24).toFixed(1)})`,
              onClick: (ev: { stopPropagation?: () => void }) => {
                if (bot && onOpenBotSchedules) {
                  ev.stopPropagation?.();
                  onOpenBotSchedules(bot);
                }
              },
              style: { cursor: onOpenBotSchedules ? "pointer" : "default" },
            },
            React.createElement("rect", {
              x: -schedulePillW / 2,
              y: -8.5,
              width: schedulePillW,
              height: 16,
              rx: 8,
              fill: palette.signBg,
              stroke: theme.colors.border,
              strokeWidth: 0.9,
            }),
            React.createElement(
              "text",
              {
                x: 0,
                y: 3,
                textAnchor: "middle",
                fontSize: 10,
                fontWeight: 500,
                fill: palette.signSub,
              },
              scheduleText,
            ),
          )
        : null,
      // Top-right corner badge: blocked / pending / running status
      statusBadgeEl,
      // Bottom-right corner badge: outgoing / blocked summary
      displayOutgoing
        ? React.createElement(
            "g",
            {
              "data-testid": `office-badge-outgoing-${slot.botId}`,
              transform: `translate(${(dxCenter + 22).toFixed(1)}, ${(dyCenter + 19).toFixed(1)})`,
              onClick: (ev: { stopPropagation?: () => void }) => {
                if (outgoingKind === "blocked" && bot && onOpenBotBlockedTasks) {
                  ev.stopPropagation?.();
                  onOpenBotBlockedTasks(bot);
                }
              },
              style: {
                cursor: outgoingKind === "blocked" && onOpenBotBlockedTasks ? "pointer" : "default",
              },
            },
            React.createElement("rect", {
              x: -outgoingPillW / 2,
              y: -8,
              width: outgoingPillW,
              height: 15.5,
              rx: 7.5,
              fill: palette.signBg,
              stroke: outgoingKind === "blocked" ? theme.colors.statusDanger : theme.colors.border,
              strokeWidth: 0.9,
            }),
            React.createElement(
              "text",
              {
                x: 0,
                y: 3,
                textAnchor: "middle",
                fontSize: 10,
                fontWeight: 500,
                fill: outgoingKind === "blocked" ? theme.colors.statusDanger : palette.signSub,
              },
              displayOutgoing,
            ),
          )
        : null,
    );
  };

  return React.createElement(
    "svg",
    {
      "data-testid": "office-iso-svg",
      width: "100%",
      viewBox: `${vb.x.toFixed(1)} ${vb.y.toFixed(1)} ${vb.width.toFixed(1)} ${vb.height.toFixed(1)}`,
      preserveAspectRatio: "xMidYMid meet",
      style: {
        display: "block",
        width: "100%",
        height: "auto",
        maxHeight: 640,
        backgroundColor: palette.stageBg,
      },
    },
    React.createElement(
      "defs",
      null,
      React.createElement(
        "pattern",
        {
          id: "office-frosted-hatch",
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
    // Elevated 3D floorplate slab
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
    // Parametric isometric grid lines
    ...gridLines,
    // Corridors between bands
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
    // Room floors, back walls, furniture, desks, front glass walls
    ...sortedRooms.map((room) => {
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
      const sortedDesks = [...room.desks].sort((a, bSlot) => a.x + a.y - (bSlot.x + bSlot.y));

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
          stroke: isFrosted ? palette.frostedFrame : withColorAlpha(accentHex, 0.35),
          strokeWidth: isFrosted ? 1.1 : 0.9,
          strokeDasharray: isFrosted ? "4 3" : undefined,
        }),
        ...backWalls.map((seg) => renderPartitionWall(seg, iso, palette, accentHex, false)),
        renderRoomFurniture(room, iso, palette, theme),
        ...sortedDesks.map((slot) => renderDeskSlot(room, slot)),
        ...frontWalls.map((seg) => renderPartitionWall(seg, iso, palette, accentHex, true)),
        isFrosted ? renderFrostedRoomOverlay(room, iso, palette, theme, t) : null,
      );
    }),
    // Room sign badges rendered cleanly above walls
    ...sortedRooms.map((room) => renderRoomSign(room, layout.archetype, iso, palette, theme, t)),
  );
}

function OfficeFallbackList({
  layout,
  botById,
  agentById,
  selectedKey,
  theme,
  t,
  onSelectBot,
  onSelectAgent,
  onSelectOverflow,
}: {
  layout: OfficeLayoutResult;
  botById: ReadonlyMap<string, BotGraphTopologyBotNode>;
  agentById: ReadonlyMap<string, BotGraphTopologyAgentSummary>;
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
      const title = resolveRoomDisplayTitle(room, layout.archetype, t);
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
          pills.push(
            <View
              key="blocked"
              style={[
                styles.fallbackMetaPill,
                {
                  backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.12),
                  borderColor: withColorAlpha(theme.colors.statusDanger, 0.38),
                },
              ]}
            >
              <Text style={[styles.fallbackMetaText, { color: theme.colors.statusDanger }]}>
                {t("botGraph.officeRoomPrivateBlocked", { count: safe.blockedCount })}
              </Text>
            </View>,
          );
        }
        if (safe.hasPendingReply) {
          pills.push(
            <View
              key="reply"
              style={[
                styles.fallbackMetaPill,
                {
                  backgroundColor: withColorAlpha(theme.colors.statusWarning, 0.12),
                  borderColor: withColorAlpha(theme.colors.statusWarning, 0.38),
                },
              ]}
            >
              <Text style={[styles.fallbackMetaText, { color: theme.colors.statusWarning }]}>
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

        // Strictly non-interactive frosted placeholder card (no Pressable, no onPress).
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
                backgroundColor: withColorAlpha(theme.colors.surface2, 0.72),
                borderColor: theme.colors.border,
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
            {room.desks.map((slot) => {
              const bot = slot.botId ? botById.get(slot.botId) : undefined;
              const agent = slot.agentId ? agentById.get(slot.agentId) : undefined;
              const isSelected = Boolean(
                selectedKey &&
                ((slot.botId && selectedKey === `bot:${slot.botId}`) ||
                  (slot.agentId && selectedKey === `agent:${slot.agentId}`)),
              );
              const tone = resolveDeskStatusTone(slot.status, theme);
              const slotAccent = resolveAccentHex(slot.avatarColor, isDark, accentHex);
              const isOverflow =
                slot.kind === "subagent_overflow" || slot.kind === "duty_lounge_overflow";
              let slotLabel: string;
              if (isOverflow) {
                if (slot.kind === "subagent_overflow") {
                  slotLabel = t("botGraph.officeRoomOverflowDesk", { count: slot.overflowCount });
                } else if (room.roomKind === "pantry") {
                  slotLabel = t("botGraph.officeRoomPantryOverflow", { count: slot.overflowCount });
                } else {
                  slotLabel = t("botGraph.officeRoomDutyLoungeCount", {
                    count: slot.overflowCount,
                  });
                }
              } else {
                const fallbackName =
                  slot.kind === "subagent"
                    ? t("botGraph.liveFallbackWorkspace")
                    : t("botGraph.liveFallbackBot");
                slotLabel = sanitizeOfficeLabel(slot.label, fallbackName);
              }
              let dotColor = theme.colors.foregroundMuted;
              if (tone === "blocked") dotColor = theme.colors.statusDanger;
              else if (tone === "pending") dotColor = theme.colors.statusWarning;
              else if (tone === "running") dotColor = theme.colors.statusSuccess;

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
                          style={[styles.fallbackSlotRole, { color: theme.colors.foregroundMuted }]}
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
                          style={[styles.fallbackMetaText, { color: theme.colors.foregroundMuted }]}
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
            })}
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

    return computeOfficeLayout({
      bots: botInputs,
      edges: topology.edges,
      subagents,
      roomPresence: topology.roomPresence,
      groupBy,
      hostName: topology.hostName ?? null,
      memberLabels,
    });
  }, [topology, groupBy, memberLabels, t]);

  // Keep local state aligned if the selected dimension becomes hidden (e.g. single host switch)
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

  const useFallbackList = Platform.OS !== "web" || containerWidth <= OFFICE_NARROW_BREAKPOINT;
  const availableDims = officeLayout.groupBy.available;
  const isEmpty = officeLayout.rooms.length === 0;

  return (
    <View testID="bot-digital-office-view" style={styles.root}>
      {/* Controls & summary bar */}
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
              {getArchetypeLabel(officeLayout.archetype, t)}
            </Text>
          </View>
        </View>

        <View style={styles.toolbarRight}>
          <Text style={[styles.summaryStat, { color: theme.colors.foregroundMuted }]}>
            {t("botGraph.officeSummaryRooms", { count: officeLayout.totals.rooms })}
          </Text>
          <Text style={[styles.summaryStat, { color: theme.colors.foregroundMuted }]}>
            {t("botGraph.officeSummaryActive", { count: officeLayout.totals.activeBots })}
          </Text>
          {officeLayout.totals.subagents > 0 ? (
            <Text style={[styles.summaryStat, { color: theme.colors.foregroundMuted }]}>
              {t("botGraph.officeSummarySubagents", { count: officeLayout.totals.subagents })}
            </Text>
          ) : null}
          {officeLayout.totals.privateRooms > 0 ? (
            <Text style={[styles.summaryStat, { color: theme.colors.foregroundMuted }]}>
              {t("botGraph.officeSummaryPrivate", { count: officeLayout.totals.privateRooms })}
            </Text>
          ) : null}
        </View>
      </View>

      {/* Main viewport: Web 2.5D isometric SVG or narrow/native fallback cards */}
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
          <OfficeFallbackList
            layout={officeLayout}
            botById={botById}
            agentById={agentById}
            selectedKey={selectedKey}
            theme={theme}
            t={t}
            onSelectBot={(bot) => onSelect({ kind: "bot", bot })}
            onSelectAgent={(agent) => onSelect({ kind: "agent", agent })}
            onSelectOverflow={handleSelectOverflow}
          />
          <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
            {t("botGraph.officeFallbackHint")}
          </Text>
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
                {t("botGraph.officeLegendPending")}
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
    gap: 10,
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
