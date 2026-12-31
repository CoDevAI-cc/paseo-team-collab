import {
  dedupeCrossKindEdgeItems,
  type BotGraphTopologyAgentSummary,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyEdge,
  type BotGraphTopologyMemberNode,
  type BotGraphTopologyPayload,
  type BotGraphTopologyWorkspaceGroup,
} from "../shared/contracts.js";
import type { CommandCenterPalette } from "./bot-command-center-theme.js";
import {
  buildTopologyNodeToBotResolver,
  getBotDisplayShortLabel,
  sanitizeLiveText,
} from "./bot-graph-live-model.js";

/**
 * Dual grouping axis shared across Ecosystem (Galaxy) and Hierarchy (Flow) views.
 * Strictly organizes data as 3 layers:
 *   - `status`: Status Group -> Project Sub-cluster -> Workspace -> Agents
 *   - `project`: Project Group -> Workspace -> Status-stratified Agents
 */
export type CommandCenterGroupBy = "status" | "project";

/**
 * Four unified command-center progress buckets aligned with `#218` status semantics:
 *   - `bad` (red): blocked / failed / error
 *   - `warn` (amber): waiting_permission / pending_reply / pending_confirm / needs_review
 *   - `run` (blue): running / initializing
 *   - `ok` (green): settled / done / idle
 */
export type CommandCenterStatusBucket = "bad" | "warn" | "run" | "ok";

export const COMMAND_CENTER_STATUS_ORDER: readonly CommandCenterStatusBucket[] = [
  "bad",
  "warn",
  "run",
  "ok",
] as const;

export interface CommandCenterProgressCounts {
  readonly ok: number;
  readonly run: number;
  readonly warn: number;
  readonly bad: number;
  readonly total: number;
  readonly okPct: number;
}

export interface CommandCenterAgentEntry {
  readonly agent: BotGraphTopologyAgentSummary;
  readonly bucket: CommandCenterStatusBucket;
  readonly title: string;
}

export interface CommandCenterWorkspaceEntry {
  readonly workspace: BotGraphTopologyWorkspaceGroup;
  readonly projectKey: string;
  readonly projectLabel: string;
  readonly workspaceLabel: string;
  readonly branchLabel: string | null;
  readonly ownerBotId: string | null;
  readonly ownerLabel: string | null;
  readonly dominantBucket: CommandCenterStatusBucket;
  readonly counts: CommandCenterProgressCounts;
  readonly agents: readonly CommandCenterAgentEntry[];
  readonly agentsByBucket: Readonly<
    Record<CommandCenterStatusBucket, readonly CommandCenterAgentEntry[]>
  >;
  readonly blockedCount: number;
}

export interface CommandCenterProjectSubgroup {
  readonly projectKey: string;
  readonly projectLabel: string;
  readonly workspaces: readonly CommandCenterWorkspaceEntry[];
  readonly counts: CommandCenterProgressCounts;
  readonly dominantBucket: CommandCenterStatusBucket;
}

export interface CommandCenterGroupEntry {
  readonly groupKey: string;
  readonly groupKind: CommandCenterGroupBy;
  readonly statusBucket?: CommandCenterStatusBucket;
  readonly projectKey?: string;
  readonly label: string;
  readonly dominantBucket: CommandCenterStatusBucket;
  readonly counts: CommandCenterProgressCounts;
  readonly workspaceCount: number;
  readonly projectSubgroups: readonly CommandCenterProjectSubgroup[];
  readonly workspaces: readonly CommandCenterWorkspaceEntry[];
}

export interface SegmentedRingArc {
  readonly bucket: CommandCenterStatusBucket;
  readonly stroke: string;
  readonly value: number;
  readonly dashArray: string;
  readonly dashOffset: number;
}

export interface StackedBarSegment {
  readonly bucket: CommandCenterStatusBucket;
  readonly color: string;
  readonly count: number;
  readonly ratio: number;
  readonly widthPct: number;
}

export interface EcoClusterCircle {
  readonly clusterKey: string;
  readonly label: string;
  readonly groupKind: CommandCenterGroupBy;
  readonly bucket: CommandCenterStatusBucket;
  readonly cx: number;
  readonly cy: number;
  readonly rx: number;
  readonly ry: number;
  readonly counts: CommandCenterProgressCounts;
  readonly workspaceCount: number;
  readonly subClusters: readonly EcoSubClusterCircle[];
}

export interface EcoSubClusterCircle {
  readonly subKey: string;
  readonly label: string;
  readonly cx: number;
  readonly cy: number;
  readonly rx: number;
  readonly ry: number;
  readonly bucket: CommandCenterStatusBucket;
}

export interface EcoSatelliteDot {
  readonly nodeKey: string;
  readonly agent: BotGraphTopologyAgentSummary;
  readonly bucket: CommandCenterStatusBucket;
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly quadrant: 0 | 1 | 2 | 3;
  readonly title: string;
}

export interface EcoWorkspaceNode {
  readonly entry: CommandCenterWorkspaceEntry;
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly label: string;
  readonly satellites: readonly EcoSatelliteDot[];
  readonly arcs: readonly SegmentedRingArc[];
}

export interface EcoBotNode {
  readonly bot: BotGraphTopologyBotNode;
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly bucket: CommandCenterStatusBucket;
  readonly shortLabel: string;
}

export interface EcoOwnerNode {
  readonly member: BotGraphTopologyMemberNode;
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly label: string;
}

export interface EcoEdgeSpec {
  readonly edgeKey: string;
  readonly fromNodeKey: string;
  readonly toNodeKey: string;
  readonly d: string;
  readonly midX: number;
  readonly midY: number;
  readonly bucket: CommandCenterStatusBucket;
  readonly isHistory: boolean;
  readonly isBlocked: boolean;
  readonly count: number;
  readonly sourceEdges: readonly BotGraphTopologyEdge[];
  readonly animated: boolean;
  readonly pulseDurationSec: number;
}

export interface EcoContentBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly width: number;
  readonly height: number;
}

export interface EcoGalaxyLayout {
  readonly width: number;
  readonly height: number;
  readonly contentBounds: EcoContentBounds;
  readonly owner: EcoOwnerNode | null;
  readonly extraOwners: readonly EcoOwnerNode[];
  readonly orbitCenterX: number;
  readonly orbitCenterY: number;
  readonly orbitRadius: number;
  readonly bots: readonly EcoBotNode[];
  readonly clusters: readonly EcoClusterCircle[];
  readonly workspaceNodes: readonly EcoWorkspaceNode[];
  readonly edges: readonly EcoEdgeSpec[];
}

export interface FlowOrthogonalEdge {
  readonly edgeKey: string;
  readonly fromBotNodeKey: string;
  readonly toGroupKey: string;
  readonly d: string;
  readonly bucket: CommandCenterStatusBucket;
  readonly isBlocked: boolean;
  readonly count: number;
}

const BUCKET_URGENCY_RANK: Readonly<Record<CommandCenterStatusBucket, number>> = {
  bad: 0,
  warn: 1,
  run: 2,
  ok: 3,
};

export function resolveBucketColor(
  bucket: CommandCenterStatusBucket,
  palette: CommandCenterPalette,
): string {
  if (bucket === "bad") return palette.bad;
  if (bucket === "warn") return palette.warn;
  if (bucket === "run") return palette.run;
  return palette.ok;
}

export function resolveBucketSoftColor(
  bucket: CommandCenterStatusBucket,
  palette: CommandCenterPalette,
): string {
  if (bucket === "bad") return palette.badSoft;
  if (bucket === "warn") return palette.warnSoft;
  if (bucket === "run") return palette.runSoft;
  return palette.okSoft;
}

export function resolveBucketBorderColor(
  bucket: CommandCenterStatusBucket,
  palette: CommandCenterPalette,
): string {
  if (bucket === "bad") return palette.badBorder;
  if (bucket === "warn") return palette.warnBorder;
  if (bucket === "run") return palette.runBorder;
  return palette.okBorder;
}

export function classifyAgentStatusBucket(
  agent: Pick<BotGraphTopologyAgentSummary, "runtimeStatus" | "pendingPermissions">,
): CommandCenterStatusBucket {
  const rs = String(agent.runtimeStatus ?? "")
    .trim()
    .toLowerCase();
  if (rs === "failed" || rs === "error" || rs === "blocked") {
    return "bad";
  }
  if (
    agent.pendingPermissions.length > 0 ||
    rs === "waiting_permission" ||
    rs === "needs_input" ||
    rs === "delegation_waiting"
  ) {
    return "warn";
  }
  if (rs === "running" || rs === "initializing") {
    return "run";
  }
  return "ok";
}

