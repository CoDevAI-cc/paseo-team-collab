import React, { useId, useMemo, useState } from "react";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import type {
  BotGraphOrgArchetype,
  BotGraphTopologyAgentSummary,
  BotGraphTopologyBotNode,
  BotGraphTopologyPayload,
  BotGraphTopologyWorkspaceGroup,
  OfficeDeskSlot,
  OfficeLayoutResult,
  OfficeRoomLayout,
} from "../shared/contracts.js";
import { resolveIdentityForeground, type IdentityColorName } from "../shared/identity-palette.js";
import { pickReadableForeground } from "./appearance.js";
import { BOT_PRESET_SVGS } from "./bot-avatars.js";
import {
  classifyAgentStatusBucket,
  classifyBotStatusBucket,
  computeProgressCounts,
  type CommandCenterProgressCounts,
  type CommandCenterStatusBucket,
} from "./bot-command-center-model.js";
import type { CommandCenterPalette } from "./bot-command-center-theme.js";
import {
  computeLiveBotCornerBadges,
  formatOutgoingSummaryLabel,
  getBotDisplayShortLabel,
  sanitizeLiveText,
} from "./bot-graph-live-model.js";
import { translateCount, type TeamCollabTranslateFn } from "./messages.js";

const OFFICE_W = 1320;
const BARE_OFFICE_ID_RE = /^(?:wks|bot|srv|thr|ag|mem)[-_][0-9a-zA-Z_-]{3,}$/i;

export interface CartoonDigitalOfficeSvgProps {
  layout: OfficeLayoutResult;
  resolvedArchetype: BotGraphOrgArchetype;
  topology: BotGraphTopologyPayload;
  botById: ReadonlyMap<string, BotGraphTopologyBotNode>;
  historyCountsByBot: ReadonlyMap<string, number>;
  selectedKey: string | null;
  palette: CommandCenterPalette;
  theme: PluginHostProps["theme"];
  motionEnabled: boolean;
  t: TeamCollabTranslateFn;
  onSelectBot(bot: BotGraphTopologyBotNode): void;
  onSelectAgent(agent: BotGraphTopologyAgentSummary): void;
  onSelectWorkspace?(workspace: BotGraphTopologyWorkspaceGroup): void;
  onSelectOverflow(slot: OfficeDeskSlot): void;
  onOpenBotSchedules?(bot: BotGraphTopologyBotNode): void;
  onOpenBotBlockedTasks?(bot: BotGraphTopologyBotNode): void;
}

interface OfficeWarmPalette {
  readonly isDark: boolean;
  readonly shellBg: string;
  readonly tierFloor: string;
  readonly tierFloorAlt: string;
  readonly tierBorder: string;
  readonly wallTrim: string;
  readonly corridorBg: string;
  readonly deskTop: string;
  readonly deskSide: string;
  readonly deskRim: string;
  readonly chair: string;
  readonly skinPalette: readonly string[];
  readonly hairPalette: readonly string[];
  readonly shirtColors: Readonly<Record<CommandCenterStatusBucket, string>>;
  readonly rugCoo: string;
  readonly rugCto: string;
  readonly rugOps: string;
  readonly rugCmo: string;
  readonly rugSub: readonly string[];
  readonly rugBlk: string;
  readonly plantLeaf1: string;
  readonly plantLeaf2: string;
  readonly pot: string;
  readonly whiteboard: string;
  readonly wbFrame: string;
  readonly archiveBg: string;
  readonly archiveCardBg: string;
  readonly bubbleBg: string;
  readonly bubbleBd: string;
  readonly laptop: string;
  readonly laptopScreen: string;
  readonly lampCap: string;
  readonly lampGlow: string;
  readonly screenGlow: string;
  readonly textMain: string;
  readonly textSub: string;
  readonly badgeBg: string;
  readonly frostedStroke: string;
  readonly frostedHatch: string;
  readonly frostedBg: string;
  readonly ownerDeskFill: string;
  readonly ownerText: string;
  readonly ownerSub: string;
  readonly floorChipBg: string;
  readonly floorChipText: string;
  readonly ok: string;
  readonly okInk: string;
  readonly run: string;
  readonly runInk: string;
  readonly warn: string;
  readonly warnInk: string;
  readonly bad: string;
  readonly badInk: string;
  readonly hubRing: string;
  readonly tooltipBg: string;
  readonly tooltipBorder: string;
}

interface TooltipState {
  readonly title: string;
  readonly subtitle: string;
  readonly hint: string;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly bucket: CommandCenterStatusBucket | null;
}

interface WorkerEntry {
  readonly agent: BotGraphTopologyAgentSummary;
  readonly workspace: BotGraphTopologyWorkspaceGroup;
  readonly bucket: CommandCenterStatusBucket;
  readonly title: string;
  readonly shortLabel: string;
  readonly statusLabel: string;
  readonly projectLabel: string;
  readonly branchLabel: string;
  readonly workspaceLabel: string;
}

interface ProjectGroup {
  readonly key: string;
  readonly label: string;
  readonly workspaces: BotGraphTopologyWorkspaceGroup[];
  readonly workers: WorkerEntry[];
  readonly counts: CommandCenterProgressCounts;
  readonly hasBlocked: boolean;
  readonly hasRunning: boolean;
  readonly ownerBotIds: Set<string>;
}

interface BotZoneGroup {
  readonly zoneKey: string;
  readonly title: string;
  readonly accentHex: string;
  readonly rug: string;
  readonly bot: BotGraphTopologyBotNode | null;
  readonly projects: ProjectGroup[];
}

function buildWarmPalette(palette: CommandCenterPalette): OfficeWarmPalette {
  if (palette.isDark) {
    return {
      isDark: true,
      shellBg: "#1c1816",
      tierFloor: "#27211d",
      tierFloorAlt: "#242022",
      tierBorder: "rgba(244, 214, 172, 0.22)",
      wallTrim: "#3a3028",
      corridorBg: "#1f1b19",
      deskTop: "#5b4331",
      deskSide: "#3f2e22",
      deskRim: "#755840",
      chair: "#374151",
      skinPalette: ["#f0c6a4", "#e8b996", "#f4d1b5", "#dfb08c"],
      hairPalette: ["#3b2a22", "#52392b", "#2c303a", "#6b4730", "#443548"],
      shirtColors: { run: "#0ea5e9", bad: "#dc6464", warn: "#d99b26", ok: "#488d70" },
      rugCoo: "rgba(180, 120, 68, 0.16)",
      rugCto: "rgba(92, 118, 172, 0.15)",
      rugOps: "rgba(54, 128, 128, 0.16)",
      rugCmo: "rgba(138, 116, 168, 0.15)",
      rugSub: [
        "rgba(72, 110, 152, 0.16)",
        "rgba(110, 96, 150, 0.15)",
        "rgba(66, 128, 116, 0.15)",
        "rgba(156, 118, 70, 0.15)",
      ],
      rugBlk: "rgba(220, 100, 100, 0.19)",
      plantLeaf1: "#3b825f",
      plantLeaf2: "#56a67d",
      pot: "#a66d4f",
      whiteboard: "#2b3340",
      wbFrame: "#6a5b4e",
      archiveBg: "#211c18",
      archiveCardBg: "#2a2420",
      bubbleBg: "#1f2633",
      bubbleBd: "rgba(244, 224, 188, 0.30)",
      laptop: "#cbd5e1",
      laptopScreen: "#111827",
      lampCap: "#e6b15c",
      lampGlow: "rgba(255, 210, 130, 0.22)",
      screenGlow: "rgba(96, 165, 250, 0.18)",
      textMain: "#f5efe6",
      textSub: "#d6c8b6",
      badgeBg: "rgba(30, 24, 20, 0.90)",
      frostedStroke: "#94a3b8",
      frostedHatch: "rgba(226, 232, 240, 0.16)",
      frostedBg: "rgba(42, 50, 62, 0.72)",
      ownerDeskFill: "#654935",
      ownerText: "#fff7eb",
      ownerSub: "#ebd8c2",
      floorChipBg: "#4a3d31",
      floorChipText: "#fff8ec",
      ok: "#34d399",
      okInk: "#6ee7b7",
      run: "#60a5fa",
      runInk: "#93c5fd",
      warn: "#fbbf24",
      warnInk: "#fcd34d",
      bad: "#f87171",
      badInk: "#fca5a5",
      hubRing: palette.ownerRingStroke,
      tooltipBg: "#191c22",
      tooltipBorder: "rgba(244, 214, 172, 0.38)",
    };
  }
  return {
    isDark: false,
    shellBg: "#efe7d8",
    tierFloor: "#faf4e9",
    tierFloorAlt: "#f6eee1",
    tierBorder: "rgba(128, 102, 70, 0.24)",
    wallTrim: "#e0d2bc",
    corridorBg: "#eae0ce",
    deskTop: "#d7b38a",
    deskSide: "#b88f62",
    deskRim: "#e4c7a3",
    chair: "#7c8a99",
    skinPalette: ["#f3c9a7", "#eab995", "#f7d6bc", "#e3b38d"],
    hairPalette: ["#4a3529", "#614332", "#343942", "#7c5236", "#4d3c52"],
    shirtColors: { run: "#0284c7", bad: "#c13538", warn: "#b4690e", ok: "#1b7f56" },
    rugCoo: "rgba(196, 132, 76, 0.14)",
    rugCto: "rgba(72, 104, 166, 0.12)",
    rugOps: "rgba(46, 128, 124, 0.13)",
    rugCmo: "rgba(126, 98, 162, 0.12)",
    rugSub: [
      "rgba(56, 104, 162, 0.12)",
      "rgba(104, 90, 152, 0.11)",
      "rgba(46, 128, 112, 0.11)",
      "rgba(166, 118, 56, 0.12)",
    ],
    rugBlk: "rgba(193, 53, 56, 0.13)",
    plantLeaf1: "#3d8f66",
    plantLeaf2: "#5cb082",
    pot: "#c07f5b",
    whiteboard: "#f8fafc",
    wbFrame: "#b09778",
    archiveBg: "#efe6d5",
    archiveCardBg: "#faf5ec",
    bubbleBg: "#fffdf8",
    bubbleBd: "rgba(128, 102, 70, 0.30)",
    laptop: "#64748b",
    laptopScreen: "#1e293b",
    lampCap: "#e09e3e",
    lampGlow: "rgba(255, 198, 105, 0.25)",
    screenGlow: "rgba(14, 165, 233, 0.15)",
    textMain: "#2b231b",
    textSub: "#57483a",
    badgeBg: "rgba(255, 252, 245, 0.94)",
    frostedStroke: "#64748b",
    frostedHatch: "rgba(100, 116, 139, 0.16)",
    frostedBg: "rgba(232, 238, 246, 0.80)",
    ownerDeskFill: "#d2ad83",
    ownerText: "#2b2016",
    ownerSub: "#4e3c2c",
    floorChipBg: "#7a5e40",
    floorChipText: "#fff8ec",
    ok: "#046c4e",
    okInk: "#045c42",
    run: "#0369a1",
    runInk: "#0c4a6e",
    warn: "#b45309",
    warnInk: "#78350f",
    bad: "#b91c1c",
    badInk: "#881313",
    hubRing: palette.ownerRingStroke,
    tooltipBg: "#fffdf8",
    tooltipBorder: "rgba(128, 102, 70, 0.38)",
  };
}

function sanitizeLabel(raw: string | null | undefined, fallback: string): string {
  const base = sanitizeLiveText(raw);
  if (!base) return fallback;
  if (BARE_OFFICE_ID_RE.test(base)) return fallback;
  return base;
}

function estimateTextWidth(text: string, fontSize: number): number {
  let w = 0;
  Array.from(text).forEach((ch) => {
    w += ch.charCodeAt(0) > 127 ? fontSize * 1.04 : fontSize * 0.58;
  });
  return w;
}

function truncateVisual(text: string, maxPx: number, fontSize: number): string {
  if (estimateTextWidth(text, fontSize) <= maxPx) return text;
  const chars = Array.from(text);
  let out = "";
  let used = 0;
  const budget = Math.max(12, maxPx - fontSize * 0.9);
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    const step = ch.charCodeAt(0) > 127 ? fontSize * 1.04 : fontSize * 0.58;
    if (used + step > budget) {
      return `${out}…`;
    }
    out += ch;
    used += step;
  }
  return out;
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function makeKeyHandler(action: () => void) {
  return (ev: { key?: string; preventDefault?: () => void; stopPropagation?: () => void }) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      action();
    }
  };
}

function el(
  tag: string,
  props: Record<string, unknown> | null,
  ...children: React.ReactNode[]
): React.ReactElement {
  return React.createElement(tag, props, ...children);
}