export function classifyBotStatusBucket(
  bot: Pick<
    BotGraphTopologyBotNode,
    | "status"
    | "waitingPermissionCount"
    | "needsReplyThreadCount"
    | "driftAlertTaskCount"
    | "blockedByCalleeCount"
    | "delegationWaitingCount"
    | "outgoingSummary"
  >,
): CommandCenterStatusBucket {
  if (
    bot.status === "error" ||
    (bot.outgoingSummary?.blockedCount ?? 0) > 0 ||
    bot.driftAlertTaskCount > 0
  ) {
    return "bad";
  }
  if (
    bot.waitingPermissionCount > 0 ||
    bot.status === "waiting_permission" ||
    (bot.needsReplyThreadCount ?? 0) > 0 ||
    bot.status === "needs_input" ||
    (bot.blockedByCalleeCount ?? 0) > 0 ||
    (bot.delegationWaitingCount ?? 0) > 0 ||
    bot.status === "delegation_waiting"
  ) {
    return "warn";
  }
  if (bot.status === "paused") {
    return "warn";
  }
  if (bot.status === "running") {
    return "run";
  }
  return "ok";
}

export function computeProgressCounts(buckets: {
  ok: number;
  run: number;
  warn: number;
  bad: number;
}): CommandCenterProgressCounts {
  const ok = Math.max(0, buckets.ok);
  const run = Math.max(0, buckets.run);
  const warn = Math.max(0, buckets.warn);
  const bad = Math.max(0, buckets.bad);
  const total = ok + run + warn + bad;
  const okPct = total > 0 ? Math.round((ok / total) * 100) : 0;
  return { ok, run, warn, bad, total, okPct };
}

export function pickDominantBucket(
  counts: Pick<CommandCenterProgressCounts, "ok" | "run" | "warn" | "bad">,
): CommandCenterStatusBucket {
  if (counts.bad > 0) return "bad";
  if (counts.warn > 0) return "warn";
  if (counts.run > 0) return "run";
  return "ok";
}

/**
 * Truncate workspace labels generously so names like `team-collab 主仓` stay readable.
 */
export function formatGenerousWorkspaceLabel(raw: string, maxChars = 24): string {
  const clean = sanitizeLiveText(raw);
  if (!clean) return "";
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1)}…`;
}

export function buildSegmentedRingArcs(
  counts: CommandCenterProgressCounts,
  radius: number,
  palette: CommandCenterPalette,
): SegmentedRingArc[] {
  const circumference = 2 * Math.PI * radius;
  if (counts.total <= 0) {
    return [
      {
        bucket: "ok",
        stroke: palette.borderStrong,
        value: 0,
        dashArray: `${circumference.toFixed(2)} ${circumference.toFixed(2)}`,
        dashOffset: 0,
      },
    ];
  }
  const ordered: Array<{ bucket: CommandCenterStatusBucket; value: number }> = [
    { bucket: "bad", value: counts.bad },
    { bucket: "warn", value: counts.warn },
    { bucket: "run", value: counts.run },
    { bucket: "ok", value: counts.ok },
  ];
  const nonZero = ordered.filter((seg) => seg.value > 0);
  const gap = nonZero.length > 1 ? 2.5 : 0;
  let consumed = 0;
  return nonZero.map((seg) => {
    const rawLen = (seg.value / counts.total) * circumference;
    const len = Math.max(2, rawLen - gap);
    const arc: SegmentedRingArc = {
      bucket: seg.bucket,
      stroke: resolveBucketColor(seg.bucket, palette),
      value: seg.value,
      dashArray: `${len.toFixed(2)} ${Math.max(0, circumference - len).toFixed(2)}`,
      dashOffset: -consumed,
    };
    consumed += rawLen;
    return arc;
  });
}

export function buildStackedBarSegments(
  counts: CommandCenterProgressCounts,
  palette: CommandCenterPalette,
): StackedBarSegment[] {
  if (counts.total <= 0) return [];
  const order: CommandCenterStatusBucket[] = ["ok", "run", "warn", "bad"];
  return order
    .map((bucket) => ({ bucket, count: counts[bucket] }))
    .filter((entry) => entry.count > 0)
    .map((entry) => {
      const ratio = entry.count / counts.total;
      return {
        bucket: entry.bucket,
        color: resolveBucketColor(entry.bucket, palette),
        count: entry.count,
        ratio,
        widthPct: Math.round(ratio * 1000) / 10,
      };
    });
}

function buildWorkspaceEntry(
  wg: BotGraphTopologyWorkspaceGroup,
  ownerBotById: ReadonlyMap<string, BotGraphTopologyBotNode>,
  fallbackWorkspaceLabel: string,
): CommandCenterWorkspaceEntry {
  const projectLabel =
    sanitizeLiveText(wg.projectName) || sanitizeLiveText(wg.name) || fallbackWorkspaceLabel;
  const projectKey = projectLabel.toLowerCase();
  const branchLabel = sanitizeLiveText(wg.branch) || null;
  const displayRaw = sanitizeLiveText(wg.displayLabel) || "";
  let workspaceLabel = fallbackWorkspaceLabel;
  if (displayRaw && displayRaw.includes(" / ")) {
    const branchPart = displayRaw.slice(displayRaw.indexOf(" / ") + 3).trim();
    workspaceLabel = branchPart || projectLabel;
  } else if (branchLabel) {
    workspaceLabel = branchLabel;
  } else if (displayRaw) {
    workspaceLabel = displayRaw;
  } else {
    workspaceLabel = projectLabel;
  }

  const ownerBotIdRaw = wg.ownerId?.startsWith("bot:")
    ? wg.ownerId.slice(4)
    : (wg.activeAgents.find((ag) => ag.ownerBotId)?.ownerBotId ?? null);
  const ownerBot = ownerBotIdRaw ? ownerBotById.get(ownerBotIdRaw) : undefined;
  const ownerLabel =
    sanitizeLiveText(wg.ownerName) || (ownerBot ? getBotDisplayShortLabel(ownerBot) : null);

  const blockedHint = Math.max(0, wg.outgoingSummary?.blockedCount ?? 0);

  const byBucket: Record<CommandCenterStatusBucket, CommandCenterAgentEntry[]> = {
    bad: [],
    warn: [],
    run: [],
    ok: [],
  };

  let ok = 0;
  let run = 0;
  let warn = 0;
  let bad = 0;

  wg.activeAgents.forEach((ag, idx) => {
    let bucket = classifyAgentStatusBucket(ag);
    // Reflect explicit workspace-level blocked hint on the first idle agent so
    // ring/bar progress color matches the blocked cluster without overriding
    // unrelated settled workspaces from Bot-level `warn` status.
    if (bucket === "ok" && idx === 0 && blockedHint > 0) {
      bucket = "bad";
    }
    const entry: CommandCenterAgentEntry = {
      agent: ag,
      bucket,
      title: sanitizeLiveText(ag.title) || `${workspaceLabel} #${idx + 1}`,
    };
    byBucket[bucket].push(entry);
    if (bucket === "bad") bad += 1;
    else if (bucket === "warn") warn += 1;
    else if (bucket === "run") run += 1;
    else ok += 1;
  });

  const sortedAgents: CommandCenterAgentEntry[] = [
    ...byBucket.bad,
    ...byBucket.warn,
    ...byBucket.run,
    ...byBucket.ok,
  ];
  const counts = computeProgressCounts({ ok, run, warn, bad });
  const dominantBucket = blockedHint > 0 ? "bad" : pickDominantBucket(counts);

  return {
    workspace: wg,
    projectKey,
    projectLabel,
    workspaceLabel,
    branchLabel,
    ownerBotId: ownerBotIdRaw,
    ownerLabel,
    dominantBucket,
    counts,
    agents: sortedAgents,
    agentsByBucket: byBucket,
    blockedCount: Math.max(blockedHint, byBucket.bad.length),
  };
}

function sumCounts(
  entries: readonly { counts: CommandCenterProgressCounts }[],
): CommandCenterProgressCounts {
  let ok = 0;
  let run = 0;
  let warn = 0;
  let bad = 0;
  entries.forEach((entry) => {
    ok += entry.counts.ok;
    run += entry.counts.run;
    warn += entry.counts.warn;
    bad += entry.counts.bad;
  });
  return computeProgressCounts({ ok, run, warn, bad });
}

function groupWorkspacesByProject(
  entries: readonly CommandCenterWorkspaceEntry[],
): CommandCenterProjectSubgroup[] {
  const map = new Map<string, { label: string; items: CommandCenterWorkspaceEntry[] }>();
  entries.forEach((entry) => {
    const existing = map.get(entry.projectKey);
    if (existing) {
      existing.items.push(entry);
    } else {
      map.set(entry.projectKey, { label: entry.projectLabel, items: [entry] });
    }
  });
  return Array.from(map.entries())
    .map(([projectKey, group]) => {
      const counts = sumCounts(group.items);
      return {
        projectKey,
        projectLabel: group.label,
        workspaces: [...group.items].sort((a, b) => {
          const r = BUCKET_URGENCY_RANK[a.dominantBucket] - BUCKET_URGENCY_RANK[b.dominantBucket];
          if (r !== 0) return r;
          return a.workspaceLabel.localeCompare(b.workspaceLabel);
        }),
        counts,
        dominantBucket: pickDominantBucket(counts),
      };
    })
    .sort((a, b) => {
      const r = BUCKET_URGENCY_RANK[a.dominantBucket] - BUCKET_URGENCY_RANK[b.dominantBucket];
      if (r !== 0) return r;
      return a.projectLabel.localeCompare(b.projectLabel);
    });
}