function buildRingSegments(
  cx: number,
  cy: number,
  r: number,
  counts: CommandCenterProgressCounts,
  o: OfficeWarmPalette,
): React.ReactElement[] {
  const total = Math.max(0, counts.total);
  const circ = 2 * Math.PI * r;
  if (total === 0) {
    return [
      el("circle", {
        key: "ring-empty",
        cx,
        cy,
        r,
        fill: "none",
        stroke: o.tierBorder,
        strokeWidth: 4,
      }),
    ];
  }
  const parts: Array<{ key: string; count: number; color: string }> = [
    { key: "ok", count: counts.ok, color: o.ok },
    { key: "run", count: counts.run, color: o.run },
    { key: "warn", count: counts.warn, color: o.warn },
    { key: "bad", count: counts.bad, color: o.bad },
  ];
  let offset = 0;
  return parts
    .filter((p) => p.count > 0)
    .map((p) => {
      const len = (p.count / total) * circ;
      const segLen = Math.max(1.5, len - (parts.filter((x) => x.count > 0).length > 1 ? 1.5 : 0));
      const dashOffset = -offset;
      offset += len;
      return el("circle", {
        key: `ring-${p.key}`,
        cx,
        cy,
        r,
        fill: "none",
        stroke: p.color,
        strokeWidth: 4,
        strokeLinecap: "round",
        strokeDasharray: `${segLen.toFixed(2)} ${circ.toFixed(2)}`,
        strokeDashoffset: dashOffset.toFixed(2),
        transform: `rotate(-90 ${cx} ${cy})`,
      });
    });
}

function renderStackedBar(
  keyPrefix: string,
  x: number,
  y: number,
  w: number,
  h: number,
  counts: CommandCenterProgressCounts,
  o: OfficeWarmPalette,
  rx: number = 3.5,
): React.ReactElement {
  const total = Math.max(0, counts.total);
  const track = el("rect", {
    key: `${keyPrefix}-track`,
    x,
    y,
    width: w,
    height: h,
    rx,
    fill: o.isDark ? "rgba(255,255,255,0.12)" : "rgba(43,35,27,0.10)",
  });
  if (total === 0) {
    return el("g", { key: `${keyPrefix}-bar` }, track);
  }
  const segs: Array<{ key: string; count: number; color: string }> = [
    { key: "ok", count: counts.ok, color: o.ok },
    { key: "run", count: counts.run, color: o.run },
    { key: "warn", count: counts.warn, color: o.warn },
    { key: "bad", count: counts.bad, color: o.bad },
  ].filter((s) => s.count > 0);
  let cursor = x;
  const bars = segs.map((s, idx) => {
    const segW = idx === segs.length - 1 ? Math.max(2, x + w - cursor) : (s.count / total) * w;
    const node = el("rect", {
      key: `${keyPrefix}-${s.key}`,
      x: cursor,
      y,
      width: Math.max(2, segW),
      height: h,
      rx: segs.length === 1 ? rx : 1.5,
      fill: s.color,
    });
    cursor += segW;
    return node;
  });
  return el("g", { key: `${keyPrefix}-bar` }, track, ...bars);
}

function renderPlant(key: string, x: number, y: number, scale: number, o: OfficeWarmPalette) {
  return el(
    "g",
    { key, transform: `translate(${x}, ${y}) scale(${scale})`, style: { pointerEvents: "none" } },
    el("ellipse", { cx: 0, cy: 8, rx: 9, ry: 3.2, fill: "rgba(0,0,0,0.14)" }),
    el("path", {
      d: "M -7 0 L 7 0 L 5 8 L -5 8 Z",
      fill: o.pot,
      stroke: "rgba(0,0,0,0.18)",
      strokeWidth: 0.8,
    }),
    el("path", { d: "M 0 0 C -8 -6 -10 -14 -2 -16 C -1 -10 0 -5 0 0 Z", fill: o.plantLeaf1 }),
    el("path", { d: "M 0 0 C 8 -5 11 -13 3 -15 C 1 -9 0 -4 0 0 Z", fill: o.plantLeaf1 }),
    el("path", { d: "M 0 0 C -3 -10 0 -19 2 -19 C 4 -12 2 -5 0 0 Z", fill: o.plantLeaf2 }),
  );
}

function renderDeskLamp(
  key: string,
  x: number,
  y: number,
  glowId: string,
  glowR: number,
  o: OfficeWarmPalette,
) {
  return el(
    "g",
    { key, style: { pointerEvents: "none" } },
    el("circle", { cx: x, cy: y + 6, r: glowR, fill: `url(#${glowId})` }),
    el(
      "g",
      { transform: `translate(${x}, ${y})` },
      el("rect", { x: -4, y: 8, width: 8, height: 3, rx: 1.5, fill: o.wallTrim }),
      el("path", {
        d: "M 0 8 L -2 -2 L 3 -6",
        fill: "none",
        stroke: o.lampCap,
        strokeWidth: 1.8,
        strokeLinecap: "round",
      }),
      el("path", { d: "M -2 -8 L 8 -8 L 10 -2 L -4 -2 Z", fill: o.lampCap }),
      el("ellipse", { cx: 3, cy: -2, rx: 5, ry: 1.6, fill: "#ffe7a8", opacity: 0.9 }),
    ),
  );
}

function renderWhiteboard(
  key: string,
  x: number,
  y: number,
  w: number,
  h: number,
  o: OfficeWarmPalette,
) {
  return el(
    "g",
    { key, style: { pointerEvents: "none" } },
    el("rect", {
      x,
      y,
      width: w,
      height: h,
      rx: 3,
      fill: o.whiteboard,
      stroke: o.wbFrame,
      strokeWidth: 1.6,
    }),
    el("line", {
      x1: x + 6,
      y1: y + 7,
      x2: x + w - 12,
      y2: y + 7,
      stroke: o.run,
      strokeWidth: 1.8,
      strokeLinecap: "round",
      opacity: 0.78,
    }),
    el("line", {
      x1: x + 6,
      y1: y + 13,
      x2: x + w * 0.64,
      y2: y + 13,
      stroke: o.ok,
      strokeWidth: 1.6,
      strokeLinecap: "round",
      opacity: 0.72,
    }),
    el("line", {
      x1: x + 6,
      y1: y + 19,
      x2: x + w * 0.76,
      y2: y + 19,
      stroke: o.warn,
      strokeWidth: 1.6,
      strokeLinecap: "round",
      opacity: 0.72,
    }),
  );
}

function renderFloorLabel(
  key: string,
  x: number,
  y: number,
  num: string,
  title: string,
  sub: string,
  o: OfficeWarmPalette,
) {
  const titleW = estimateTextWidth(title, 12);
  return el(
    "g",
    { key, style: { pointerEvents: "none" } },
    el("rect", { x, y: y - 11, width: 22, height: 18, rx: 5, fill: o.floorChipBg }),
    el(
      "text",
      {
        x: x + 11,
        y: y + 2,
        textAnchor: "middle",
        fontSize: 10.5,
        fontWeight: 700,
        fill: o.floorChipText,
      },
      num,
    ),
    el(
      "text",
      {
        x: x + 29,
        y: y + 2,
        fontSize: 12,
        fontWeight: 700,
        fill: o.textMain,
      },
      title,
    ),
    sub
      ? el(
          "text",
          {
            x: x + 39 + titleW,
            y: y + 2,
            fontSize: 10.5,
            fill: o.textSub,
          },
          sub,
        )
      : null,
  );
}

function renderRoomBadge(
  key: string,
  x: number,
  y: number,
  text: string,
  borderColor: string,
  o: OfficeWarmPalette,
) {
  const w = Math.max(64, estimateTextWidth(text, 10.5) + 18);
  return el(
    "g",
    { key, style: { pointerEvents: "none" } },
    el("rect", {
      x,
      y,
      width: w,
      height: 19,
      rx: 9.5,
      fill: o.badgeBg,
      stroke: borderColor,
      strokeWidth: 1.2,
    }),
    el(
      "text",
      {
        x: x + w / 2,
        y: y + 13,
        textAnchor: "middle",
        fontSize: 10.2,
        fontWeight: 700,
        fill: o.textMain,
      },
      text,
    ),
  );
}

/**
 * Render authentic inline vector Bot avatar aligned with `client/bot-avatars.tsx`
 * and `#218` identity colors (zero Emoji, zero external CDN).
 */