export function buildCommandCenterGroups(params: {
  topology: BotGraphTopologyPayload;
  visibleBots: readonly BotGraphTopologyBotNode[];
  visibleWorkspaces: readonly BotGraphTopologyWorkspaceGroup[];
  groupBy: CommandCenterGroupBy;
  fallbackWorkspaceLabel?: string;
  statusGroupLabels?: Partial<Record<CommandCenterStatusBucket, string>>;
}): {
  groups: CommandCenterGroupEntry[];
  allWorkspaces: CommandCenterWorkspaceEntry[];
  totalCounts: CommandCenterProgressCounts;
} {
  const { topology, visibleBots, visibleWorkspaces, groupBy } = params;
  const fallbackWs = params.fallbackWorkspaceLabel ?? "workspace";
  const ownerBotById = new Map<string, BotGraphTopologyBotNode>();
  topology.bots.forEach((bot) => {
    ownerBotById.set(bot.botId, bot);
  });
  visibleBots.forEach((bot) => {
    ownerBotById.set(bot.botId, bot);
  });

  const allWorkspaces = visibleWorkspaces.map((wg) =>
    buildWorkspaceEntry(wg, ownerBotById, fallbackWs),
  );
  const totalCounts = sumCounts(allWorkspaces);

  if (groupBy === "project") {
    const projectSubs = groupWorkspacesByProject(allWorkspaces);
    const groups: CommandCenterGroupEntry[] = projectSubs.map((sub) => ({
      groupKey: `proj:${sub.projectKey}`,
      groupKind: "project",
      projectKey: sub.projectKey,
      label: sub.projectLabel,
      dominantBucket: sub.dominantBucket,
      counts: sub.counts,
      workspaceCount: sub.workspaces.length,
      projectSubgroups: [sub],
      workspaces: sub.workspaces,
    }));
    return { groups, allWorkspaces, totalCounts };
  }

  // `status`: outer groups by unified 4-color status, inner sub-groups by project -> workspaces -> agents
  const byStatus: Record<CommandCenterStatusBucket, CommandCenterWorkspaceEntry[]> = {
    bad: [],
    warn: [],
    run: [],
    ok: [],
  };
  allWorkspaces.forEach((entry) => {
    byStatus[entry.dominantBucket].push(entry);
  });

  const defaultLabels: Readonly<Record<CommandCenterStatusBucket, string>> = {
    bad: "Blocked",
    warn: "Needs attention",
    run: "Running",
    ok: "Settled",
  };
  const labels = params.statusGroupLabels ?? defaultLabels;

  const groups: CommandCenterGroupEntry[] = COMMAND_CENTER_STATUS_ORDER.filter(
    (bucket) => byStatus[bucket].length > 0,
  ).map((bucket) => {
    const items = byStatus[bucket];
    const projectSubgroups = groupWorkspacesByProject(items);
    return {
      groupKey: `status:${bucket}`,
      groupKind: "status",
      statusBucket: bucket,
      label: labels[bucket] ?? defaultLabels[bucket],
      dominantBucket: bucket,
      counts: sumCounts(items),
      workspaceCount: items.length,
      projectSubgroups,
      workspaces: projectSubgroups.flatMap((s) => s.workspaces),
    };
  });

  return { groups, allWorkspaces, totalCounts };
}

interface ExclusionBox {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

function evalQuadraticBezier(
  sx: number,
  sy: number,
  cx: number,
  cy: number,
  ex: number,
  ey: number,
  t: number,
): { x: number; y: number } {
  const u = 1 - t;
  return {
    x: u * u * sx + 2 * u * t * cx + t * t * ex,
    y: u * u * sy + 2 * u * t * cy + t * t * ey,
  };
}

function isInsideAnyBox(x: number, y: number, boxes: readonly ExclusionBox[], pad = 10): boolean {
  return boxes.some(
    (b) => x + pad >= b.minX && x - pad <= b.maxX && y + pad >= b.minY && y - pad <= b.maxY,
  );
}

function trimLineToNodePerimeter(
  sx: number,
  sy: number,
  ex: number,
  ey: number,
  startMargin: number,
  endMargin: number,
): { sx: number; sy: number; ex: number; ey: number } {
  const dx = ex - sx;
  const dy = ey - sy;
  const dist = Math.hypot(dx, dy);
  if (dist <= startMargin + endMargin + 4) {
    return { sx, sy, ex, ey };
  }
  const ux = dx / dist;
  const uy = dy / dist;
  return {
    sx: sx + ux * startMargin,
    sy: sy + uy * startMargin,
    ex: ex - ux * endMargin,
    ey: ey - uy * endMargin,
  };
}

const DEFAULT_ON_CURVE_TS: readonly number[] = [
  0.5, 0.38, 0.62, 0.44, 0.56, 0.28, 0.72, 0.33, 0.67, 0.2, 0.8, 0.14, 0.86, 0.24, 0.76, 0.41, 0.59,
  0.47, 0.53, 0.17, 0.83, 0.31, 0.69, 0.36, 0.64,
];

function computeBoxOverlapArea(
  x: number,
  y: number,
  boxes: readonly ExclusionBox[],
  halfW = 11,
  halfH = 9,
): number {
  let area = 0;
  for (const b of boxes) {
    const ox = Math.max(0, Math.min(x + halfW, b.maxX) - Math.max(x - halfW, b.minX));
    const oy = Math.max(0, Math.min(y + halfH, b.maxY) - Math.max(y - halfH, b.minY));
    area += ox * oy;
  }
  return area;
}

function pickSafeEdgeCapsulePoint(params: {
  sx: number;
  sy: number;
  cx: number;
  cy: number;
  ex: number;
  ey: number;
  exclusionBoxes: readonly ExclusionBox[];
  placedCapsules: readonly { x: number; y: number }[];
  preferredTs: readonly number[];
}): { x: number; y: number } {
  const { sx, sy, cx, cy, ex, ey, exclusionBoxes, placedCapsules, preferredTs } = params;
  const minCapsuleDistance = (x: number, y: number) =>
    placedCapsules.reduce((min, p) => Math.min(min, Math.hypot(x - p.x, y - p.y)), 1000);
  const isClearOfCapsPreferred = (x: number, y: number) => minCapsuleDistance(x, y) >= 24;
  const isClearOfCapsMin = (x: number, y: number) => minCapsuleDistance(x, y) >= 22;

  const orderedTs = Array.from(new Set([...preferredTs, ...DEFAULT_ON_CURVE_TS]));
  const candidatePts = orderedTs.map((t) => evalQuadraticBezier(sx, sy, cx, cy, ex, ey, t));

  // 1) Pure on-curve search prioritizing both box clearance and cap-vs-cap separation.
  const onCurveStrict = candidatePts.find(
    (pt) => !isInsideAnyBox(pt.x, pt.y, exclusionBoxes, 18) && isClearOfCapsPreferred(pt.x, pt.y),
  );
  if (onCurveStrict) return onCurveStrict;

  const onCurveRelaxed = candidatePts.find(
    (pt) => !isInsideAnyBox(pt.x, pt.y, exclusionBoxes, 15) && isClearOfCapsPreferred(pt.x, pt.y),
  );
  if (onCurveRelaxed) return onCurveRelaxed;

  const onCurveTightCaps = candidatePts.find(
    (pt) => !isInsideAnyBox(pt.x, pt.y, exclusionBoxes, 15) && isClearOfCapsMin(pt.x, pt.y),
  );
  if (onCurveTightCaps) return onCurveTightCaps;

  // 2) Small perpendicular nudge capped strictly at <= 14px so badges never detach visually.
  const dx = ex - sx;
  const dy = ey - sy;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const tinyOffsets = [6, -6, 10, -10, 14, -14];
  const nudgedPts = candidatePts.flatMap((base) =>
    tinyOffsets.map((off) => ({ x: base.x + nx * off, y: base.y + ny * off })),
  );
  const nudgedClear = nudgedPts.find(
    (pt) => !isInsideAnyBox(pt.x, pt.y, exclusionBoxes, 15) && isClearOfCapsPreferred(pt.x, pt.y),
  );
  if (nudgedClear) return nudgedClear;

  const nudgedTightCaps = nudgedPts.find(
    (pt) => !isInsideAnyBox(pt.x, pt.y, exclusionBoxes, 15) && isClearOfCapsMin(pt.x, pt.y),
  );
  if (nudgedTightCaps) return nudgedTightCaps;

  // 3) Box-overlap fallback still strictly honors cap-vs-cap >= 22px before allowing overlap.
  const onCurveCapOnly = candidatePts.find((pt) => isClearOfCapsMin(pt.x, pt.y));
  if (onCurveCapOnly) return onCurveCapOnly;

  const nudgedCapOnly = nudgedPts.find((pt) => isClearOfCapsMin(pt.x, pt.y));
  if (nudgedCapOnly) return nudgedCapOnly;

  // 4) Final fallback across on-curve + <= 14px nudged points; cap-vs-cap collision has highest penalty.
  const allPts = [...candidatePts, ...nudgedPts];
  let bestPt = candidatePts[0] ?? evalQuadraticBezier(sx, sy, cx, cy, ex, ey, 0.5);
  let bestScore = Number.POSITIVE_INFINITY;
  for (const pt of allPts) {
    const minCapDist = minCapsuleDistance(pt.x, pt.y);
    const capPenalty = minCapDist < 22 ? (22 - minCapDist) * 10000 : 0;
    const overlapArea = computeBoxOverlapArea(pt.x, pt.y, exclusionBoxes);
    const score = capPenalty + overlapArea * 10;
    if (score < bestScore) {
      bestScore = score;
      bestPt = pt;
    }
  }
  return bestPt;
}

function buildQuadraticCurve(
  sx: number,
  sy: number,
  ex: number,
  ey: number,
  bend = 0.14,
  labelT = 0.45,
): { d: string; cx: number; cy: number; midX: number; midY: number } {
  const dx = ex - sx;
  const dy = ey - sy;
  const mx = (sx + ex) / 2;
  const my = (sy + ey) / 2;
  const nx = -dy * bend;
  const ny = dx * bend;
  const cx = mx + nx;
  const cy = my + ny;
  const mid = evalQuadraticBezier(sx, sy, cx, cy, ex, ey, labelT);
  return {
    d: `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`,
    cx,
    cy,
    midX: mid.x,
    midY: mid.y,
  };
}

export function computeMergedEdgeCount(
  sourceEdges: ReadonlyArray<Pick<BotGraphTopologyEdge, "count" | "items">>,
  dedupedCount: number,
): number {
  const rawTotal = sourceEdges.reduce((acc, se) => acc + Math.max(1, se.count), 0);
  const rawItems = sourceEdges.reduce((acc, se) => acc + se.items.length, 0);
  const duplicatesRemoved = Math.max(0, rawItems - dedupedCount);
  return Math.max(dedupedCount, rawTotal - duplicatesRemoved);
}

/**
 * Compute organic Galaxy / Ecosystem coordinates on a unified logical pixel grid
 * so the SVG backdrop (rings/satellites/links) and HTML nodes share exact 1:1 coordinates.
 *
 * - `status` mode strictly separates the left Command Orbit (`x <= 360`) from all right-hand
 *   Status nebula clusters (`x >= 398`), mathematically preventing cluster/Bot overlap.
 * - `project` mode arranges Project nebula pods around the centered Command Orbit with wide
 *   clearance for paired workspaces and outer viewport margins.
 */
export function computeEcosystemGalaxyLayout(params: {
  topology: BotGraphTopologyPayload;
  extraEdges?: readonly BotGraphTopologyEdge[];
  visibleBots: readonly BotGraphTopologyBotNode[];
  groups: readonly CommandCenterGroupEntry[];
  show30dOverlay: boolean;
  palette: CommandCenterPalette;
  width?: number;
  height?: number;
}): EcoGalaxyLayout {
  const { topology, extraEdges, visibleBots, groups, show30dOverlay, palette } = params;
  const isProjectMode = groups[0]?.groupKind === "project";
  const baseWidth = Math.max(1220, Math.round(params.width ?? 1260));
  const baseHeight = Math.max(700, Math.round(params.height ?? 720));

  const maxStatusSubCount = isProjectMode
    ? 0
    : groups.reduce((m, g) => Math.max(m, g.projectSubgroups.length), 0);

  const activeBotList = visibleBots.filter((bot) => bot.hidden !== true);
  const totalBots = Math.max(1, activeBotList.length);
  const isSparseProject = isProjectMode && groups.length <= 1;

  let orbitRadius: number;
  if (totalBots <= 4) {
    orbitRadius = 168;
  } else if (totalBots === 5) {
    orbitRadius = 156;
  } else {
    orbitRadius = 172;
  }

  // Size project-mode canvas dynamically so 5/6-bot orbits and multi-workspace clusters
  // always maintain >= 12px clearance without clipping.
  const projectClusterRadii = isProjectMode
    ? groups.map((group) => {
        if (group.workspaceCount >= 3) return { rx: 188, ry: 112 };
        if (group.workspaceCount === 2) return { rx: 166, ry: 94 };
        if (groups.length === 1) return { rx: 128, ry: 94 };
        return { rx: 122, ry: 86 };
      })
    : [];
  const maxProjectClusterRx = projectClusterRadii.reduce((m, r) => Math.max(m, r.rx), 122);
  const maxProjectClusterRy = projectClusterRadii.reduce((m, r) => Math.max(m, r.ry), 86);

  let width = baseWidth;
  let height = !isProjectMode && maxStatusSubCount >= 5 ? Math.max(baseHeight, 756) : baseHeight;
  if (isProjectMode) {
    if (groups.length === 1) {
      const neededRx = Math.max(356, orbitRadius + 82 + maxProjectClusterRx + 24);
      const minLeft = orbitRadius + 104;
      width = Math.max(baseWidth, minLeft + neededRx + maxProjectClusterRx + 36);
    } else if (groups.length === 2) {
      const neededRx = Math.max(368, orbitRadius + 82 + maxProjectClusterRx + 24);
      width = Math.max(baseWidth, 2 * (neededRx + maxProjectClusterRx + 28));
    } else if (totalBots >= 5) {
      width = Math.max(baseWidth, 1440);
      height = Math.max(baseHeight, totalBots >= 6 ? 1020 : 960);
    }
  }

  let orbitCenterX: number;
  if (isProjectMode) {
    orbitCenterX = isSparseProject ? Math.round(width * 0.34) : Math.round(width * 0.5);
  } else {
    orbitCenterX = totalBots <= 4 ? 232 : 240;
  }
  let orbitCenterY = isProjectMode ? Math.round(height * 0.5) : Math.round(height * 0.48);

  const primaryMember = topology.members[0] ?? null;
  let ownerNode: EcoOwnerNode | null = primaryMember
    ? {
        member: primaryMember,
        cx: orbitCenterX,
        cy: orbitCenterY,
        r: 42,
        label: sanitizeLiveText(primaryMember.name) || primaryMember.memberId,
      }
    : null;
  let extraOwners: EcoOwnerNode[] = topology.members.slice(1).map((m, idx) => ({
    member: m,
    cx: orbitCenterX - 68 - idx * 52,
    cy: orbitCenterY + 132,
    r: 22,
    label: sanitizeLiveText(m.name) || m.memberId,
  }));

  let botNodes: EcoBotNode[] = activeBotList.map((bot, idx, arr) => {
    const total = Math.max(1, arr.length);
    // With 4 bots, diagonal placement (-45/+45/+135/+225°) eliminates vertical CTO/OPS caption collisions.
    const startAngle = total === 4 ? -Math.PI / 4 : -Math.PI / 2;
    const angle = startAngle + (idx / total) * Math.PI * 2;
    return {
      bot,
      cx: Math.round(orbitCenterX + Math.cos(angle) * orbitRadius),
      cy: Math.round(orbitCenterY + Math.sin(angle) * orbitRadius),
      r: 26,
      bucket: classifyBotStatusBucket(bot),
      shortLabel: getBotDisplayShortLabel(bot),
    };
  });

  const clusters: EcoClusterCircle[] = [];
  const workspaceNodes: EcoWorkspaceNode[] = [];

  const placeSubRowWorkspaces = (
    sub: CommandCenterProjectSubgroup,
    scx: number,
    scy: number,
    srx: number,
    sry: number,
    groupKey: string,
    subClusters: EcoSubClusterCircle[],
  ) => {
    subClusters.push({
      subKey: `${groupKey}:${sub.projectKey}`,
      label: sub.projectLabel,
      cx: Math.round(scx),
      cy: Math.round(scy),
      rx: Math.round(srx),
      ry: Math.round(sry),
      bucket: sub.dominantBucket,
    });
    const n = sub.workspaces.length;
    const orbR = 26;
    const orbCenterY = Math.round(scy - 6);
    if (n === 1) {
      workspaceNodes.push(
        createEcoWorkspaceNode(sub.workspaces[0]!, Math.round(scx), orbCenterY, orbR, palette),
      );
      return;
    }
    const cols = Math.min(3, n);
    const rows = Math.ceil(n / cols);
    const pairGap =
      cols === 2 ? Math.min(168, Math.max(150, srx * 0.92)) : Math.min(144, (srx * 1.6) / cols);
    sub.workspaces.forEach((entry, wIdx) => {
      const col = wIdx % cols;
      const row = Math.floor(wIdx / cols);
      const rowItems = row === rows - 1 ? n - row * cols : cols;
      const wx = Math.round(scx + (col - (rowItems - 1) / 2) * pairGap);
      const wy = Math.round(orbCenterY + (rows > 1 ? (row - (rows - 1) / 2) * 90 : 0));
      workspaceNodes.push(createEcoWorkspaceNode(entry, wx, wy, orbR, palette));
    });
  };

  const packStatusSubRows = (subs: readonly CommandCenterProjectSubgroup[]) => {
    const sortedSubs = [...subs].sort((a, b) => b.workspaces.length - a.workspaces.length);
    const rowBuckets: CommandCenterProjectSubgroup[][] = [];
    let currentRow: CommandCenterProjectSubgroup[] = [];
    let currentWeight = 0;
    const maxRowWeight = 4;

    sortedSubs.forEach((sub) => {
      const weight = sub.workspaces.length >= 2 ? 2 : 1;
      if (currentRow.length > 0 && currentWeight + weight > maxRowWeight) {
        rowBuckets.push(currentRow);
        currentRow = [sub];
        currentWeight = weight;
      } else {
        currentRow.push(sub);
        currentWeight += weight;
      }
    });
    if (currentRow.length > 0) {
      rowBuckets.push(currentRow);
    }
    return rowBuckets;
  };

  const placeStatusCluster = (
    group: CommandCenterGroupEntry,
    cx: number,
    cy: number,
    rx: number,
    ry: number,
  ) => {
    const subClusters: EcoSubClusterCircle[] = [];
    const subs = group.projectSubgroups;

    if (subs.length <= 1) {
      const wsCount = group.workspaces.length;
      const orbR = 26;
      const pairGap = Math.max(162, Math.min(198, (rx * 1.48) / Math.max(1, wsCount)));
      const rowCount = Math.ceil(wsCount / 3);
      group.workspaces.forEach((entry, wIdx) => {
        const cols = Math.min(3, wsCount);
        const col = wIdx % cols;
        const row = Math.floor(wIdx / cols);
        const rowItems = row === rowCount - 1 ? wsCount - row * cols : cols;
        const wx = Math.round(cx + (col - (rowItems - 1) / 2) * pairGap);
        const wy = Math.round(cy - 6 + (rowCount > 1 ? (row - (rowCount - 1) / 2) * 90 : 0));
        workspaceNodes.push(createEcoWorkspaceNode(entry, wx, wy, orbR, palette));
      });
    } else {
      const rowBuckets = packStatusSubRows(subs);
      const numRows = rowBuckets.length;
      const subRowGap = numRows > 1 ? 26 : 0;
      const innerTop = cy - ry + 32;
      const innerBottom = cy + ry - 12;
      const innerH = Math.max(120, innerBottom - innerTop - subRowGap * Math.max(0, numRows - 1));
      const rowH = innerH / numRows;
      const innerLeft = cx - rx + 18;
      const innerW = Math.max(240, (rx - 18) * 2);

      rowBuckets.forEach((rowItems, rIdx) => {
        const totalWeight = rowItems.reduce(
          (sum, s) => sum + (s.workspaces.length >= 2 ? 2 : 1),
          0,
        );
        const scy = innerTop + rIdx * (rowH + subRowGap) + rowH * 0.5;
        const sry = Math.min(62, Math.max(50, rowH * 0.45));
        let cursorX = innerLeft;
        rowItems.forEach((sub) => {
          const w = sub.workspaces.length >= 2 ? 2 : 1;
          const cellW = (w / totalWeight) * innerW;
          const scx = cursorX + cellW / 2;
          const srx = Math.max(92, cellW * 0.465);
          placeSubRowWorkspaces(sub, scx, scy, srx, sry, group.groupKey, subClusters);
          cursorX += cellW;
        });
      });
    }

    clusters.push({
      clusterKey: group.groupKey,
      label: group.label,
      groupKind: group.groupKind,
      bucket: group.dominantBucket,
      cx: Math.round(cx),
      cy: Math.round(cy),
      rx: Math.round(rx),
      ry: Math.round(ry),
      counts: group.counts,
      workspaceCount: group.workspaceCount,
      subClusters,
    });
  };

  if (isProjectMode) {
    // Wide perimeter ellipse surrounding the centered command orbit.
    // Ring radii dynamically scale from orbitRadius + bot label half-width + cluster rx
    // and follow up with deterministic cluster-vs-bot repulsion so 4/5/6-bot layouts keep >= 14px clearance.
    const count = Math.max(1, groups.length);
    let ringRx = Math.max(460, Math.round(width / 2 - maxProjectClusterRx - 34));
    let ringRy = Math.max(264, Math.round(height / 2 - maxProjectClusterRy - 42));
    let startAngle = -Math.PI * 0.82;
    if (count === 1) {
      ringRx = Math.max(356, orbitRadius + 82 + maxProjectClusterRx + 24);
      ringRy = 0;
      startAngle = 0;
    } else if (count === 2) {
      ringRx = Math.max(368, orbitRadius + 82 + maxProjectClusterRx + 24);
      ringRy = 0;
      startAngle = 0;
    } else if (totalBots >= 5 && count === 6) {
      // Shift 6 clusters off the vertical ±90° poles to keep top/bottom center bots wide open.
      startAngle = -Math.PI * (2 / 3);
    }

    const botBoxes: ExclusionBox[] = botNodes.map((bn) => {
      const isUpper = bn.cy < orbitCenterY - 12;
      const hasSched = (bn.bot.upcomingSchedules?.length ?? 0) > 0;
      let topPad = 12;
      if (isUpper) {
        topPad = hasSched ? 56 : 32;
      } else if (hasSched) {
        topPad = 32;
      }
      if (isUpper && show30dOverlay) {
        topPad += 24;
      }
      let bottomPad = isUpper ? 40 : 66;
      if (!isUpper && show30dOverlay) {
        bottomPad += 24;
      }
      return {
        minX: bn.cx - 82,
        maxX: bn.cx + 82,
        minY: bn.cy - bn.r - topPad,
        maxY: bn.cy + bn.r + bottomPad,
      };
    });

    interface MutableProjectCluster {
      group: CommandCenterGroupEntry;
      cx: number;
      cy: number;
      rx: number;
      ry: number;
    }
    const placed: MutableProjectCluster[] = groups.map((group, idx) => {
      const dims = projectClusterRadii[idx]!;
      const angle = startAngle + (idx / count) * Math.PI * 2;
      const rawCx = orbitCenterX + Math.cos(angle) * ringRx;
      let rawCy = orbitCenterY + Math.sin(angle) * ringRy;
      const cx = Math.max(dims.rx + 20, Math.min(width - dims.rx - 20, rawCx));
      if (count >= 3 && Math.abs(cx - orbitCenterX) < 160 && rawCy > orbitCenterY) {
        rawCy += 46;
      }
      const cy = Math.max(dims.ry + 32, Math.min(height - dims.ry - 26, rawCy));
      return { group, cx, cy, rx: dims.rx, ry: dims.ry };
    });

    const clusterOuterBox = (pc: MutableProjectCluster): ExclusionBox => ({
      minX: Math.min(pc.cx - pc.rx, pc.cx - 128),
      maxX: Math.max(pc.cx + pc.rx, pc.cx + 128),
      minY: pc.cy - pc.ry - 16,
      maxY: pc.cy + pc.ry + 6,
    });

    const minClearance = 16;
    // Resolve any residual bot-vs-cluster or cluster-vs-cluster overlap deterministically.
    for (let iter = 0; iter < 10; iter += 1) {
      let moved = false;
      for (const pc of placed) {
        for (const bb of botBoxes) {
          const cb = clusterOuterBox(pc);
          const overlapX = Math.min(cb.maxX, bb.maxX) - Math.max(cb.minX, bb.minX) + minClearance;
          const overlapY = Math.min(cb.maxY, bb.maxY) - Math.max(cb.minY, bb.minY) + minClearance;
          if (overlapX > 0 && overlapY > 0) {
            const dxSign = pc.cx >= (bb.minX + bb.maxX) / 2 ? 1 : -1;
            const dySign = pc.cy >= (bb.minY + bb.maxY) / 2 ? 1 : -1;
            if (overlapX <= overlapY) {
              pc.cx += dxSign * overlapX;
            } else {
              pc.cy += dySign * overlapY;
            }
            moved = true;
          }
        }
      }
      for (let i = 0; i < placed.length; i += 1) {
        for (let j = i + 1; j < placed.length; j += 1) {
          const a = placed[i]!;
          const b = placed[j]!;
          const ca = clusterOuterBox(a);
          const cb = clusterOuterBox(b);
          const overlapX = Math.min(ca.maxX, cb.maxX) - Math.max(ca.minX, cb.minX) + 14;
          const overlapY = Math.min(ca.maxY, cb.maxY) - Math.max(ca.minY, cb.minY) + 14;
          if (overlapX > 0 && overlapY > 0) {
            if (overlapX <= overlapY) {
              const shift = Math.ceil(overlapX / 2);
              if (a.cx <= b.cx) {
                a.cx -= shift;
                b.cx += shift;
              } else {
                a.cx += shift;
                b.cx -= shift;
              }
            } else {
              const shift = Math.ceil(overlapY / 2);
              if (a.cy <= b.cy) {
                a.cy -= shift;
                b.cy += shift;
              } else {
                a.cy += shift;
                b.cy -= shift;
              }
            }
            moved = true;
          }
        }
      }
      if (!moved) break;
    }

    // Shift everything inward if repulsion pushed any cluster past logical canvas origin,
    // and expand width/height so nothing clips.
    let shiftX = 0;
    let shiftY = 0;
    for (const pc of placed) {
      const cb = clusterOuterBox(pc);
      if (cb.minX < 18) shiftX = Math.max(shiftX, 18 - cb.minX);
      if (cb.minY < 18) shiftY = Math.max(shiftY, 18 - cb.minY);
    }
    if (shiftX > 0 || shiftY > 0) {
      for (const pc of placed) {
        pc.cx += shiftX;
        pc.cy += shiftY;
      }
      orbitCenterX += shiftX;
      orbitCenterY += shiftY;
      if (ownerNode) {
        ownerNode = { ...ownerNode, cx: ownerNode.cx + shiftX, cy: ownerNode.cy + shiftY };
      }
      extraOwners = extraOwners.map((eo) => ({ ...eo, cx: eo.cx + shiftX, cy: eo.cy + shiftY }));
      botNodes = botNodes.map((bn) => ({ ...bn, cx: bn.cx + shiftX, cy: bn.cy + shiftY }));
    }
    for (const pc of placed) {
      const cb = clusterOuterBox(pc);
      if (cb.maxX + 18 > width) width = Math.ceil(cb.maxX + 18);
      if (cb.maxY + 18 > height) height = Math.ceil(cb.maxY + 18);
    }

    placed.forEach(({ group, cx, cy, rx, ry }) => {
      const wsCount = group.workspaces.length;
      const orbR = 26;
      const cols = wsCount <= 1 ? 1 : 2;
      const rows = Math.ceil(wsCount / cols);
      const spacingX = cols > 1 ? 152 : 0;
      const spacingY = rows > 1 ? 82 : 0;

      group.workspaces.forEach((entry, wIdx) => {
        const wc = wIdx % cols;
        const wr = Math.floor(wIdx / cols);
        const rowItems = wr === rows - 1 ? wsCount - wr * cols : cols;
        const wx = Math.round(cx + (rowItems > 1 ? (wc - (rowItems - 1) / 2) * spacingX : 0));
        const wy = Math.round(cy + 4 + (rows > 1 ? (wr - (rows - 1) / 2) * spacingY : 0));
        workspaceNodes.push(createEcoWorkspaceNode(entry, wx, wy, orbR, palette));
      });

      clusters.push({
        clusterKey: group.groupKey,
        label: group.label,
        groupKind: group.groupKind,
        bucket: group.dominantBucket,
        cx: Math.round(cx),
        cy: Math.round(cy),
        rx: Math.round(rx),
        ry: Math.round(ry),
        counts: group.counts,
        workspaceCount: group.workspaceCount,
        subClusters: [],
      });
    });
  } else {
    // ALL status clusters live strictly inside the right hemisphere clear of the command orbit.
    // Size each cluster's horizontal radius (`rx`) from its actual workspace/sub-cluster count
    // so sparse 1-workspace groups render as compact balanced bubbles rather than giant ellipses.
    const rightLeft = totalBots <= 4 ? 454 : 472;
    const rightRight = width - 22;
    const rightCenterX = Math.round((rightLeft + rightRight) / 2);
    const maxRightRx = Math.round((rightRight - rightLeft) / 2);

    const resolveStatusClusterRx = (g: CommandCenterGroupEntry): number => {
      if (g.projectSubgroups.length <= 1) {
        const wsCount = g.workspaces.length;
        if (wsCount <= 1) return Math.min(maxRightRx, 134);
        if (wsCount === 2) return Math.min(maxRightRx, 212);
        if (wsCount === 3) return Math.min(maxRightRx, 294);
        return maxRightRx;
      }
      const rowBuckets = packStatusSubRows(g.projectSubgroups);
      const maxRowWeightUsed = Math.max(
        1,
        ...rowBuckets.map((row) =>
          row.reduce((sum, sub) => sum + (sub.workspaces.length >= 2 ? 2 : 1), 0),
        ),
      );
      if (maxRowWeightUsed <= 1) return Math.min(maxRightRx, 152);
      if (maxRowWeightUsed === 2) return Math.min(maxRightRx, 248);
      if (maxRowWeightUsed === 3) return Math.min(maxRightRx, 324);
      return maxRightRx;
    };

    const desiredRx = groups.map(resolveStatusClusterRx);
    const desiredRy = groups.map((g) => {
      if (g.projectSubgroups.length <= 1) {
        const rowCount = Math.ceil(Math.max(1, g.workspaces.length) / 3);
        if (rowCount >= 2) return 104;
        return g.workspaces.length <= 1 ? 82 : 66;
      }
      const numRows = packStatusSubRows(g.projectSubgroups).length;
      if (numRows >= 3) return 196;
      if (numRows === 2) return 162;
      return 84;
    });

    const topMargin = 20;
    const bottomMargin = 22;
    const gapCount = Math.max(0, groups.length - 1);
    const idealGap = 32;
    const minGap = 24;
    const rawTotalH = desiredRy.reduce((sum, r) => sum + r * 2, 0);
    const maxUsableH = Math.max(360, height - topMargin - bottomMargin);
    let gap = idealGap;
    let scale = 1;
    if (rawTotalH + gapCount * idealGap > maxUsableH) {
      gap = Math.max(minGap, Math.floor((maxUsableH - rawTotalH) / Math.max(1, gapCount)));
      const targetClustersH = Math.max(240, maxUsableH - gapCount * gap);
      scale = Math.min(1, targetClustersH / Math.max(1, rawTotalH));
    }

    const scaledRys = desiredRy.map((r) => Math.max(54, Math.floor(r * scale)));
    const totalClustersSpan = scaledRys.reduce((sum, r) => sum + r * 2, 0) + gapCount * gap;
    let cursorY =
      groups.length <= 2 && totalClustersSpan < maxUsableH * 0.85
        ? Math.round(topMargin + (maxUsableH - totalClustersSpan) / 2)
        : topMargin;

    groups.forEach((group, idx) => {
      const ry = scaledRys[idx]!;
      const clusterRx = desiredRx[idx]!;
      const cy =
        groups.length === 1
          ? Math.round(Math.max(topMargin + ry, Math.min(height - bottomMargin - ry, orbitCenterY)))
          : Math.round(cursorY + ry);
      const cx =
        groups.length === 1 && clusterRx < maxRightRx * 0.7
          ? Math.round(rightLeft + Math.max(clusterRx + 28, (rightRight - rightLeft) * 0.42))
          : rightCenterX;
      placeStatusCluster(group, cx, cy, clusterRx, ry);
      cursorY += ry * 2 + gap;
    });
  }

  // Build curved Bezier edges (Owner -> Bots, Bot -> Bot collab, Bot -> Workspace)
  const botCoordByKey = new Map<string, EcoBotNode>();
  botNodes.forEach((bn) => botCoordByKey.set(bn.bot.nodeKey, bn));
  const wsCoordByKey = new Map<string, EcoWorkspaceNode>();
  workspaceNodes.forEach((wn) => wsCoordByKey.set(wn.entry.workspace.nodeKey, wn));

  const resolveNodeToBotKey = buildTopologyNodeToBotResolver(topology);
  const combinedEdges = extraEdges ? [...topology.edges, ...extraEdges] : topology.edges;
  const edgeSpecs: EcoEdgeSpec[] = [];
  const seenEdgeKeys = new Set<string>();

  if (ownerNode) {
    botNodes.forEach((bn) => {
      const curve = buildQuadraticCurve(ownerNode.cx, ownerNode.cy, bn.cx, bn.cy, 0.06, 0.5);
      const isBlocked = bn.bucket === "bad";
      edgeSpecs.push({
        edgeKey: `owner:${ownerNode.member.memberId}->${bn.bot.botId}`,
        fromNodeKey: ownerNode.member.nodeKey,
        toNodeKey: bn.bot.nodeKey,
        d: curve.d,
        midX: curve.midX,
        midY: curve.midY,
        bucket: bn.bucket,
        isHistory: false,
        isBlocked,
        count: 1,
        sourceEdges: [],
        animated: bn.bucket === "run" || bn.bucket === "warn" || bn.bucket === "bad",
        pulseDurationSec: bn.bucket === "bad" ? 1.8 : 2.8,
      });
    });
  }

  const bucketedEdges = new Map<
    string,
    {
      fromKey: string;
      toKey: string;
      isHistory: boolean;
      isBlocked: boolean;
      sourceEdges: BotGraphTopologyEdge[];
    }
  >();

  combinedEdges.forEach((edge) => {
    if (seenEdgeKeys.has(edge.edgeKey)) return;
    seenEdgeKeys.add(edge.edgeKey);
    if (
      edge.kind === "trigger_bot" ||
      edge.kind === "trigger_thread" ||
      edge.fromNodeKey.startsWith("trig:")
    ) {
      return;
    }
    const isHistory = edge.layer === "history_30d" || edge.kind === "bot_bot_history_30d";
    if (isHistory && !show30dOverlay) return;

    const rawFrom = edge.fromNodeKey.trim();
    const rawTo = edge.toNodeKey.trim();
    const fromKey = botCoordByKey.has(rawFrom)
      ? rawFrom
      : (resolveNodeToBotKey(rawFrom) ?? rawFrom);
    let toKey = resolveNodeToBotKey(rawTo) ?? rawTo;
    if (wsCoordByKey.has(rawTo) || botCoordByKey.has(rawTo)) {
      toKey = rawTo;
    }

    if (!fromKey || !toKey || fromKey === toKey) return;
    const fromValid = botCoordByKey.has(fromKey);
    const toValid = botCoordByKey.has(toKey) || wsCoordByKey.has(toKey);
    if (!fromValid || !toValid) return;

    const pairKey = `${fromKey}->${toKey}:${isHistory ? "h" : "a"}`;
    const blocked =
      !isHistory &&
      (edge.items.some((item) => item.status.trim().toLowerCase() === "blocked") ||
        (edge.severity === "danger" && edge.items.length === 0));
    const prev = bucketedEdges.get(pairKey);
    if (prev) {
      prev.isBlocked = prev.isBlocked || blocked;
      prev.sourceEdges.push(edge);
    } else {
      bucketedEdges.set(pairKey, {
        fromKey,
        toKey,
        isHistory,
        isBlocked: blocked,
        sourceEdges: [edge],
      });
    }
  });

  workspaceNodes.forEach((wn) => {
    const ownerBotId = wn.entry.ownerBotId;
    if (!ownerBotId) return;
    const fromKey = `bot:${ownerBotId}`;
    const toKey = wn.entry.workspace.nodeKey;
    const pairKey = `${fromKey}->${toKey}:a`;
    if (botCoordByKey.has(fromKey) && !bucketedEdges.has(pairKey)) {
      bucketedEdges.set(pairKey, {
        fromKey,
        toKey,
        isHistory: false,
        isBlocked: wn.entry.dominantBucket === "bad",
        sourceEdges: [],
      });
    }
  });

  // Build no-fly exclusion boxes covering every Owner, Bot (+ bottom status capsule), and Workspace node
  // so edge count capsules never overlap Bot labels, OPS "阻塞 1", or workspace captions.
  const exclusionBoxes: ExclusionBox[] = [];
  if (ownerNode) {
    exclusionBoxes.push({
      minX: ownerNode.cx - ownerNode.r - 12,
      maxX: ownerNode.cx + ownerNode.r + 12,
      minY: ownerNode.cy - ownerNode.r - 12,
      maxY: ownerNode.cy + ownerNode.r + 14,
    });
  }
  botNodes.forEach((bn) => {
    const isUpper = bn.cy < orbitCenterY - 12;
    const hasSched = (bn.bot.upcomingSchedules?.length ?? 0) > 0;
    let topPad = 12;
    if (isUpper) {
      topPad = hasSched ? 58 : 34;
    } else if (hasSched) {
      topPad = 34;
    }
    if (isUpper && show30dOverlay) {
      topPad += 24;
    }
    let bottomPad = isUpper ? 42 : 68;
    if (!isUpper && show30dOverlay) {
      bottomPad += 24;
    }
    // Full bot box covering orb + upper/lower pills (schedule, outLabel, caption, 30d) + clearance
    exclusionBoxes.push({
      minX: bn.cx - 82,
      maxX: bn.cx + 82,
      minY: bn.cy - bn.r - topPad,
      maxY: bn.cy + bn.r + bottomPad,
    });
  });
  workspaceNodes.forEach((wn) => {
    exclusionBoxes.push({
      minX: wn.cx - 60,
      maxX: wn.cx + 60,
      minY: wn.cy - wn.r - 10,
      maxY: wn.cy + wn.r + 42,
    });
  });
  // Protect every cluster and sub-cluster header pill from edge count capsule overlap
  clusters.forEach((c) => {
    const headerY = Math.max(8, c.cy - c.ry - 11);
    exclusionBoxes.push({
      minX: c.cx - 128,
      maxX: c.cx + 128,
      minY: headerY - 4,
      maxY: headerY + 26,
    });
    c.subClusters.forEach((sc) => {
      const subY = Math.max(20, sc.cy - sc.ry - 8);
      exclusionBoxes.push({
        minX: sc.cx - 74,
        maxX: sc.cx + 74,
        minY: subY - 4,
        maxY: subY + 20,
      });
    });
  });

  const placedCapsules: Array<{ x: number; y: number }> = [];
  let idx = 0;
  bucketedEdges.forEach((be, pairKey) => {
    const fromBot = botCoordByKey.get(be.fromKey)!;
    const toBot = botCoordByKey.get(be.toKey);
    const toWs = wsCoordByKey.get(be.toKey);
    const rawTx = toBot ? toBot.cx : toWs!.cx;
    const rawTy = toBot ? toBot.cy : toWs!.cy;

    // Anchor line endpoints cleanly on node outer rims (never intersecting avatars/text inside circles).
    // For downward left-side links (e.g. Curator -> docs-portal), start from the outer-left rim and
    // sweep left around Curator's bottom "空闲待命" pill and CMO.
    const isLeftDownwardSweep =
      isProjectMode && !toBot && fromBot.cx < orbitCenterX - 20 && rawTy > fromBot.cy + 120;
    const baseTrimmed = trimLineToNodePerimeter(
      fromBot.cx,
      fromBot.cy,
      rawTx,
      rawTy,
      fromBot.r + 4,
      (toBot ? toBot.r : toWs!.r) + (toBot ? 4 : 8),
    );
    const trimmed = isLeftDownwardSweep
      ? {
          sx: fromBot.cx - fromBot.r - 4,
          sy: fromBot.cy + 4,
          ex: rawTx - toWs!.r - 8,
          ey: rawTy - 6,
        }
      : baseTrimmed;

    // Curve left-side Bot edges gracefully around the command orbit so lines stay off Curator/CMO/OPS text.
    // Blocked links in project mode (e.g. OPS -> feat/blueprint-sync) bend wider to clear the Owner / COO gap.
    let bend = idx % 2 === 0 ? 0.14 : -0.14;
    if (toBot) {
      bend = idx % 2 === 0 ? 0.42 : -0.42;
    } else if (isLeftDownwardSweep) {
      bend = 0.46;
    } else if (isProjectMode && be.isBlocked && toWs) {
      bend = rawTy >= fromBot.cy ? -0.44 : 0.44;
    } else if (fromBot.cx < orbitCenterX - 30 && rawTx > orbitCenterX + 120) {
      bend = rawTy >= orbitCenterY ? -0.3 : 0.3;
    }
    idx += 1;

    let curve = buildQuadraticCurve(trimmed.sx, trimmed.sy, trimmed.ex, trimmed.ey, bend, 0.45);
    const hasCapsule = be.sourceEdges.length > 0;
    let midX = curve.midX;
    let midY = curve.midY;
    if (hasCapsule) {
      const preferredTs = [0.5, 0.38, 0.62, 0.28, 0.72, 0.2, 0.8, 0.14, 0.86];
      const hasOnCurveClearPoint = (cand: { cx: number; cy: number }) =>
        preferredTs.some((t) => {
          const pt = evalQuadraticBezier(
            trimmed.sx,
            trimmed.sy,
            cand.cx,
            cand.cy,
            trimmed.ex,
            trimmed.ey,
            t,
          );
          return (
            !isInsideAnyBox(pt.x, pt.y, exclusionBoxes, 15) &&
            placedCapsules.every((p) => Math.hypot(pt.x - p.x, pt.y - p.y) >= 22)
          );
        });
      // Try opposite/wider curve bends when no on-curve point clears both exclusion boxes and
      // previously placed capsules (keeps badges tightly on-curve without detaching or colliding).
      if (!hasOnCurveClearPoint(curve)) {
        const altBends = [-bend, bend * 1.45, -bend * 1.45, 0.72, -0.72];
        for (const altBend of altBends) {
          const altCurve = buildQuadraticCurve(
            trimmed.sx,
            trimmed.sy,
            trimmed.ex,
            trimmed.ey,
            altBend,
            0.45,
          );
          if (hasOnCurveClearPoint(altCurve)) {
            curve = altCurve;
            break;
          }
        }
      }
      const safePt = pickSafeEdgeCapsulePoint({
        sx: trimmed.sx,
        sy: trimmed.sy,
        cx: curve.cx,
        cy: curve.cy,
        ex: trimmed.ex,
        ey: trimmed.ey,
        exclusionBoxes,
        placedCapsules,
        preferredTs,
      });
      midX = safePt.x;
      midY = safePt.y;
      placedCapsules.push(safePt);
    }

    let targetBucket: CommandCenterStatusBucket = toBot ? toBot.bucket : "ok";
    if (be.isBlocked) {
      targetBucket = "bad";
    } else if (toWs) {
      targetBucket = toWs.entry.dominantBucket;
    }

    let edgeCount = 0;
    if (be.sourceEdges.length > 0) {
      const deduped = dedupeCrossKindEdgeItems(be.sourceEdges);
      edgeCount = computeMergedEdgeCount(be.sourceEdges, deduped.dedupedCount);
    } else if (toWs) {
      edgeCount = Math.max(1, toWs.entry.workspace.activeAgents.length);
    }

    edgeSpecs.push({
      edgeKey: pairKey,
      fromNodeKey: be.fromKey,
      toNodeKey: be.toKey,
      d: curve.d,
      midX,
      midY,
      bucket: be.isHistory ? "ok" : targetBucket,
      isHistory: be.isHistory,
      isBlocked: be.isBlocked,
      count: edgeCount,
      sourceEdges: be.sourceEdges,
      animated:
        !be.isHistory &&
        (targetBucket === "run" || targetBucket === "bad" || targetBucket === "warn"),
      pulseDurationSec: be.isBlocked ? 2.1 : 3.2,
    });
  });

  // Compute tight content bounding box (including labels, pills, cluster headers, and edge capsules)
  // so sparse views can center and modestly scale up while dense views remain fully contained.
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const expandBounds = (x0: number, y0: number, x1: number, y1: number) => {
    if (x0 < minX) minX = x0;
    if (y0 < minY) minY = y0;
    if (x1 > maxX) maxX = x1;
    if (y1 > maxY) maxY = y1;
  };
  if (ownerNode) {
    expandBounds(
      ownerNode.cx - ownerNode.r - 12,
      ownerNode.cy - ownerNode.r - 12,
      ownerNode.cx + ownerNode.r + 12,
      ownerNode.cy + ownerNode.r + 12,
    );
  }
  extraOwners.forEach((eo) => {
    expandBounds(eo.cx - eo.r - 8, eo.cy - eo.r - 8, eo.cx + eo.r + 8, eo.cy + eo.r + 8);
  });
  botNodes.forEach((bn) => {
    const isUpper = bn.cy < orbitCenterY - 12;
    const hasSched = (bn.bot.upcomingSchedules?.length ?? 0) > 0;
    let topPad = 16;
    if (isUpper) {
      topPad = hasSched ? 62 : 44;
    } else if (hasSched) {
      topPad = 36;
    }
    if (isUpper && show30dOverlay) {
      topPad += 24;
    }
    let bottomPad = isUpper ? 42 : 66;
    if (!isUpper && show30dOverlay) {
      bottomPad += 24;
    }
    expandBounds(bn.cx - 82, bn.cy - bn.r - topPad, bn.cx + 82, bn.cy + bn.r + bottomPad);
  });
  clusters.forEach((c) => {
    expandBounds(
      Math.min(c.cx - c.rx, c.cx - 128),
      Math.max(0, c.cy - c.ry - 20),
      Math.max(c.cx + c.rx, c.cx + 128),
      c.cy + c.ry + 12,
    );
  });
  workspaceNodes.forEach((wn) => {
    expandBounds(wn.cx - 104, wn.cy - wn.r - 20, wn.cx + 104, wn.cy + wn.r + 48);
  });
  edgeSpecs.forEach((ep) => {
    if (ep.sourceEdges.length > 0 && ep.d.trim().length > 0) {
      expandBounds(ep.midX - 18, ep.midY - 16, ep.midX + 18, ep.midY + 16);
    }
  });
  const contentBounds: EcoContentBounds = Number.isFinite(minX)
    ? (() => {
        const pad = 20;
        const bx0 = Math.max(0, Math.min(width - 120, Math.floor(minX - pad)));
        const by0 = Math.max(0, Math.min(height - 120, Math.floor(minY - pad)));
        const bx1 = Math.min(width, Math.max(bx0 + 120, Math.ceil(maxX + pad)));
        const by1 = Math.min(height, Math.max(by0 + 120, Math.ceil(maxY + pad)));
        return {
          minX: bx0,
          minY: by0,
          maxX: bx1,
          maxY: by1,
          width: bx1 - bx0,
          height: by1 - by0,
        };
      })()
    : { minX: 0, minY: 0, maxX: width, maxY: height, width, height };

  return {
    width,
    height,
    contentBounds,
    owner: ownerNode,
    extraOwners,
    orbitCenterX,
    orbitCenterY: ownerNode ? ownerNode.cy : orbitCenterY,
    orbitRadius,
    bots: botNodes,
    clusters,
    workspaceNodes,
    edges: edgeSpecs,
  };
}

function createEcoWorkspaceNode(
  entry: CommandCenterWorkspaceEntry,
  cx: number,
  cy: number,
  r: number,
  palette: CommandCenterPalette,
): EcoWorkspaceNode {
  const arcs = buildSegmentedRingArcs(entry.counts, r + 4, palette);
  // Distribute satellite agents cleanly around 4 quadrants (top-right, bottom-right, bottom-left, top-left)
  const quadrantAngles: readonly number[] = [
    -Math.PI / 4,
    Math.PI / 4,
    (3 * Math.PI) / 4,
    (-3 * Math.PI) / 4,
  ];
  const satRadius = r + 13;
  const satellites: EcoSatelliteDot[] = entry.agents.map((agEntry, idx) => {
    const q = (idx % 4) as 0 | 1 | 2 | 3;
    const rankInQuad = Math.floor(idx / 4);
    const angle = quadrantAngles[q]! + rankInQuad * 0.34;
    return {
      nodeKey: agEntry.agent.nodeKey,
      agent: agEntry.agent,
      bucket: agEntry.bucket,
      x: Math.round(cx + Math.cos(angle) * satRadius),
      y: Math.round(cy + Math.sin(angle) * satRadius),
      r: agEntry.bucket === "bad" || agEntry.bucket === "warn" ? 4.2 : 3.4,
      quadrant: q,
      title: agEntry.title,
    };
  });

  return {
    entry,
    cx,
    cy,
    r,
    label: formatGenerousWorkspaceLabel(entry.workspaceLabel, 34),
    satellites,
    arcs,
  };
}

/**
 * Compute crisp orthogonal right-angle elbow SVG paths between the left Command Ledger bots
 * and the right-hand grouped matrix bands (zero diagonal crossings).
 */
export function computeFlowOrthogonalEdges(params: {
  botRowCentersY: readonly { nodeKey: string; y: number; bucket: CommandCenterStatusBucket }[];
  groupRowCentersY: readonly { groupKey: string; y: number; bucket: CommandCenterStatusBucket }[];
  botToGroupLinks: readonly {
    fromBotNodeKey: string;
    toGroupKey: string;
    isBlocked: boolean;
    count: number;
  }[];
  width: number;
}): FlowOrthogonalEdge[] {
  const botMap = new Map(params.botRowCentersY.map((b) => [b.nodeKey, b]));
  const groupMap = new Map(params.groupRowCentersY.map((g) => [g.groupKey, g]));
  const count = Math.max(1, params.botToGroupLinks.length);
  const w = Math.max(24, params.width);

  const out: FlowOrthogonalEdge[] = [];
  params.botToGroupLinks.forEach((link, idx) => {
    const b = botMap.get(link.fromBotNodeKey);
    const g = groupMap.get(link.toGroupKey);
    if (!b || !g) return;
    const laneOffset = ((idx + 1) / (count + 1)) * (w - 8) + 4;
    const trunkX = Math.round(laneOffset);
    const d = `M 0 ${b.y.toFixed(1)} H ${trunkX} V ${g.y.toFixed(1)} H ${w}`;
    out.push({
      edgeKey: `ortho:${link.fromBotNodeKey}->${link.toGroupKey}`,
      fromBotNodeKey: link.fromBotNodeKey,
      toGroupKey: link.toGroupKey,
      d,
      bucket: link.isBlocked ? "bad" : g.bucket,
      isBlocked: link.isBlocked,
      count: link.count,
    });
  });
  return out;
}