function renderBotAvatarGlyph(
  key: string,
  bot: BotGraphTopologyBotNode,
  cx: number,
  cy: number,
  size: number,
  isDark: boolean,
): React.ReactElement {
  const colorName: IdentityColorName = bot.avatar.color ?? "indigo";
  const fg = resolveIdentityForeground(colorName, isDark);
  const bg = isDark ? "rgba(255,255,255,0.08)" : "rgba(255,255,255,0.72)";
  const r = size / 2;

  if (bot.avatar.kind === "image" && bot.avatarDataUri) {
    return el(
      "g",
      { key, transform: `translate(${cx}, ${cy})`, style: { pointerEvents: "none" } },
      el("circle", { cx: 0, cy: 0, r, fill: bg, stroke: fg, strokeWidth: 1.6 }),
      el("image", {
        href: bot.avatarDataUri,
        x: -r + 3,
        y: -r + 3,
        width: size - 6,
        height: size - 6,
        preserveAspectRatio: "xMidYMid slice",
        style: { borderRadius: "50%" },
      }),
    );
  }

  // Match BOT_PRESET_SVGS silhouettes strictly in pure vector primitives (no dangerouslySetInnerHTML)
  const isOps = bot.avatar.kind === "preset" && bot.avatar.presetId === "ops";
  const isMessenger = bot.avatar.kind === "preset" && bot.avatar.presetId === "messenger";
  const isDoc = bot.avatar.kind === "lucide" && bot.avatar.iconName === "FileText";
  const isSpark = bot.avatar.kind === "lucide" && bot.avatar.iconName === "Sparkles";
  const isCpu = bot.avatar.kind === "lucide" && bot.avatar.iconName === "Cpu";

  const scale = (size * 0.56) / 24;
  let glyphNodes: React.ReactNode[];
  if (isOps && BOT_PRESET_SVGS.ops) {
    glyphNodes = [
      el("path", { key: "a", d: "M4 11a8 8 0 0 1 16 0" }),
      el("rect", { key: "b", x: 3, y: 10, width: 3, height: 5, rx: 1.5 }),
      el("rect", { key: "c", x: 18, y: 10, width: 3, height: 5, rx: 1.5 }),
      el("rect", { key: "d", x: 6, y: 8, width: 12, height: 10, rx: 3.5 }),
      el("path", { key: "e", d: "M9 12.5h6M10 15.5h4M12 3v3" }),
    ];
  } else if (isMessenger && BOT_PRESET_SVGS.messenger) {
    glyphNodes = [
      el("path", { key: "a", d: "M5 9l4-4 3 2 3-2 4 4" }),
      el("rect", { key: "b", x: 5, y: 8, width: 14, height: 11, rx: 4 }),
      el("circle", { key: "c", cx: 9.5, cy: 13, r: 1 }),
      el("circle", { key: "d", cx: 14.5, cy: 13, r: 1 }),
      el("path", { key: "e", d: "M10 16h4" }),
    ];
  } else if (isDoc) {
    glyphNodes = [
      el("path", { key: "a", d: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" }),
      el("path", { key: "b", d: "M14 2v6h6M8 13h8M8 17h6" }),
    ];
  } else if (isSpark) {
    glyphNodes = [
      el("path", {
        key: "a",
        d: "M12 3l1.9 5.6L19.5 10l-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.4z",
      }),
      el("path", { key: "b", d: "M19 3v4M17 5h4" }),
    ];
  } else if (isCpu) {
    glyphNodes = [
      el("rect", { key: "a", x: 6, y: 6, width: 12, height: 12, rx: 2 }),
      el("rect", { key: "b", x: 9.5, y: 9.5, width: 5, height: 5, rx: 1 }),
      el("path", { key: "c", d: "M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3" }),
    ];
  } else {
    // Default `conductor` silhouette matching `BOT_PRESET_SVGS.conductor`
    glyphNodes = [
      el("path", { key: "a", d: "M12 2v3" }),
      el("circle", { key: "b", cx: 12, cy: 2, r: 1 }),
      el("rect", { key: "c", x: 5, y: 6, width: 14, height: 12, rx: 4 }),
      el("path", { key: "d", d: "M8.5 11.5h2M13.5 11.5h2" }),
      el("path", { key: "e", d: "M9 15c1 .9 2 1.2 3 1.2s2-.3 3-1.2" }),
      el("path", { key: "f", d: "M3 11v3M21 11v3" }),
    ];
  }

  return el(
    "g",
    { key, transform: `translate(${cx}, ${cy})`, style: { pointerEvents: "none" } },
    el("circle", { cx: 0, cy: 0, r, fill: bg, stroke: fg, strokeWidth: 1.4 }),
    el(
      "g",
      {
        transform: `translate(${(-12 * scale).toFixed(2)}, ${(-12 * scale).toFixed(2)}) scale(${scale.toFixed(3)})`,
        fill: "none",
        stroke: fg,
        strokeWidth: 1.9,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
      ...glyphNodes,
    ),
  );
}

function getBucketColor(bucket: CommandCenterStatusBucket, o: OfficeWarmPalette): string {
  if (bucket === "bad") return o.bad;
  if (bucket === "warn") return o.warn;
  if (bucket === "run") return o.run;
  return o.ok;
}

function getBucketInk(bucket: CommandCenterStatusBucket, o: OfficeWarmPalette): string {
  if (bucket === "bad") return o.badInk;
  if (bucket === "warn") return o.warnInk;
  if (bucket === "run") return o.runInk;
  return o.okInk;
}

function resolveBotBubbleInfo(
  bot: BotGraphTopologyBotNode,
  t: TeamCollabTranslateFn,
): { text: string; bucket: CommandCenterStatusBucket; isApproval: boolean } {
  const blockedCount = Math.max(0, bot.outgoingSummary?.blockedCount ?? 0);
  const waitingPerm = Math.max(
    bot.waitingPermissionCount,
    bot.status === "waiting_permission" ? 1 : 0,
  );
  const needsReply = Math.max(bot.needsReplyThreadCount ?? 0, bot.status === "needs_input" ? 1 : 0);
  const activeRun =
    bot.status === "running" ||
    (bot.activeTaskCount > 0 &&
      (bot.outgoingSummary?.agentCount ?? 0) > 0 &&
      bot.status !== "idle");

  if (waitingPerm > 0) {
    // `#218` split: approval badge MUST stay distinct from pending-reply & generic blocker badges
    return {
      text: translateCount(
        t,
        waitingPerm,
        "botGraph.officeBadgeApprovalShortOne",
        "botGraph.officeBadgeApprovalShort",
      ),
      bucket: "warn",
      isApproval: true,
    };
  }
  if (blockedCount > 0 || bot.status === "error" || bot.driftAlertTaskCount > 0) {
    const count = Math.max(1, blockedCount || bot.driftAlertTaskCount);
    return { text: t("botGraph.ccBotBlockedCount", { count }), bucket: "bad", isApproval: false };
  }
  if (needsReply > 0) {
    return {
      text: t("botGraph.ccBotReplyCount", { count: needsReply }),
      bucket: "warn",
      isApproval: false,
    };
  }
  if (bot.status === "paused") {
    return { text: t("botGraph.officeStatusGuardrailPaused"), bucket: "warn", isApproval: false };
  }
  if (activeRun && bot.status === "running") {
    return { text: t("botGraph.ccBotRunning"), bucket: "run", isApproval: false };
  }
  if (bot.status === "delegation_waiting" || (bot.delegationWaitingCount ?? 0) > 0) {
    return {
      text: t("botGraph.runtimeStatusDelegationWaiting"),
      bucket: "warn",
      isApproval: false,
    };
  }
  return { text: t("botGraph.ccBotIdle"), bucket: "ok", isApproval: false };
}

function resolveWorkerStatusText(
  agent: BotGraphTopologyAgentSummary,
  bucket: CommandCenterStatusBucket,
  t: TeamCollabTranslateFn,
): string {
  const rs = (agent.runtimeStatus ?? "").trim().toLowerCase();
  if (rs === "waiting_permission" || agent.pendingPermissions.length > 0) {
    return translateCount(
      t,
      Math.max(1, agent.pendingPermissions.length),
      "botGraph.officeBadgeApprovalShortOne",
      "botGraph.officeBadgeApprovalShort",
    );
  }
  if (bucket === "bad") return t("botGraph.ccBucketBlocked");
  if (bucket === "warn") return t("botGraph.ccBucketPending");
  if (bucket === "run") return t("botGraph.ccBucketRunning");
  return t("botGraph.ccBucketSettled");
}

function renderCartoonEmployee(params: {
  worker: WorkerEntry;
  cx: number;
  cy: number;
  seed: number;
  isSelected: boolean;
  o: OfficeWarmPalette;
  screenGlowId: string;
  approvalBadgeFill: string;
  t: TeamCollabTranslateFn;
  onPress(): void;
  onHoverStart(cx: number, cy: number): void;
  onHoverEnd(): void;
}): React.ReactElement {
  const {
    worker,
    cx,
    cy,
    seed,
    isSelected,
    o,
    screenGlowId,
    approvalBadgeFill,
    t,
    onPress,
    onHoverStart,
    onHoverEnd,
  } = params;
  const st = worker.bucket;
  const skin = o.skinPalette[seed % o.skinPalette.length]!;
  const hair = o.hairPalette[seed % o.hairPalette.length]!;
  const shirt = o.shirtColors[st];
  const isWaitingPerm =
    worker.agent.runtimeStatus === "waiting_permission" ||
    worker.agent.pendingPermissions.length > 0;

  let animCls = "";
  if (st === "run") animCls = "office-anim-bob";
  else if (st === "warn") animCls = "office-anim-wait";

  const showHeadset = st === "run" || st === "bad" || seed % 2 === 0;
  const shortName = truncateVisual(worker.shortLabel, 60, 10);
  const aria = `${worker.title} · ${worker.workspaceLabel} · ${worker.statusLabel}`;

  // Face expression
  let faceNodes: React.ReactNode[];
  if (st === "ok") {
    faceNodes = [
      el("path", {
        key: "el",
        d: "M -4.2 -11 Q -2.7 -13 -1.2 -11",
        fill: "none",
        stroke: "#2b231b",
        strokeWidth: 1.2,
        strokeLinecap: "round",
      }),
      el("path", {
        key: "er",
        d: "M 1.2 -11 Q 2.7 -13 4.2 -11",
        fill: "none",
        stroke: "#2b231b",
        strokeWidth: 1.2,
        strokeLinecap: "round",
      }),
      el("path", {
        key: "m",
        d: "M -2.5 -7.5 Q 0 -5.5 2.5 -7.5",
        fill: "none",
        stroke: "#8c4b3b",
        strokeWidth: 1.1,
        strokeLinecap: "round",
      }),
    ];
  } else if (st === "bad") {
    faceNodes = [
      el("circle", { key: "el", cx: -3.2, cy: -11.2, r: 1.2, fill: "#2b231b" }),
      el("circle", { key: "er", cx: 3.2, cy: -11.2, r: 1.2, fill: "#2b231b" }),
      el("path", {
        key: "m",
        d: "M -2.4 -6.8 Q 0 -8.2 2.4 -6.8",
        fill: "none",
        stroke: "#8c2d2d",
        strokeWidth: 1.1,
        strokeLinecap: "round",
      }),
    ];
  } else {
    faceNodes = [
      el("circle", { key: "el", cx: -3.2, cy: -11.2, r: 1.2, fill: "#2b231b" }),
      el("circle", { key: "er", cx: 3.2, cy: -11.2, r: 1.2, fill: "#2b231b" }),
      el("path", {
        key: "m",
        d: "M -2 -7.4 L 2 -7.4",
        stroke: "#7a4b3a",
        strokeWidth: 1.1,
        strokeLinecap: "round",
      }),
    ];
  }

  // Pure SVG status prop (ZERO Emoji!)
  let statusProp: React.ReactNode = null;
  if (st === "run") {
    statusProp = el(
      "g",
      { transform: "translate(13, -24)", style: { pointerEvents: "none" } },
      el("circle", {
        cx: 0,
        cy: 0,
        r: 5.5,
        fill: o.bubbleBg,
        stroke: o.run,
        strokeOpacity: 0.35,
        strokeWidth: 1.5,
      }),
      el("path", {
        d: "M 0 -5.5 A 5.5 5.5 0 0 1 5.5 0",
        fill: "none",
        stroke: o.run,
        strokeWidth: 2,
        strokeLinecap: "round",
        className: "office-anim-spin",
      }),
    );
  } else if (st === "bad") {
    statusProp = el(
      "g",
      { style: { pointerEvents: "none" } },
      el(
        "g",
        { transform: "translate(10, -8)", className: "office-anim-flag" },
        el("line", {
          x1: 0,
          y1: 10,
          x2: 0,
          y2: -18,
          stroke: o.textMain,
          strokeWidth: 1.5,
          strokeLinecap: "round",
        }),
        el("path", { d: "M 0 -18 L 13 -14 L 0 -9 Z", fill: o.bad }),
      ),
      el("circle", { cx: -14, cy: -22, r: 6.5, fill: o.bad, className: "office-anim-breathe" }),
      el(
        "text",
        {
          x: -14,
          y: -18.5,
          textAnchor: "middle",
          fontSize: 10,
          fontWeight: 700,
          fill: pickReadableForeground(o.bad),
        },
        "!",
      ),
    );
  } else if (st === "warn") {
    statusProp = isWaitingPerm
      ? el(
          "g",
          {
            "data-testid": `office-badge-status-${worker.agent.agentId}`,
            transform: "translate(13, -23)",
            className: "office-anim-wait",
            style: { pointerEvents: "none" },
          },
          el("rect", {
            x: -6.5,
            y: -6.5,
            width: 13,
            height: 13,
            rx: 6,
            fill: approvalBadgeFill,
            stroke: o.bubbleBg,
            strokeWidth: 1.2,
          }),
          el("title", null, worker.statusLabel),
          el(
            "text",
            {
              x: 0,
              y: 3.3,
              textAnchor: "middle",
              fontSize: 10,
              fontWeight: 700,
              fill: "#1f1402",
            },
            "?",
          ),
        )
      : el(
          "g",
          {
            "data-testid": `office-badge-status-${worker.agent.agentId}`,
            transform: "translate(13, -23)",
            className: "office-anim-wait",
            style: { pointerEvents: "none" },
          },
          el("circle", {
            cx: 0,
            cy: 0,
            r: 6.2,
            fill: o.warn,
            stroke: o.bubbleBg,
            strokeWidth: 1.2,
          }),
          el("title", null, worker.statusLabel),
          el("path", {
            d: "M 0 -3.2 L 0 0 L 2.5 1.6",
            fill: "none",
            stroke: pickReadableForeground(o.warn),
            strokeWidth: 1.4,
            strokeLinecap: "round",
            strokeLinejoin: "round",
          }),
        );
  } else {
    statusProp = el(
      "g",
      { transform: "translate(13, -20)", style: { pointerEvents: "none" } },
      el("circle", { cx: 0, cy: 0, r: 5.2, fill: o.ok, stroke: o.bubbleBg, strokeWidth: 1 }),
      el("path", {
        d: "M -2.2 0 L -0.7 1.6 L 2.2 -1.6",
        fill: "none",
        stroke: pickReadableForeground(o.ok),
        strokeWidth: 1.3,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      }),
    );
  }

  const showHiddenStatusTestId =
    st !== "warn"
      ? el(
          "title",
          { "data-testid": `office-badge-status-${worker.agent.agentId}` },
          worker.statusLabel,
        )
      : null;

  return el(
    "g",
    {
      key: `worker:${worker.agent.agentId}`,
      "data-testid": `office-worker-${worker.agent.agentId}`,
      "data-status": st,
      role: "button",
      tabIndex: 0,
      "aria-label": aria,
      transform: `translate(${cx.toFixed(1)}, ${cy.toFixed(1)})`,
      style: { cursor: "pointer", outline: "none" },
      onClick: (ev?: { stopPropagation?: () => void }) => {
        ev?.stopPropagation?.();
        onPress();
      },
      onKeyDown: makeKeyHandler(onPress),
      onMouseEnter: () => onHoverStart(cx, cy - 28),
      onMouseLeave: onHoverEnd,
      onFocus: () => onHoverStart(cx, cy - 28),
      onBlur: onHoverEnd,
    },
    showHiddenStatusTestId,
    isSelected
      ? el("circle", {
          cx: 0,
          cy: 0,
          r: 28,
          fill: "none",
          stroke: o.hubRing,
          strokeWidth: 2.2,
          strokeDasharray: "4 3",
        })
      : null,
    el("ellipse", { cx: 0, cy: 22, rx: 22, ry: 6, fill: "rgba(0,0,0,0.12)" }),
    el(
      "g",
      { className: animCls || undefined },
      st === "run"
        ? el("circle", {
            cx: 0,
            cy: 4,
            r: 22,
            fill: `url(#${screenGlowId})`,
            style: { pointerEvents: "none" },
          })
        : null,
      // Chair backrest
      el("rect", { x: -11, y: -12, width: 22, height: 18, rx: 6, fill: o.chair, opacity: 0.72 }),
      // Torso hoodie/shirt
      el("rect", {
        x: -10,
        y: -3,
        width: 20,
        height: 15,
        rx: 7,
        fill: shirt,
        stroke: o.isDark ? "rgba(0,0,0,0.28)" : "rgba(255,255,255,0.45)",
        strokeWidth: 0.9,
      }),
      el("circle", { cx: 4, cy: 4, r: 2.2, fill: "#f8fafc", opacity: 0.85 }),
      // Head
      el("circle", {
        cx: 0,
        cy: -12,
        r: 9.5,
        fill: skin,
        stroke: "rgba(90,60,40,0.18)",
        strokeWidth: 0.8,
      }),
      // Hair cap
      el("path", {
        d: "M -9.5 -13 C -9.5 -22 9.5 -22 9.5 -13 C 6 -16 -6 -16 -9.5 -13 Z",
        fill: hair,
      }),
      // Mini headset
      showHeadset
        ? el(
            "g",
            null,
            el("path", {
              d: "M -9.5 -12 A 9.8 9.8 0 0 1 9.5 -12",
              fill: "none",
              stroke: o.isDark ? "#cbd5e1" : "#334155",
              strokeWidth: 1.4,
            }),
            el("rect", {
              x: -11.5,
              y: -14,
              width: 3.2,
              height: 5.5,
              rx: 1.5,
              fill: st === "bad" ? o.bad : o.run,
            }),
            el("rect", {
              x: 8.3,
              y: -14,
              width: 3.2,
              height: 5.5,
              rx: 1.5,
              fill: st === "bad" ? o.bad : o.run,
            }),
          )
        : null,
      ...faceNodes,
      // Wooden desk in front of worker
      el("rect", {
        x: -21,
        y: 7,
        width: 42,
        height: 13,
        rx: 3.5,
        fill: o.deskTop,
        stroke: o.deskRim,
        strokeWidth: 0.9,
      }),
      el("rect", { x: -21, y: 17, width: 42, height: 4.5, rx: 1.8, fill: o.deskSide }),
      // Hands resting on desk
      el("circle", { cx: -8, cy: 9, r: 2.8, fill: skin }),
      el("circle", { cx: 8, cy: 9, r: 2.8, fill: skin }),
      // Laptop
      el("rect", { x: -9, y: 4, width: 18, height: 8, rx: 1.5, fill: o.laptop }),
      el("rect", {
        x: -7.5,
        y: 5.2,
        width: 15,
        height: 5.6,
        rx: 0.8,
        fill: st === "run" ? o.run : o.laptopScreen,
        opacity: st === "run" ? 0.88 : 0.74,
      }),
      // Coffee cup for settled/waiting workers
      st === "ok" || st === "warn"
        ? el(
            "g",
            null,
            el("rect", {
              x: 12,
              y: 7.5,
              width: 5,
              height: 5.5,
              rx: 1,
              fill: "#f8fafc",
              stroke: o.deskSide,
              strokeWidth: 0.6,
            }),
            el("path", {
              d: "M 17 9 C 19 9 19 11.5 17 11.5",
              fill: "none",
              stroke: "#f8fafc",
              strokeWidth: 1,
            }),
          )
        : null,
    ),
    statusProp,
    // Nameplate under desk
    el("rect", {
      x: -29,
      y: 23,
      width: 58,
      height: 15,
      rx: 4,
      fill: o.badgeBg,
      stroke: st === "bad" ? o.bad : "transparent",
      strokeWidth: 0.9,
    }),
    el(
      "text",
      {
        x: 0,
        y: 33.5,
        textAnchor: "middle",
        fontSize: 10,
        fontWeight: 600,
        fill: st === "bad" ? o.badInk : o.textMain,
      },
      shortName,
    ),
    el("title", null, `${aria} — ${t("botGraph.officeCanvasHint")}`),
  );
}

/**
 * Warm rounded cartoon 3-floor Digital Office SVG (Web-only).
 * - 1F: Command Deck (Owner pedestal + active Bot round desks w/ progress rings + Archive Wall)
 * - 2F: Project Rooms (Warm rugs w/ horizontal 4-color stacked progress bars + Pantry + Frosted `闭门办公`)
 * - 3F: Cartoon Digital Employee Workstations (Project islands + pure SVG animated workers)
 */
export function CartoonDigitalOfficeSvg({
  layout,
  resolvedArchetype,
  topology,
  botById,
  historyCountsByBot,
  selectedKey,
  palette,
  theme,
  motionEnabled,
  t,
  onSelectBot,
  onSelectAgent,
  onSelectWorkspace,
  onSelectOverflow,
  onOpenBotSchedules,
  onOpenBotBlockedTasks,
}: CartoonDigitalOfficeSvgProps): React.ReactElement {
  const uid = useId().replace(/[:]/g, "");
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const o = useMemo(() => buildWarmPalette(palette), [palette]);

  const woodGradId = `office-wood-${uid}`;
  const lampGlowId = `office-lamp-${uid}`;
  const screenGlowId = `office-screen-${uid}`;
  const frostedHatchId = `office-frosted-${uid}`;

  // Partition bots strictly by `hidden`: only `hidden === true` goes to 1F Archive Wall.
  // Guardrail-paused bots (`hidden !== true && status === "paused"`) remain visible on 1F desks with alerts.
  const { activeBots, archivedBots } = useMemo(() => {
    const active: BotGraphTopologyBotNode[] = [];
    const archived: BotGraphTopologyBotNode[] = [];
    topology.bots.forEach((b) => {
      if (b.hidden === true) {
        archived.push(b);
      } else {
        active.push(b);
      }
    });
    return { activeBots: active, archivedBots: archived };
  }, [topology.bots]);

  // Build workers & project groups strictly from real `topology.workspaceGroups`
  const { projectGroups, allWorkers } = useMemo(() => {
    const map = new Map<
      string,
      { label: string; workspaces: BotGraphTopologyWorkspaceGroup[]; workers: WorkerEntry[] }
    >();
    const workers: WorkerEntry[] = [];

    topology.workspaceGroups.forEach((ws) => {
      if (ws.activeAgents.length === 0) return;
      const projRaw =
        ws.projectName?.trim() || ws.name?.trim() || t("botGraph.liveFallbackWorkspace");
      const projLabel = sanitizeLabel(projRaw, t("botGraph.liveFallbackWorkspace"));
      const projKey = projLabel.toLowerCase();
      const wsLabel = sanitizeLabel(ws.displayLabel || ws.branch || ws.name, projLabel);

      let entry = map.get(projKey);
      if (!entry) {
        entry = { label: projLabel, workspaces: [], workers: [] };
        map.set(projKey, entry);
      }
      entry.workspaces.push(ws);

      ws.activeAgents.forEach((ag, agIdx) => {
        if (ag.isArchived) return;
        const bucket = classifyAgentStatusBucket(ag);
        const branchRaw = sanitizeLabel(ws.branch ?? "", "");
        const branchTail = branchRaw ? branchRaw.split("/").filter(Boolean).pop() || branchRaw : "";
        const dedupedBranch =
          branchRaw && branchRaw.toLowerCase() !== projLabel.toLowerCase() ? branchRaw : "";
        const cleanTitle = sanitizeLabel(ag.title, t("botGraph.liveFallbackWorkspace"));
        const workerShort = branchTail ? `${branchTail}` : cleanTitle;
        const wEntry: WorkerEntry = {
          agent: ag,
          workspace: ws,
          bucket,
          title: cleanTitle,
          shortLabel:
            branchTail && ws.activeAgents.length > 1
              ? `${branchTail.slice(0, 8)} #${agIdx + 1}`
              : workerShort,
          statusLabel: resolveWorkerStatusText(ag, bucket, t),
          projectLabel: projLabel,
          branchLabel: dedupedBranch,
          workspaceLabel: dedupedBranch ? `${projLabel} / ${dedupedBranch}` : wsLabel,
        };
        entry!.workers.push(wEntry);
        workers.push(wEntry);
      });
    });

    let totalOk = 0;
    let totalRun = 0;
    let totalWarn = 0;
    let totalBad = 0;
    const groups: ProjectGroup[] = Array.from(map.entries()).map(([key, g]) => {
      let ok = 0;
      let run = 0;
      let warn = 0;
      let bad = 0;
      const ownerBotIds = new Set<string>();
      g.workers.forEach((w) => {
        if (w.bucket === "ok") ok += 1;
        else if (w.bucket === "run") run += 1;
        else if (w.bucket === "warn") warn += 1;
        else bad += 1;
        if (w.agent.ownerBotId) ownerBotIds.add(w.agent.ownerBotId);
      });
      g.workspaces.forEach((ws) => {
        if (ws.ownerId?.startsWith("bot:")) ownerBotIds.add(ws.ownerId.slice(4));
      });
      totalOk += ok;
      totalRun += run;
      totalWarn += warn;
      totalBad += bad;
      return {
        key,
        label: g.label,
        workspaces: g.workspaces,
        workers: g.workers,
        counts: computeProgressCounts({ ok, run, warn, bad }),
        hasBlocked: bad > 0,
        hasRunning: run > 0,
        ownerBotIds,
      };
    });

    groups.sort((a, b) => {
      if (a.hasBlocked !== b.hasBlocked) return a.hasBlocked ? -1 : 1;
      if (b.workers.length !== a.workers.length) return b.workers.length - a.workers.length;
      return a.label.localeCompare(b.label);
    });

    return {
      projectGroups: groups,
      allWorkers: workers,
    };
  }, [topology.workspaceGroups, t]);

  // Compute progress counts per Bot from owned workspaces / agents
  const botCountsById = useMemo(() => {
    const map = new Map<string, CommandCenterProgressCounts>();
    topology.bots.forEach((b) => {
      let ok = 0;
      let run = 0;
      let warn = 0;
      let bad = 0;
      allWorkers.forEach((w) => {
        const wsOwner = w.workspace.ownerId?.startsWith("bot:")
          ? w.workspace.ownerId.slice(4)
          : null;
        if (w.agent.ownerBotId === b.botId || wsOwner === b.botId) {
          if (w.bucket === "ok") ok += 1;
          else if (w.bucket === "run") run += 1;
          else if (w.bucket === "warn") warn += 1;
          else bad += 1;
        }
      });
      if (ok + run + warn + bad === 0) {
        const bBucket = classifyBotStatusBucket(b);
        if (bBucket === "bad") bad = 1;
        else if (bBucket === "warn") warn = 1;
        else if (bBucket === "run") run = 1;
        else ok = 1;
      }
      map.set(b.botId, computeProgressCounts({ ok, run, warn, bad }));
    });
    return map;
  }, [topology.bots, allWorkers]);

  // Organize 2F rooms by real Bot owners (never mutating `zones[1]` blindly or hijacking bot 4+ projects)
  const botZones = useMemo<BotZoneGroup[]>(() => {
    const zones: BotZoneGroup[] = [];
    const assignedProj = new Set<string>();
    const rugs = [o.rugCoo, o.rugCto, o.rugOps, o.rugCmo];

    activeBots.forEach((bot, idx) => {
      const ownedProjects = projectGroups.filter(
        (pg) => !assignedProj.has(pg.key) && pg.ownerBotIds.has(bot.botId),
      );
      if (ownedProjects.length === 0 && zones.length >= 3) {
        return;
      }
      if (ownedProjects.length > 0 && zones.length >= 4) {
        return;
      }
      ownedProjects.forEach((pg) => assignedProj.add(pg.key));
      const short = getBotDisplayShortLabel(bot, t("botGraph.liveFallbackBot"));
      const colorName: IdentityColorName = bot.avatar.color ?? "indigo";
      zones.push({
        zoneKey: bot.botId,
        title: ownedProjects.length > 0 ? `${short} (${ownedProjects.length})` : short,
        accentHex: resolveIdentityForeground(colorName, o.isDark),
        rug: rugs[idx % rugs.length]!,
        bot,
        projects: ownedProjects,
      });
    });

    const unassigned = projectGroups.filter((pg) => !assignedProj.has(pg.key));
    if (unassigned.length > 0) {
      zones.push({
        zoneKey: "other-projects",
        title: `${t("botGraph.officeZoneOtherProjects")} (${unassigned.length})`,
        accentHex: o.run,
        rug: o.rugCmo,
        bot: null,
        projects: unassigned,
      });
    }
    return zones;
  }, [activeBots, projectGroups, o, t]);

  // Detect layout pantry & overflow slots so existing office-layout contracts stay intact
  const pantryRoom: OfficeRoomLayout | undefined = layout.rooms.find(
    (r) => r.roomKind === "pantry" || r.roomId === "room:pantry",
  );
  const overflowSlots: OfficeDeskSlot[] = useMemo(() => {
    const out: OfficeDeskSlot[] = [];
    layout.rooms.forEach((r) => {
      r.desks.forEach((d) => {
        if (d.kind === "subagent_overflow" || d.kind === "duty_lounge_overflow") {
          out.push(d);
        }
      });
    });
    return out;
  }, [layout.rooms]);

  // Compact 3-column 3F island layout so 4-6 project islands fit comfortably above the fold
  const t1Y = 24;
  const t1H = 192;
  const cor1Y = t1Y + t1H + 6;
  const t2Y = cor1Y + 22;
  const t2H = 238;
  const cor2Y = t2Y + t2H + 6;
  const t3Y = cor2Y + 22;

  const islandPlacements = useMemo(() => {
    const innerW = OFFICE_W - 80;
    const gap = 10;
    const colCount = Math.min(3, Math.max(1, projectGroups.length));
    const cellW = Math.floor((innerW - gap * (colCount - 1)) / colCount);
    const placements: Array<{
      pg: ProjectGroup;
      x: number;
      y: number;
      w: number;
      h: number;
      cols: number;
    }> = [];

    const rowChunks: ProjectGroup[][] = [];
    for (let i = 0; i < projectGroups.length; i += colCount) {
      rowChunks.push(projectGroups.slice(i, i + colCount));
    }

    let yCursor = t3Y + 32;
    rowChunks.forEach((chunk) => {
      const rowCols = chunk.length;
      const chunkCellW =
        rowCols === colCount ? cellW : Math.floor((innerW - gap * (rowCols - 1)) / rowCols);
      const workersPerRow = Math.max(2, Math.floor((chunkCellW - 20) / 68));
      let maxWorkerRows = 1;
      chunk.forEach((pg) => {
        const wRows = Math.max(1, Math.ceil(Math.min(20, pg.workers.length) / workersPerRow));
        if (wRows > maxWorkerRows) maxWorkerRows = wRows;
      });
      const rowH = 34 + maxWorkerRows * 86;
      chunk.forEach((pg, cIdx) => {
        const x = 40 + cIdx * (chunkCellW + gap);
        const w = cIdx === rowCols - 1 ? 40 + innerW - x : chunkCellW;
        placements.push({ pg, x, y: yCursor, w, h: rowH, cols: workersPerRow });
      });
      yCursor += rowH + 10;
    });

    return { placements, endY: yCursor };
  }, [projectGroups, t3Y]);

  const hasOverflowRow = overflowSlots.length > 0;
  const dutyLoungeRoom = layout.rooms.find(
    (r) => r.roomKind === "duty_lounge" || r.roomId === "room:duty-lounge",
  );
  const overflowBandH = hasOverflowRow ? 46 : 0;
  const t3H = Math.max(168, islandPlacements.endY - t3Y + overflowBandH + 8);
  const H = t3Y + t3H + 22;

  // Owner label from topology (zero hardcoded personal IDs)
  const ownerMember = topology.members[0] ?? null;
  const ownerDisplay = sanitizeLabel(ownerMember?.name, t("botGraph.officeRoomOwner"));

  // Build 1F Archive Wall bounds (hidden bots only)
  const archX = 1044;
  const archY = t1Y + 18;
  const archW = 232;
  const archH = 148;
  const maxRightBotX = archX - 96; // 948px: keeps rightmost desk + centered badges strictly clear of Archive Wall

  // Compute 1F active bot desk coordinates around the center director desk
  const dirX = 486;
  const dirY = t1Y + 98;
  const botDeskPositions = useMemo(() => {
    const visible = activeBots.slice(0, 6);
    if (visible.length === 0) return [];
    const presetCoords = [
      { x: 168, y: t1Y + 98 },
      { x: 312, y: t1Y + 98 },
      { x: 660, y: t1Y + 98 },
      { x: 800, y: t1Y + 98 },
      { x: maxRightBotX - 8, y: t1Y + 98 },
      { x: 76, y: t1Y + 98 },
    ];
    if (visible.length <= 5) {
      return visible.map((bot, idx) => ({ bot, x: presetCoords[idx]!.x, y: presetCoords[idx]!.y }));
    }
    const leftCount = Math.ceil(visible.length / 2);
    const rightCount = visible.length - leftCount;
    return visible.map((bot, idx) => {
      if (idx < leftCount) {
        const step = Math.min(126, 290 / Math.max(1, leftCount));
        const x = Math.round(dirX - 134 - (leftCount - 1 - idx) * step);
        return { bot, x: Math.max(76, x), y: t1Y + 98 };
      }
      const rIdx = idx - leftCount;
      const step = Math.min(126, (maxRightBotX - (dirX + 134)) / Math.max(1, rightCount - 1));
      const x = Math.round(dirX + 134 + rIdx * step);
      return { bot, x: Math.min(maxRightBotX, x), y: t1Y + 98 };
    });
  }, [activeBots, dirX, maxRightBotX, t1Y]);

  // Privacy-safe frosted room summary:
  // - When `topology.roomPresence` is empty, NEVER fabricate counts from public `totalCounts`!
  // - When `roomPresence` has entries, aggregate ALL rooms into one privacy-safe card (no member names leaked in SVG, zero dropped 3+ rooms, includes `hasPendingReply`).
  const privateRoomSummary = useMemo(() => {
    const raw = topology.roomPresence ?? [];
    if (raw.length === 0) {
      return null;
    }
    let activeCount = 0;
    let blockedCount = 0;
    let hasPendingReply = false;
    raw.forEach((rp) => {
      activeCount += Math.max(0, Math.floor(rp.activeCount));
      blockedCount += Math.max(0, Math.floor(rp.blockedCount));
      if (rp.hasPendingReply === true) {
        hasPendingReply = true;
      }
    });
    return {
      roomKey: raw.length === 1 ? raw[0]!.roomKey : "aggregate-private",
      roomCount: raw.length,
      activeCount,
      blockedCount,
      hasPendingReply,
    };
  }, [topology.roomPresence]);

  // Smart wrapping + neighbor-avoiding tooltip clamped inside viewBox bounds
  const tooltipNode = useMemo(() => {
    if (!tooltip) return null;
    const maxLineW = 300;
    const wrapLine = (text: string, fontSize: number): string[] => {
      if (!text) return [];
      const words = text.split(" ");
      const lines: string[] = [];
      let cur = "";
      words.forEach((word) => {
        const next = cur ? `${cur} ${word}` : word;
        if (cur && estimateTextWidth(next, fontSize) > maxLineW) {
          lines.push(cur);
          cur = word;
        } else {
          cur = next;
        }
      });
      if (cur) lines.push(cur);
      return lines.slice(0, 2);
    };
    const subLines = wrapLine(tooltip.subtitle, 10);
    const tipW = Math.min(
      336,
      Math.max(
        190,
        Math.max(
          estimateTextWidth(tooltip.title, 11.5),
          ...subLines.map((ln) => estimateTextWidth(ln, 10)),
          estimateTextWidth(tooltip.hint, 10),
        ) + 28,
      ),
    );
    const subH = Math.max(1, subLines.length) * 14;
    const tipH = 26 + subH + (tooltip.hint ? 18 : 6);
    // Flip horizontally/vertically away from anchor edge so adjacent workers stay legible
    let rawX = tooltip.anchorX + 34;
    if (rawX + tipW + 16 > OFFICE_W) {
      rawX = tooltip.anchorX - tipW - 34;
    }
    const rawY = tooltip.anchorY - tipH - 8;
    const clampedX = Math.max(16, Math.min(OFFICE_W - tipW - 16, rawX));
    const clampedY = Math.max(16, rawY < 16 ? tooltip.anchorY + 34 : Math.min(H - tipH - 16, rawY));
    const accent = tooltip.bucket ? getBucketColor(tooltip.bucket, o) : o.hubRing;

    return el(
      "g",
      {
        key: "office-tooltip",
        "data-testid": "office-tooltip",
        transform: `translate(${clampedX.toFixed(1)}, ${clampedY.toFixed(1)})`,
        style: { pointerEvents: "none" },
      },
      el("rect", {
        x: 0,
        y: 0,
        width: tipW,
        height: tipH,
        rx: 10,
        fill: o.tooltipBg,
        stroke: o.tooltipBorder,
        strokeWidth: 1.2,
      }),
      el("rect", { x: 0, y: 10, width: 3.5, height: tipH - 20, rx: 2, fill: accent }),
      el(
        "text",
        { x: 12, y: 20, fontSize: 11.5, fontWeight: 700, fill: o.textMain },
        truncateVisual(tooltip.title, tipW - 22, 11.5),
      ),
      ...subLines.map((ln, idx) =>
        el(
          "text",
          { key: `tsub:${idx}`, x: 12, y: 36 + idx * 14, fontSize: 10, fill: o.textSub },
          ln,
        ),
      ),
      tooltip.hint
        ? el(
            "text",
            { x: 12, y: 36 + subLines.length * 14 + 3, fontSize: 10, fill: accent },
            truncateVisual(tooltip.hint, tipW - 22, 10),
          )
        : null,
    );
  }, [tooltip, H, o]);

  const motionAttr = motionEnabled ? "on" : "off";

  const scopedStyleCss = [
    "@keyframes officeBob { 0%, 100% { transform: translateY(0px); } 50% { transform: translateY(-2.4px); } }",
    "@keyframes officeFlag { 0%, 100% { transform: rotate(-4deg); } 50% { transform: rotate(7deg); } }",
    "@keyframes officeSpin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }",
    "@keyframes officeWait { 0%, 100% { transform: translateY(0px); } 50% { transform: translateY(-1.5px); } }",
    "@keyframes officeBreathe { 0%, 100% { opacity: 0.28; transform: scale(1); } 50% { opacity: 0.72; transform: scale(1.1); } }",
    "@keyframes officeRipple { 0% { opacity: 0.7; transform: scale(1); } 100% { opacity: 0; transform: scale(1.42); } }",
    `.office-anim-bob { transform-box: fill-box; transform-origin: center bottom; }`,
    `.office-anim-flag { transform-box: fill-box; transform-origin: left bottom; }`,
    `.office-anim-spin { transform-box: fill-box; transform-origin: center; }`,
    `.office-anim-wait { transform-box: fill-box; transform-origin: center bottom; }`,
    `.office-anim-breathe { transform-box: fill-box; transform-origin: center; }`,
    `.office-anim-ripple { transform-box: fill-box; transform-origin: center; }`,
    `svg[data-motion="on"] .office-anim-bob { animation: officeBob 1.3s ease-in-out infinite; }`,
    `svg[data-motion="on"] .office-anim-flag { animation: officeFlag 1.1s ease-in-out infinite; }`,
    `svg[data-motion="on"] .office-anim-spin { animation: officeSpin 2.6s linear infinite; }`,
    `svg[data-motion="on"] .office-anim-wait { animation: officeWait 2.2s ease-in-out infinite; }`,
    `svg[data-motion="on"] .office-anim-breathe { animation: officeBreathe 2.8s ease-in-out infinite; }`,
    `svg[data-motion="on"] .office-anim-ripple { animation: officeRipple 2.4s ease-out infinite; }`,
    `svg[data-motion="off"] .office-anim-bob, svg[data-motion="off"] .office-anim-flag, svg[data-motion="off"] .office-anim-spin, svg[data-motion="off"] .office-anim-wait, svg[data-motion="off"] .office-anim-breathe, svg[data-motion="off"] .office-anim-ripple { animation: none !important; }`,
    `@media (prefers-reduced-motion: reduce) { .office-anim-bob, .office-anim-flag, .office-anim-spin, .office-anim-wait, .office-anim-breathe, .office-anim-ripple { animation: none !important; } }`,
  ].join("\n");

  const rmY = t2Y + 34;
  const rmH = 188;

  // Render 2F Bot Zone Rooms + Pantry (if present) + Frosted `闭门办公`
  const rightColW = 204;
  const rightColX = OFFICE_W - 40 - rightColW;
  const mainZonesAreaW = rightColX - 40 - 12;

  const zoneWidths = (() => {
    if (botZones.length === 0) return [];
    const gap = 12;
    const totalGap = gap * Math.max(0, botZones.length - 1);
    const availableW = Math.max(0, mainZonesAreaW - totalGap);
    const minZoneW = Math.min(160, Math.floor(availableW / botZones.length));
    const extraW = Math.max(0, availableW - minZoneW * botZones.length);
    const weights = botZones.map((z) => Math.max(1, Math.min(2.6, 0.8 + z.projects.length * 0.5)));
    const sumW = weights.reduce((a, b) => a + b, 0);
    let cursor = 40;
    return botZones.map((z, idx) => {
      const share = sumW > 0 ? Math.floor((extraW * weights[idx]!) / sumW) : 0;
      const w = idx === botZones.length - 1 ? 40 + mainZonesAreaW - cursor : minZoneW + share;
      const out = { zone: z, x: cursor, w: Math.max(0, w) };
      cursor += out.w + gap;
      return out;
    });
  })();

  const handleBotPress = (bot: BotGraphTopologyBotNode) => {
    const bubble = resolveBotBubbleInfo(bot, t);
    if (bubble.bucket === "bad" && onOpenBotBlockedTasks) {
      onOpenBotBlockedTasks(bot);
      return;
    }
    onSelectBot(bot);
  };

  const handleWorkerPress = (worker: WorkerEntry) => {
    if (worker.bucket === "bad" && worker.agent.ownerBotId && onOpenBotBlockedTasks) {
      const ownerBot = botById.get(worker.agent.ownerBotId);
      if (ownerBot) {
        onOpenBotBlockedTasks(ownerBot);
        return;
      }
    }
    onSelectAgent(worker.agent);
  };

  const handleProjectPress = (pg: ProjectGroup) => {
    if (pg.hasBlocked && onOpenBotBlockedTasks) {
      const blockedWorker = pg.workers.find((w) => w.bucket === "bad");
      const ownerBot = blockedWorker?.agent.ownerBotId
        ? botById.get(blockedWorker.agent.ownerBotId)
        : undefined;
      if (ownerBot) {
        onOpenBotBlockedTasks(ownerBot);
        return;
      }
    }
    const firstWs = pg.workspaces[0];
    if (firstWs && onSelectWorkspace) {
      onSelectWorkspace(firstWs);
      return;
    }
    const firstWorker = pg.workers[0];
    if (firstWorker) onSelectAgent(firstWorker.agent);
  };

  return el(
    "svg",
    {
      "data-testid": "office-iso-svg",
      "data-motion": motionAttr,
      "data-archetype": resolvedArchetype,
      viewBox: `0 0 ${OFFICE_W} ${H}`,
      width: "100%",
      role: "img",
      "aria-label": t("botGraph.viewModeOffice"),
      style: { display: "block", width: "100%", height: "auto" },
    },
    el("style", null, scopedStyleCss),
    el(
      "defs",
      null,
      el(
        "linearGradient",
        { id: woodGradId, x1: "0%", y1: "0%", x2: "0%", y2: "100%" },
        el("stop", { offset: "0%", stopColor: o.tierFloor }),
        el("stop", { offset: "100%", stopColor: o.tierFloorAlt }),
      ),
      el(
        "radialGradient",
        { id: lampGlowId, cx: "50%", cy: "50%", r: "50%" },
        el("stop", { offset: "0%", stopColor: o.lampGlow }),
        el("stop", { offset: "100%", stopColor: "rgba(255,210,130,0)" }),
      ),
      el(
        "radialGradient",
        { id: screenGlowId, cx: "50%", cy: "50%", r: "50%" },
        el("stop", { offset: "0%", stopColor: o.screenGlow }),
        el("stop", { offset: "100%", stopColor: "rgba(96,165,250,0)" }),
      ),
      el(
        "pattern",
        {
          id: frostedHatchId,
          width: 10,
          height: 10,
          patternUnits: "userSpaceOnUse",
          patternTransform: "rotate(45)",
        },
        el("rect", { width: 10, height: 10, fill: o.frostedBg }),
        el("line", { x1: 0, y1: 0, x2: 0, y2: 10, stroke: o.frostedHatch, strokeWidth: 3 }),
      ),
    ),

    // Outer cozy room canvas backdrop
    el("rect", {
      x: 16,
      y: 12,
      width: OFFICE_W - 32,
      height: H - 24,
      rx: 18,
      fill: o.shellBg,
      stroke: o.tierBorder,
      strokeWidth: 1.4,
    }),

    // =========================================================================
    // 1F: COMMAND DECK
    // =========================================================================
    el(
      "g",
      { "data-testid": "office-floor-1f" },
      el("rect", {
        x: 28,
        y: t1Y,
        width: OFFICE_W - 56,
        height: t1H,
        rx: 14,
        fill: `url(#${woodGradId})`,
        stroke: o.tierBorder,
        strokeWidth: 1.4,
      }),
      el("rect", {
        x: 28,
        y: t1Y,
        width: OFFICE_W - 56,
        height: 22,
        rx: 14,
        fill: o.wallTrim,
        opacity: 0.72,
      }),
      renderFloorLabel(
        "f1-lbl",
        44,
        t1Y + 26,
        "1F",
        t("botGraph.officeFloor1Title"),
        t("botGraph.officeFloor1Subtitle", { owner: ownerDisplay, count: activeBots.length }),
        o,
      ),
      activeBots.length > 6
        ? el(
            "text",
            {
              "data-testid": "office-floor-1f-overflow",
              x: archX - 16,
              y: t1Y + 26,
              textAnchor: "end",
              fontSize: 10,
              fontWeight: 700,
              fill: o.textSub,
            },
            `+${activeBots.length - 6}`,
          )
        : null,
      renderDeskLamp("lamp-l", 108, t1Y + 76, lampGlowId, 54, o),
      renderDeskLamp("lamp-r", 616, t1Y + 74, lampGlowId, 52, o),
      renderPlant("plant-1f", 56, t1Y + 132, 0.92, o),

      // Director center round pedestal
      el(
        "g",
        {
          "data-testid": "office-owner-desk",
          style: { pointerEvents: "none" },
        },
        el("circle", { cx: dirX, cy: dirY, r: 64, fill: `url(#${lampGlowId})` }),
        el("ellipse", { cx: dirX, cy: dirY + 4, rx: 58, ry: 33, fill: o.deskSide }),
        el("ellipse", {
          cx: dirX,
          cy: dirY,
          rx: 58,
          ry: 31,
          fill: o.ownerDeskFill,
          stroke: o.hubRing,
          strokeWidth: 2.6,
        }),
        el("rect", {
          x: dirX - 24,
          y: dirY - 22,
          width: 22,
          height: 10,
          rx: 2,
          fill: o.laptopScreen,
          stroke: o.hubRing,
          strokeWidth: 1.2,
        }),
        el("rect", {
          x: dirX + 2,
          y: dirY - 22,
          width: 22,
          height: 10,
          rx: 2,
          fill: o.laptopScreen,
          stroke: o.hubRing,
          strokeWidth: 1.2,
        }),
        el(
          "text",
          {
            x: dirX,
            y: dirY + 8,
            textAnchor: "middle",
            fontSize: 13,
            fontWeight: 700,
            fill: o.ownerText,
          },
          truncateVisual(ownerDisplay, 96, 13),
        ),
        el(
          "text",
          {
            x: dirX,
            y: dirY + 21,
            textAnchor: "middle",
            fontSize: 10,
            fill: o.ownerSub,
          },
          t("botGraph.officeOwnerSeatLabel"),
        ),
      ),

      // Active Bot round desks
      ...botDeskPositions.map(({ bot, x, y }) => {
        const counts =
          botCountsById.get(bot.botId) ?? computeProgressCounts({ ok: 1, run: 0, warn: 0, bad: 0 });
        const bubble = resolveBotBubbleInfo(bot, t);
        const stCol = getBucketColor(bubble.bucket, o);
        const stInk = getBucketInk(bubble.bucket, o);
        const shortLabel = getBotDisplayShortLabel(bot, t("botGraph.liveFallbackBot"));
        const isSelected = selectedKey === bot.nodeKey;
        const bw = Math.max(58, estimateTextWidth(bubble.text, 10) + 14);
        const bx = x - bw / 2;
        const by = y - 60;
        const onPress = () => handleBotPress(bot);
        const showTooltip = () =>
          setTooltip({
            title: sanitizeLabel(bot.name, shortLabel),
            subtitle: `${shortLabel} · ${bubble.text}`,
            hint:
              bubble.bucket === "bad"
                ? t("botGraph.officeTooltipBlockerHint")
                : t("botGraph.officeTooltipDetailHint"),
            anchorX: x,
            anchorY: y - 48,
            bucket: bubble.bucket,
          });

        return el(
          "g",
          {
            key: `botdesk:${bot.botId}`,
            "data-testid": `office-bot-desk-${bot.botId}`,
            role: "button",
            tabIndex: 0,
            "aria-label": `${shortLabel} · ${bubble.text}`,
            style: { cursor: "pointer", outline: "none" },
            onClick: (ev?: { stopPropagation?: () => void }) => {
              ev?.stopPropagation?.();
              onPress();
            },
            onKeyDown: makeKeyHandler(onPress),
            onMouseEnter: showTooltip,
            onMouseLeave: () => setTooltip(null),
            onFocus: showTooltip,
            onBlur: () => setTooltip(null),
          },
          bubble.bucket === "bad"
            ? el("circle", {
                cx: x,
                cy: y,
                r: 34,
                fill: "none",
                stroke: o.bad,
                strokeWidth: 2,
                className: "office-anim-ripple",
                style: { pointerEvents: "none" },
              })
            : null,
          bubble.bucket === "run"
            ? el("circle", {
                cx: x,
                cy: y,
                r: 34,
                fill: "none",
                stroke: o.run,
                strokeWidth: 1.8,
                className: "office-anim-breathe",
                style: { pointerEvents: "none" },
              })
            : null,
          el("circle", {
            cx: x,
            cy: y,
            r: 30,
            fill: o.deskTop,
            stroke: isSelected ? o.hubRing : o.deskRim,
            strokeWidth: isSelected ? 2.6 : 1.4,
          }),
          ...buildRingSegments(x, y, 31.5, counts, o),
          renderBotAvatarGlyph(`botav-${bot.botId}`, bot, x, y, 38, o.isDark),
          // Status indicator dot
          el("circle", {
            cx: x + 19,
            cy: y - 19,
            r: 5.5,
            fill: stCol,
            stroke: o.tierFloor,
            strokeWidth: 1.6,
          }),
          // Speech bubble (`office-badge-status-*` for #218 approval split parity)
          el(
            "g",
            {
              "data-testid": `office-badge-status-${bot.botId}`,
              style: { pointerEvents: "none" },
            },
            el("rect", {
              x: bx,
              y: by,
              width: bw,
              height: 19,
              rx: 9.5,
              fill: o.bubbleBg,
              stroke: bubble.bucket === "bad" ? o.bad : o.bubbleBd,
              strokeWidth: bubble.isApproval ? 1.5 : 1.1,
            }),
            el("path", {
              d: `M ${x - 4} ${by + 19} L ${x} ${by + 24} L ${x + 4} ${by + 19}`,
              fill: o.bubbleBg,
              stroke: bubble.bucket === "bad" ? o.bad : o.bubbleBd,
              strokeWidth: 1,
            }),
            el(
              "text",
              {
                x,
                y: by + 13,
                textAnchor: "middle",
                fontSize: 10,
                fontWeight: 600,
                fill: bubble.bucket === "ok" ? o.textSub : stInk,
              },
              bubble.text,
            ),
          ),
          // Bot short label below desk
          el(
            "text",
            {
              x,
              y: y + 44,
              textAnchor: "middle",
              fontSize: 10.6,
              fontWeight: 700,
              fill: o.textMain,
            },
            truncateVisual(shortLabel, 84, 10.6),
          ),
        );
      }),

      // Upper-right History Archive Wall (hidden / paused bots)
      el(
        "g",
        { "data-testid": "office-archive-wall" },
        el("rect", {
          x: archX,
          y: archY,
          width: archW,
          height: archH,
          rx: 10,
          fill: o.archiveBg,
          stroke: o.wbFrame,
          strokeWidth: 1.3,
        }),
        el(
          "text",
          {
            x: archX + 12,
            y: archY + 19,
            fontSize: 10.2,
            fontWeight: 700,
            fill: o.textSub,
          },
          t("botGraph.officeArchiveWallTitle"),
        ),
        archivedBots.length === 0
          ? el(
              "text",
              {
                x: archX + archW / 2,
                y: archY + 72,
                textAnchor: "middle",
                fontSize: 10,
                fill: o.textSub,
              },
              t("botGraph.officeArchiveWallEmpty"),
            )
          : el(
              "g",
              null,
              ...archivedBots.slice(0, 2).map((lb, idx) => {
                const lx = archX + 12 + idx * 108;
                const ly = archY + 30;
                const lbShort = getBotDisplayShortLabel(lb, t("botGraph.liveFallbackBot"));
                const onPressLb = () => onSelectBot(lb);
                const showLbTip = () =>
                  setTooltip({
                    title: sanitizeLabel(lb.name, lbShort),
                    subtitle: `${t("botGraph.officeArchiveWallBadge")} · ${t("botGraph.officeStatusPaused")}`,
                    hint: t("botGraph.officeTooltipDetailHint"),
                    anchorX: lx + 49,
                    anchorY: ly,
                    bucket: null,
                  });
                return el(
                  "g",
                  {
                    key: `arch:${lb.botId}`,
                    "data-testid": `office-archive-bot-${lb.botId}`,
                    role: "button",
                    tabIndex: 0,
                    "aria-label": `${lbShort} · ${t("botGraph.officeStatusPaused")}`,
                    style: { cursor: "pointer", outline: "none" },
                    onClick: (ev?: { stopPropagation?: () => void }) => {
                      ev?.stopPropagation?.();
                      onPressLb();
                    },
                    onKeyDown: makeKeyHandler(onPressLb),
                    onMouseEnter: showLbTip,
                    onMouseLeave: () => setTooltip(null),
                    onFocus: showLbTip,
                    onBlur: () => setTooltip(null),
                  },
                  el("rect", {
                    x: lx,
                    y: ly,
                    width: 98,
                    height: 86,
                    rx: 8,
                    fill: o.archiveCardBg,
                    stroke: o.tierBorder,
                    strokeWidth: 1.1,
                  }),
                  renderBotAvatarGlyph(`archav-${lb.botId}`, lb, lx + 49, ly + 31, 34, o.isDark),
                  el(
                    "text",
                    {
                      x: lx + 49,
                      y: ly + 61,
                      textAnchor: "middle",
                      fontSize: 10,
                      fontWeight: 600,
                      fill: o.textMain,
                    },
                    truncateVisual(lbShort, 84, 10),
                  ),
                  el(
                    "text",
                    {
                      "data-testid": `office-badge-paused-${lb.botId}`,
                      x: lx + 49,
                      y: ly + 75,
                      textAnchor: "middle",
                      fontSize: 10,
                      fill: o.textSub,
                    },
                    t("botGraph.officeArchiveWallBadge"),
                  ),
                );
              }),
              archivedBots.length > 2
                ? el(
                    "text",
                    {
                      x: archX + archW - 12,
                      y: archY + 19,
                      textAnchor: "end",
                      fontSize: 10,
                      fill: o.textSub,
                    },
                    `+${archivedBots.length - 2}`,
                  )
                : null,
            ),
      ),
    ),

    // Corridor 1 -> 2
    el("rect", {
      x: 40,
      y: cor1Y,
      width: OFFICE_W - 80,
      height: 18,
      rx: 9,
      fill: o.corridorBg,
      stroke: o.tierBorder,
      strokeDasharray: "4 5",
      strokeWidth: 1,
    }),
    el(
      "text",
      {
        x: OFFICE_W / 2,
        y: cor1Y + 12.5,
        textAnchor: "middle",
        fontSize: 10,
        fill: o.textSub,
      },
      t("botGraph.officeCorridor1to2"),
    ),

    // =========================================================================
    // 2F: PROJECT ROOMS + PANTRY + FROSTED `闭门办公`
    // =========================================================================
    el(
      "g",
      { "data-testid": "office-floor-2f" },
      el("rect", {
        x: 28,
        y: t2Y,
        width: OFFICE_W - 56,
        height: t2H,
        rx: 14,
        fill: o.tierFloor,
        stroke: o.tierBorder,
        strokeWidth: 1.4,
      }),
      renderFloorLabel(
        "f2-lbl",
        44,
        t2Y + 23,
        "2F",
        t("botGraph.officeFloor2Title"),
        t("botGraph.officeFloor2Subtitle"),
        o,
      ),

      // Bot Zone Rooms containing Project Cards with horizontal 4-color progress bars
      ...zoneWidths.map(({ zone, x, w }) => {
        const projCount = zone.projects.length;
        const innerX = x + 12;
        const innerW = w - 24;
        let effCols = 1;
        if (innerW >= 460) effCols = 3;
        else if (innerW >= 280) effCols = 2;
        const cardGap = 8;
        const maxVisibleRows = 2;
        const maxVisibleCards = effCols * maxVisibleRows;
        const visibleProjects = zone.projects.slice(0, maxVisibleCards);
        const overflowProjectCount = Math.max(0, zone.projects.length - visibleProjects.length);
        const effCardW =
          effCols > 1 ? Math.floor((innerW - cardGap * (effCols - 1)) / effCols) : innerW;
        const effRows = Math.max(1, Math.ceil(visibleProjects.length / effCols));
        const effCardH = Math.max(54, Math.floor((rmH - 42 - cardGap * (effRows - 1)) / effRows));

        return el(
          "g",
          { key: `zone:${zone.zoneKey}`, "data-testid": `office-zone-${zone.zoneKey}` },
          el("rect", {
            x,
            y: rmY,
            width: w,
            height: rmH,
            rx: 12,
            fill: zone.rug,
            stroke: o.tierBorder,
            strokeWidth: 1.2,
          }),
          el("rect", {
            "data-testid": `office-door-open-${zone.zoneKey}`,
            x: x + Math.floor(w / 2) - 16,
            y: rmY + rmH - 3,
            width: 32,
            height: 4,
            rx: 2,
            fill: o.tierFloor,
            stroke: o.tierBorder,
            strokeWidth: 0.8,
            style: { pointerEvents: "none" },
          }),
          renderRoomBadge(`zbadge:${zone.zoneKey}`, x + 10, rmY + 8, zone.title, zone.accentHex, o),
          renderPlant(`zplant:${zone.zoneKey}`, x + w - 22, rmY + 24, 0.68, o),
          overflowProjectCount > 0
            ? el(
                "text",
                {
                  "data-testid": `office-zone-overflow-${zone.zoneKey}`,
                  x: x + w - 36,
                  y: rmY + 21,
                  textAnchor: "end",
                  fontSize: 10,
                  fontWeight: 700,
                  fill: o.textSub,
                },
                `+${overflowProjectCount}`,
              )
            : null,
          projCount === 0
            ? el(
                "g",
                null,
                renderWhiteboard(
                  `zwb:${zone.zoneKey}`,
                  innerX,
                  rmY + 38,
                  Math.min(110, innerW),
                  28,
                  o,
                ),
                el(
                  "text",
                  { x: innerX, y: rmY + 88, fontSize: 10.2, fontWeight: 700, fill: o.textMain },
                  t("botGraph.officeZoneCoordTitle"),
                ),
                zone.bot
                  ? renderStackedBar(
                      `zbar:${zone.zoneKey}`,
                      innerX,
                      rmY + 98,
                      Math.min(180, innerW),
                      7,
                      botCountsById.get(zone.bot.botId) ??
                        computeProgressCounts({ ok: 1, run: 0, warn: 0, bad: 0 }),
                      o,
                    )
                  : null,
                el(
                  "text",
                  { x: innerX, y: rmY + 122, fontSize: 10, fill: o.textSub },
                  t("botGraph.officeZoneCoordSummary", {
                    tasks: zone.bot?.activeTaskCount ?? 0,
                  }),
                ),
              )
            : el(
                "g",
                null,
                ...visibleProjects.map((pg, pIdx) => {
                  const col = pIdx % effCols;
                  const row = Math.floor(pIdx / effCols);
                  const px = innerX + col * (effCardW + cardGap);
                  const py = rmY + 34 + row * (effCardH + cardGap);
                  let borderCol = o.tierBorder;
                  if (pg.hasBlocked) borderCol = o.bad;
                  else if (pg.hasRunning) borderCol = o.run;
                  let projBucket: CommandCenterStatusBucket = "ok";
                  if (pg.hasBlocked) projBucket = "bad";
                  else if (pg.hasRunning) projBucket = "run";
                  const onProjPress = () => handleProjectPress(pg);
                  const showProjTip = () =>
                    setTooltip({
                      title: pg.label,
                      subtitle: t("botGraph.officeProjectTooltipMeta", {
                        ws: pg.workspaces.length,
                        done: pg.counts.ok,
                        total: pg.counts.total,
                        run: pg.counts.run,
                        bad: pg.counts.bad,
                      }),
                      hint: pg.hasBlocked
                        ? t("botGraph.officeTooltipBlockerHint")
                        : t("botGraph.officeTooltipDetailHint"),
                      anchorX: px + effCardW / 2,
                      anchorY: py,
                      bucket: projBucket,
                    });
                  const statusParts: string[] = [];
                  if (pg.counts.run > 0)
                    statusParts.push(`${t("botGraph.ccBucketRunning")} ${pg.counts.run}`);
                  if (pg.counts.warn > 0)
                    statusParts.push(`${t("botGraph.liveStagePendingReview")} ${pg.counts.warn}`);
                  if (pg.counts.bad > 0)
                    statusParts.push(`${t("botGraph.ccBucketBlocked")} ${pg.counts.bad}`);
                  const line2 =
                    statusParts.length > 0
                      ? statusParts.join(" · ")
                      : t("botGraph.ccBucketSettled");
                  return el(
                    "g",
                    {
                      key: `proj:${pg.key}`,
                      "data-testid": `office-project-room-${pg.key}`,
                      role: "button",
                      tabIndex: 0,
                      "aria-label": `${pg.label} ${pg.counts.ok}/${pg.counts.total}`,
                      style: { cursor: "pointer", outline: "none" },
                      onClick: (ev?: { stopPropagation?: () => void }) => {
                        ev?.stopPropagation?.();
                        onProjPress();
                      },
                      onKeyDown: makeKeyHandler(onProjPress),
                      onMouseEnter: showProjTip,
                      onMouseLeave: () => setTooltip(null),
                      onFocus: showProjTip,
                      onBlur: () => setTooltip(null),
                    },
                    el("rect", {
                      x: px,
                      y: py,
                      width: effCardW,
                      height: effCardH,
                      rx: 10,
                      fill: pg.hasBlocked ? o.rugBlk : o.rugSub[pIdx % o.rugSub.length]!,
                      stroke: borderCol,
                      strokeWidth: pg.hasBlocked ? 1.8 : 1.1,
                    }),
                    el(
                      "text",
                      {
                        x: px + 9,
                        y: py + 16,
                        fontSize: 10.4,
                        fontWeight: 700,
                        fill: o.textMain,
                      },
                      truncateVisual(pg.label, effCardW - 50, 10.4),
                    ),
                    el(
                      "text",
                      {
                        x: px + effCardW - 9,
                        y: py + 16,
                        textAnchor: "end",
                        fontSize: 10,
                        fontWeight: 700,
                        fill: pg.hasBlocked ? o.badInk : o.textSub,
                      },
                      `${pg.counts.ok}/${pg.counts.total}`,
                    ),
                    renderStackedBar(
                      `pbar:${pg.key}`,
                      px + 9,
                      py + 23,
                      effCardW - 18,
                      6,
                      pg.counts,
                      o,
                    ),
                    el(
                      "text",
                      { x: px + 9, y: py + 41, fontSize: 10, fill: o.textSub },
                      t("botGraph.officeProjectWsCount", { count: pg.workspaces.length }),
                    ),
                    el(
                      "text",
                      {
                        x: px + 9,
                        y: py + 55,
                        fontSize: 10,
                        fontWeight: pg.hasBlocked ? 700 : 500,
                        fill: pg.hasBlocked ? o.badInk : o.textSub,
                      },
                      truncateVisual(line2, effCardW - 18, 10),
                    ),
                  );
                }),
              ),
        );
      }),

      // Right column top: Pantry nook (`office-room-room:pantry` parity!)
      el(
        "g",
        {
          "data-testid": pantryRoom
            ? `office-room-${pantryRoom.roomId}`
            : "office-room-pantry-corner",
        },
        el("rect", {
          x: rightColX,
          y: rmY,
          width: rightColW,
          height: 86,
          rx: 12,
          fill: o.rugCmo,
          stroke: o.tierBorder,
          strokeWidth: 1.2,
        }),
        renderRoomBadge(
          "pantry-badge",
          rightColX + 10,
          rmY + 8,
          pantryRoom ? t("botGraph.officeRoomPantry") : t("botGraph.officeContentCornerTitle"),
          o.hubRing,
          o,
        ),
        renderWhiteboard("pantry-wb", rightColX + 12, rmY + 34, 86, 25, o),
        // Mini bookshelf
        el("rect", {
          x: rightColX + 108,
          y: rmY + 34,
          width: 46,
          height: 25,
          rx: 3,
          fill: o.deskSide,
          stroke: o.deskRim,
          strokeWidth: 0.9,
        }),
        el("rect", { x: rightColX + 113, y: rmY + 37, width: 6, height: 8, rx: 1, fill: o.run }),
        el("rect", { x: rightColX + 121, y: rmY + 38, width: 5, height: 7, rx: 1, fill: o.ok }),
        el("rect", { x: rightColX + 128, y: rmY + 37, width: 6, height: 8, rx: 1, fill: o.warn }),
        el("rect", {
          x: rightColX + 114,
          y: rmY + 48,
          width: 12,
          height: 8,
          rx: 1,
          fill: "#f8fafc",
          opacity: 0.78,
        }),
        renderPlant("pantry-plant", rightColX + 176, rmY + 56, 0.72, o),
        el(
          "text",
          { x: rightColX + 12, y: rmY + 75, fontSize: 10, fill: o.textSub },
          pantryRoom
            ? translateCount(
                t,
                pantryRoom.botCount,
                "botGraph.officeRoomMembersCountOne",
                "botGraph.officeRoomMembersCount",
              )
            : t("botGraph.officeContentCornerNote"),
        ),
      ),

      // Right column bottom: Frosted glass `闭门办公` privacy room (STRICTLY non-interactive & aggregate-only!)
      (() => {
        const privY = rmY + 96;
        const privH = 92;
        if (!privateRoomSummary) {
          return el(
            "g",
            {
              key: "priv:empty",
              "data-testid": "office-private-room-empty",
              "aria-disabled": "true",
              style: { pointerEvents: "none" },
            },
            el("rect", {
              x: rightColX,
              y: privY,
              width: rightColW,
              height: privH,
              rx: 12,
              fill: `url(#${frostedHatchId})`,
              stroke: o.frostedStroke,
              strokeWidth: 1.2,
              strokeDasharray: "4 4",
            }),
            el(
              "text",
              { x: rightColX + 14, y: privY + 34, fontSize: 11, fontWeight: 700, fill: o.textMain },
              t("botGraph.officeRoomPrivate"),
            ),
            el(
              "text",
              { x: rightColX + 14, y: privY + 56, fontSize: 10, fill: o.textSub },
              t("botGraph.officeRoomPrivateNone"),
            ),
          );
        }
        const summaryParts: string[] = [];
        if (privateRoomSummary.activeCount > 0) {
          summaryParts.push(
            t("botGraph.officeRoomPrivateActive", { count: privateRoomSummary.activeCount }),
          );
        }
        if (privateRoomSummary.blockedCount > 0) {
          summaryParts.push(
            t("botGraph.officeRoomPrivateBlocked", { count: privateRoomSummary.blockedCount }),
          );
        }
        let summaryLine1 = t("botGraph.officeRoomPrivateIdle");
        if (summaryParts.length > 0) {
          summaryLine1 = summaryParts.join(" · ");
        } else if (privateRoomSummary.hasPendingReply) {
          summaryLine1 = t("botGraph.officeRoomPrivatePendingReply");
        }
        const showReplyLine2 = summaryParts.length > 0 && privateRoomSummary.hasPendingReply;
        const titleText =
          privateRoomSummary.roomCount > 1
            ? `${t("botGraph.officeRoomPrivate")} (${privateRoomSummary.roomCount})`
            : t("botGraph.officeRoomPrivate");
        return el(
          "g",
          {
            key: `priv:${privateRoomSummary.roomKey}`,
            "data-testid": `office-private-room-${privateRoomSummary.roomKey}`,
            "aria-disabled": "true",
            style: { pointerEvents: "none" },
          },
          el("rect", {
            x: rightColX,
            y: privY,
            width: rightColW,
            height: privH,
            rx: 12,
            fill: `url(#${frostedHatchId})`,
            stroke: o.frostedStroke,
            strokeWidth: 1.5,
            strokeDasharray: "5 3",
          }),
          el("rect", {
            "data-testid": `office-door-closed-${privateRoomSummary.roomKey}`,
            x: rightColX + 10,
            y: privY + 10,
            width: 11,
            height: privH - 20,
            rx: 3,
            fill: o.isDark ? "rgba(203,213,225,0.28)" : "rgba(255,255,255,0.68)",
            stroke: o.textSub,
            strokeWidth: 1,
          }),
          el("circle", { cx: rightColX + 17, cy: privY + privH / 2, r: 1.7, fill: o.lampCap }),
          el(
            "text",
            { x: rightColX + 32, y: privY + 24, fontSize: 11, fontWeight: 700, fill: o.textMain },
            titleText,
          ),
          el(
            "text",
            {
              x: rightColX + 32,
              y: privY + 42,
              fontSize: 10,
              fontWeight: 600,
              fill: privateRoomSummary.blockedCount > 0 ? o.badInk : o.runInk,
            },
            summaryLine1,
          ),
          showReplyLine2
            ? el(
                "text",
                {
                  x: rightColX + 32,
                  y: privY + 57,
                  fontSize: 10,
                  fontWeight: 600,
                  fill: o.warnInk,
                },
                t("botGraph.officeRoomPrivatePendingReply"),
              )
            : null,
          el(
            "text",
            {
              x: rightColX + 32,
              y: privY + (showReplyLine2 ? 73 : 62),
              fontSize: 10,
              fill: o.textSub,
            },
            t("botGraph.officeRoomPrivateSubtitle"),
          ),
          !showReplyLine2
            ? el(
                "text",
                { x: rightColX + 32, y: privY + 79, fontSize: 10, fill: o.textSub },
                t("botGraph.officeRoomPrivatePrivacyNote"),
              )
            : null,
        );
      })(),
    ),

    // Corridor 2 -> 3
    el("rect", {
      x: 40,
      y: cor2Y,
      width: OFFICE_W - 80,
      height: 18,
      rx: 9,
      fill: o.corridorBg,
      stroke: o.tierBorder,
      strokeDasharray: "4 5",
      strokeWidth: 1,
    }),
    el(
      "text",
      {
        x: OFFICE_W / 2,
        y: cor2Y + 12.5,
        textAnchor: "middle",
        fontSize: 10,
        fill: o.textSub,
      },
      t("botGraph.officeCorridor2to3", { count: allWorkers.length }),
    ),

    // =========================================================================
    // 3F: CARTOON DIGITAL EMPLOYEE WORKSTATIONS (Project Islands)
    // =========================================================================
    el(
      "g",
      { "data-testid": "office-floor-3f" },
      el("rect", {
        x: 28,
        y: t3Y,
        width: OFFICE_W - 56,
        height: t3H,
        rx: 14,
        fill: o.tierFloorAlt,
        stroke: o.tierBorder,
        strokeWidth: 1.4,
      }),
      renderFloorLabel(
        "f3-lbl",
        44,
        t3Y + 21,
        "3F",
        t("botGraph.officeFloor3Title", { count: projectGroups.length }),
        t("botGraph.officeFloor3Subtitle"),
        o,
      ),
      el(
        "text",
        {
          x: OFFICE_W - 44,
          y: t3Y + 21,
          textAnchor: "end",
          fontSize: 10,
          fill: o.textSub,
        },
        o.isDark ? t("botGraph.officeThemeNoteDark") : t("botGraph.officeThemeNoteLight"),
      ),

      islandPlacements.placements.length === 0
        ? el(
            "text",
            {
              x: OFFICE_W / 2,
              y: t3Y + 86,
              textAnchor: "middle",
              fontSize: 11,
              fill: o.textSub,
            },
            t("botGraph.officeFloor3Empty"),
          )
        : null,

      ...islandPlacements.placements.map(({ pg, x, y, w, h, cols }, idx) => {
        const displayedWorkers = pg.workers.slice(0, 20);
        const effCols = Math.max(1, cols);
        const colSpacing = Math.max(66, (w - 28) / effCols);
        return el(
          "g",
          {
            key: `island:${pg.key}`,
            "data-testid": `office-island-${pg.key}`,
          },
          el("rect", {
            x,
            y,
            width: w,
            height: h,
            rx: 12,
            fill: pg.hasBlocked ? o.rugBlk : o.rugSub[idx % o.rugSub.length]!,
            stroke: pg.hasBlocked ? o.bad : o.tierBorder,
            strokeWidth: pg.hasBlocked ? 1.6 : 1,
          }),
          el(
            "text",
            {
              x: x + 12,
              y: y + 18,
              fontSize: 10.5,
              fontWeight: 700,
              fill: o.textMain,
            },
            truncateVisual(pg.label, w - 118, 10.5),
          ),
          renderStackedBar(`ibar:${pg.key}`, x + w - 98, y + 10, 52, 6.5, pg.counts, o, 3),
          el(
            "text",
            {
              x: x + w - 10,
              y: y + 17.5,
              textAnchor: "end",
              fontSize: 10,
              fontWeight: 700,
              fill: pg.hasBlocked ? o.badInk : o.textSub,
            },
            `${pg.counts.ok}/${pg.counts.total}`,
          ),
          ...displayedWorkers.map((worker, wIdx) => {
            const cIdx = wIdx % effCols;
            const rIdx = Math.floor(wIdx / effCols);
            const wx = x + 10 + colSpacing * (cIdx + 0.5);
            const wy = y + 58 + rIdx * 84;
            const seed = hashSeed(worker.agent.agentId) + idx * 7 + wIdx;
            return renderCartoonEmployee({
              worker,
              cx: wx,
              cy: wy,
              seed,
              isSelected: selectedKey === worker.agent.nodeKey,
              o,
              screenGlowId,
              approvalBadgeFill: theme.colors.statusWarning,
              t,
              onPress: () => handleWorkerPress(worker),
              onHoverStart: (ax, ay) =>
                setTooltip({
                  title: worker.title,
                  subtitle: worker.branchLabel
                    ? `${worker.projectLabel} / ${worker.branchLabel} · ${worker.statusLabel}`
                    : `${worker.projectLabel} · ${worker.statusLabel}`,
                  hint:
                    worker.bucket === "bad"
                      ? t("botGraph.officeTooltipBlockerHint")
                      : t("botGraph.officeTooltipDetailHint"),
                  anchorX: ax,
                  anchorY: ay,
                  bucket: worker.bucket,
                }),
              onHoverEnd: () => setTooltip(null),
            });
          }),
          pg.workers.length > 20
            ? el(
                "text",
                {
                  x: x + w - 12,
                  y: y + h - 8,
                  textAnchor: "end",
                  fontSize: 10,
                  fill: o.textSub,
                },
                `+${pg.workers.length - 20}`,
              )
            : null,
        );
      }),

      // Overflow slots strip (preserves `office-slot-subagent_overflow-*` & `office-slot-duty_lounge_overflow-*` test contracts)
      hasOverflowRow
        ? el(
            "g",
            { "data-testid": "office-overflow-strip" },
            dutyLoungeRoom
              ? el(
                  "g",
                  {
                    "data-testid": `office-room-sign-${dutyLoungeRoom.roomId}`,
                    style: { pointerEvents: "none" },
                  },
                  el(
                    "text",
                    {
                      x: OFFICE_W - 44,
                      y: islandPlacements.endY + 25,
                      textAnchor: "end",
                      fontSize: 10,
                      fontWeight: 600,
                      fill: o.textSub,
                    },
                    t("botGraph.officeRoomDutyLounge"),
                  ),
                )
              : null,
            ...overflowSlots.map((slot, sIdx) => {
              const sx = 40 + sIdx * 176;
              const sy = islandPlacements.endY + 6;
              const sw = 166;
              const sh = 30;
              const slotText =
                slot.kind === "duty_lounge_overflow"
                  ? t("botGraph.officeRoomDutyLoungeCount", { count: slot.overflowCount })
                  : t("botGraph.officeRoomOverflowDesk", { count: slot.overflowCount });
              const onSlotPress = () => onSelectOverflow(slot);
              return el(
                "g",
                {
                  key: `ov:${slot.slotId}`,
                  "data-testid": `office-slot-${slot.kind}-${slot.slotId}`,
                  role: "button",
                  tabIndex: 0,
                  "aria-label": slotText,
                  style: { cursor: "pointer", outline: "none" },
                  onClick: (ev?: { stopPropagation?: () => void }) => {
                    ev?.stopPropagation?.();
                    onSlotPress();
                  },
                  onKeyDown: makeKeyHandler(onSlotPress),
                },
                el("rect", {
                  x: sx,
                  y: sy,
                  width: sw,
                  height: sh,
                  rx: 8,
                  fill: o.badgeBg,
                  stroke: o.tierBorder,
                  strokeWidth: 1,
                }),
                el(
                  "text",
                  {
                    x: sx + sw / 2,
                    y: sy + 18.5,
                    textAnchor: "middle",
                    fontSize: 10,
                    fontWeight: 600,
                    fill: o.textMain,
                  },
                  truncateVisual(slotText, sw - 16, 10),
                ),
              );
            }),
          )
        : null,
    ),

    // Unified sibling label/badge overlay (zero nested role="button" inside desk button)
    el(
      "g",
      { "data-testid": "office-label-overlay" },
      ...botDeskPositions.flatMap(({ bot, x, y }) => {
        const items: React.ReactElement[] = [];
        const corners = computeLiveBotCornerBadges({
          bot,
          historyCount: historyCountsByBot.get(bot.botId) ?? 0,
          referenceIso: topology.generatedAt,
        });
        const blockedCount = Math.max(0, bot.outgoingSummary?.blockedCount ?? 0);
        const outgoingText = bot.outgoingSummary
          ? formatOutgoingSummaryLabel(bot.outgoingSummary, {
              wsAgents: (ws, agents) =>
                t(
                  agents === 1
                    ? "botGraph.liveOutSummaryWsAgentsOne"
                    : "botGraph.liveOutSummaryWsAgents",
                  { ws, agents },
                ),
              agents: (agents) =>
                translateCount(
                  t,
                  agents,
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
        // Stack outgoing pill & schedule pill cleanly centered BELOW each bot ring (zero collision w/ Archive Wall or corridor divider!)
        if (outgoingText) {
          const outW = Math.min(118, Math.max(54, estimateTextWidth(outgoingText, 10) + 14));
          const canOpenBlocked = blockedCount > 0 && Boolean(onOpenBotBlockedTasks);
          const onBlockedPress = () => onOpenBotBlockedTasks?.(bot);
          items.push(
            el(
              "g",
              {
                key: `out:${bot.botId}`,
                "data-testid": `office-badge-outgoing-${bot.botId}`,
                ...(canOpenBlocked
                  ? {
                      role: "button",
                      tabIndex: 0,
                      "aria-label": outgoingText,
                      style: { cursor: "pointer", outline: "none" },
                      onClick: (ev?: { stopPropagation?: () => void }) => {
                        ev?.stopPropagation?.();
                        onBlockedPress();
                      },
                      onKeyDown: makeKeyHandler(onBlockedPress),
                    }
                  : { style: { pointerEvents: "none" } }),
              },
              el("rect", {
                x: x - outW / 2,
                y: y + 50,
                width: outW,
                height: 16,
                rx: 8,
                fill: blockedCount > 0 ? o.rugBlk : o.badgeBg,
                stroke: blockedCount > 0 ? o.bad : o.tierBorder,
                strokeWidth: 0.9,
              }),
              el(
                "text",
                {
                  x,
                  y: y + 61.5,
                  textAnchor: "middle",
                  fontSize: 10,
                  fontWeight: blockedCount > 0 ? 700 : 500,
                  fill: blockedCount > 0 ? o.badInk : o.textSub,
                },
                truncateVisual(outgoingText, outW - 10, 10),
              ),
            ),
          );
        }
        if (corners.firstScheduleTime) {
          const schedText =
            corners.extraScheduleCount > 0
              ? `${corners.firstScheduleTime} ${t("botGraph.liveScheduleMoreCount", { count: corners.extraScheduleCount })}`
              : corners.firstScheduleTime;
          const schedW = Math.min(112, Math.max(58, estimateTextWidth(schedText, 10) + 14));
          const schedY = outgoingText ? y + 69 : y + 50;
          const canOpenSched = Boolean(onOpenBotSchedules);
          const onSchedPress = () => onOpenBotSchedules?.(bot);
          items.push(
            el(
              "g",
              {
                key: `sched:${bot.botId}`,
                "data-testid": `office-badge-schedule-${bot.botId}`,
                ...(canOpenSched
                  ? {
                      role: "button",
                      tabIndex: 0,
                      "aria-label": schedText,
                      style: { cursor: "pointer", outline: "none" },
                      onClick: (ev?: { stopPropagation?: () => void }) => {
                        ev?.stopPropagation?.();
                        onSchedPress();
                      },
                      onKeyDown: makeKeyHandler(onSchedPress),
                    }
                  : { style: { pointerEvents: "none" } }),
              },
              el("rect", {
                x: x - schedW / 2,
                y: schedY,
                width: schedW,
                height: 15,
                rx: 7.5,
                fill: o.badgeBg,
                stroke: o.tierBorder,
                strokeWidth: 0.8,
              }),
              el(
                "text",
                {
                  x,
                  y: schedY + 11,
                  textAnchor: "middle",
                  fontSize: 10,
                  fill: o.textSub,
                },
                truncateVisual(schedText, schedW - 10, 10),
              ),
            ),
          );
        }
        return items;
      }),
    ),

    // Always render tooltip last so it sits cleanly above all floors & cards
    tooltipNode,
  );
}
