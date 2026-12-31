import type {
  BotGraphTopologyAgentSummary,
  BotGraphTopologyBotNode,
  BotGraphTopologyEdge,
  BotGraphTopologyMemberNode,
  BotGraphTopologyPayload,
  BotGraphTopologyWorkspaceGroup,
} from "../shared/contracts.js";
import type { CommandCenterPalette } from "./bot-command-center-theme.js";
import {
  buildTopologyNodeToBotResolver,
  computeLiveWorkspaceStatus,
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

export interface EcoGalaxyLayout {
  readonly width: number;
  readonly height: number;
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
  if (agent.runtimeStatus === "failed") {
    return "bad";
  }
  if (agent.pendingPermissions.length > 0 || agent.runtimeStatus === "waiting_permission") {
    return "warn";
  }
  if (agent.runtimeStatus === "running" || agent.runtimeStatus === "initializing") {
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
  botStatusBucketById: ReadonlyMap<string, CommandCenterStatusBucket>,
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
  const wsStatus = computeLiveWorkspaceStatus(wg);
  const ownerBotBucket = ownerBotIdRaw ? botStatusBucketById.get(ownerBotIdRaw) : undefined;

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
    // Align workspace agent coloring with known blocked/waiting signals when agents themselves report idle
    if (bucket === "ok" && idx === 0 && blockedHint > 0) {
      bucket = "bad";
    } else if (
      bucket === "ok" &&
      idx === 0 &&
      blockedHint === 0 &&
      wsStatus.state === "idle" &&
      ownerBotBucket === "warn"
    ) {
      bucket = "warn";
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
    blockedCount: blockedHint + byBucket.bad.length,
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
  const botStatusBucketById = new Map<string, CommandCenterStatusBucket>();
  topology.bots.forEach((bot) => {
    ownerBotById.set(bot.botId, bot);
    botStatusBucketById.set(bot.botId, classifyBotStatusBucket(bot));
  });
  visibleBots.forEach((bot) => {
    ownerBotById.set(bot.botId, bot);
    botStatusBucketById.set(bot.botId, classifyBotStatusBucket(bot));
  });

  const allWorkspaces = visibleWorkspaces.map((wg) =>
    buildWorkspaceEntry(wg, ownerBotById, botStatusBucketById, fallbackWs),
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

function buildQuadraticCurve(
  sx: number,
  sy: number,
  ex: number,
  ey: number,
  bend = 0.14,
): { d: string; midX: number; midY: number } {
  const dx = ex - sx;
  const dy = ey - sy;
  const mx = (sx + ex) / 2;
  const my = (sy + ey) / 2;
  const nx = -dy * bend;
  const ny = dx * bend;
  const cx = mx + nx;
  const cy = my + ny;
  return {
    d: `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`,
    midX: 0.25 * sx + 0.5 * cx + 0.25 * ex,
    midY: 0.25 * sy + 0.5 * cy + 0.25 * ey,
  };
}

/**
 * Compute organic Galaxy / Ecosystem coordinates fitting Owner, all active Bots,
 * nebula cluster pods, circular workspace nodes with segmented progress arcs,
 * and 4-quadrant satellite agent dots inside a single responsive SVG viewBox.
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
  const width = Math.max(960, Math.round(params.width ?? 1080));
  const baseHeight = Math.max(600, Math.round(params.height ?? 650));

  const groupCount = Math.max(1, groups.length);
  let height = baseHeight;
  if (groupCount >= 6) {
    height = Math.max(baseHeight, 710);
  } else if (groupCount >= 4) {
    height = Math.max(baseHeight, 660);
  }

  const isProjectMode = groups[0]?.groupKind === "project";
  const orbitCenterX = isProjectMode ? Math.round(width * 0.48) : Math.round(width * 0.21);
  const orbitCenterY = isProjectMode ? Math.round(height * 0.5) : Math.round(height * 0.46);
  const orbitRadius = isProjectMode
    ? Math.min(118, Math.round(Math.min(width, height) * 0.175))
    : Math.min(126, Math.round(Math.min(width, height) * 0.2));

  const primaryMember = topology.members[0] ?? null;
  const ownerNode: EcoOwnerNode | null = primaryMember
    ? {
        member: primaryMember,
        cx: orbitCenterX,
        cy: orbitCenterY,
        r: 36,
        label: sanitizeLiveText(primaryMember.name) || primaryMember.memberId,
      }
    : null;
  const extraOwners: EcoOwnerNode[] = topology.members.slice(1).map((m, idx) => ({
    member: m,
    cx: orbitCenterX - 78 - idx * 54,
    cy: orbitCenterY + 124,
    r: 22,
    label: sanitizeLiveText(m.name) || m.memberId,
  }));

  const botNodes: EcoBotNode[] = visibleBots.map((bot, idx) => {
    const total = Math.max(1, visibleBots.length);
    const angle = -Math.PI / 2 + (idx / total) * Math.PI * 2;
    return {
      bot,
      cx: Math.round(orbitCenterX + Math.cos(angle) * orbitRadius),
      cy: Math.round(orbitCenterY + Math.sin(angle) * orbitRadius),
      r: 27,
      bucket: classifyBotStatusBucket(bot),
      shortLabel: getBotDisplayShortLabel(bot),
    };
  });

  const clusters: EcoClusterCircle[] = [];
  const workspaceNodes: EcoWorkspaceNode[] = [];

  const placeWorkspaceCluster = (
    group: CommandCenterGroupEntry,
    cx: number,
    cy: number,
    rx: number,
    ry: number,
  ) => {
    const subClusters: EcoSubClusterCircle[] = [];
    const wsCount = group.workspaces.length;
    let wsRadius = 30;
    if (wsCount >= 6) {
      wsRadius = 25;
    } else if (wsCount >= 4) {
      wsRadius = 27;
    }

    if (group.groupKind === "status" && group.projectSubgroups.length > 1) {
      const subCols = group.projectSubgroups.length <= 2 ? group.projectSubgroups.length : 2;
      const subRows = Math.ceil(group.projectSubgroups.length / subCols);
      const cellW = (rx * 1.62) / subCols;
      const cellH = (ry * 1.48) / subRows;

      group.projectSubgroups.forEach((sub, sIdx) => {
        const col = sIdx % subCols;
        const row = Math.floor(sIdx / subCols);
        const scx = cx - rx * 0.81 + cellW * (col + 0.5);
        const scy = cy - ry * 0.72 + cellH * (row + 0.5) + 12;
        const srx = Math.max(46, Math.round(cellW * 0.44));
        const sry = Math.max(44, Math.round(cellH * 0.42));
        subClusters.push({
          subKey: `${group.groupKey}:${sub.projectKey}`,
          label: sub.projectLabel,
          cx: Math.round(scx),
          cy: Math.round(scy),
          rx: srx,
          ry: sry,
          bucket: sub.dominantBucket,
        });

        const n = sub.workspaces.length;
        sub.workspaces.forEach((entry, wIdx) => {
          const cols = Math.min(2, n);
          const rows = Math.ceil(n / cols);
          const wc = wIdx % cols;
          const wr = Math.floor(wIdx / cols);
          const spacingX = cols > 1 ? Math.min(72, (srx * 1.55) / cols) : 0;
          const spacingY = rows > 1 ? Math.min(68, (sry * 1.38) / rows) : 0;
          const wx = Math.round(scx + (cols > 1 ? (wc - (cols - 1) / 2) * spacingX : 0));
          const wy = Math.round(scy + (rows > 1 ? (wr - (rows - 1) / 2) * spacingY : 4));
          const r = n >= 3 ? Math.max(22, wsRadius - 4) : Math.max(24, wsRadius - 2);
          workspaceNodes.push(createEcoWorkspaceNode(entry, wx, wy, r, palette));
        });
      });
    } else {
      let cols = 3;
      if (wsCount <= 1) {
        cols = 1;
      } else if (wsCount <= 4) {
        cols = 2;
      }
      const rows = Math.ceil(wsCount / cols);
      const spacingX = cols > 1 ? Math.min(104, (rx * 1.48) / Math.max(1, cols - 0.15)) : 0;
      const spacingY = rows > 1 ? Math.min(92, (ry * 1.32) / Math.max(1, rows - 0.1)) : 0;

      group.workspaces.forEach((entry, wIdx) => {
        const wc = wIdx % cols;
        const wr = Math.floor(wIdx / cols);
        const rowItemCount = wr === rows - 1 ? wsCount - wr * cols : cols;
        const offsetX = rowItemCount > 1 ? (wc - (rowItemCount - 1) / 2) * spacingX : 0;
        const offsetY = rows > 1 ? (wr - (rows - 1) / 2) * spacingY + 6 : 6;
        workspaceNodes.push(
          createEcoWorkspaceNode(
            entry,
            Math.round(cx + offsetX),
            Math.round(cy + offsetY),
            wsRadius,
            palette,
          ),
        );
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
    // Organic elliptical ring of project nebula pods surrounding the centered command orbit
    const ringRx = Math.round(width * 0.365);
    const ringRy = Math.round(height * 0.34);
    const total = Math.max(1, groups.length);
    groups.forEach((group, idx) => {
      const startAngle = -Math.PI * 0.72;
      const angle = startAngle + (idx / total) * Math.PI * 2;
      const cx = orbitCenterX + Math.cos(angle) * ringRx;
      const cy = orbitCenterY + Math.sin(angle) * ringRy;
      let rx = 92;
      let ry = 82;
      if (group.workspaceCount >= 3) {
        rx = 132;
        ry = 110;
      } else if (group.workspaceCount === 2) {
        rx = 116;
        ry = 96;
      }
      placeWorkspaceCluster(
        group,
        Math.max(rx + 18, Math.min(width - rx - 18, cx)),
        Math.max(ry + 28, Math.min(height - ry - 18, cy)),
        rx,
        ry,
      );
    });
  } else {
    // Status nebula pods: active/blocked on the right hemisphere, settled bottom-left
    const rightAreaX = Math.round(width * 0.66);
    const settledGroup = groups.find((g) => g.statusBucket === "ok");
    const activeGroups = groups.filter((g) => g.statusBucket !== "ok");

    if (settledGroup) {
      const scx = Math.round(width * 0.19);
      const scy = Math.round(height * 0.8);
      const srx = Math.min(182, Math.round(width * 0.165));
      const sry = Math.min(92, Math.round(height * 0.145));
      placeWorkspaceCluster(settledGroup, scx, scy, srx, sry);
    }

    const activeCount = Math.max(1, activeGroups.length);
    const bandTop = 58;
    const bandBottom = height - 42;
    const usableH = Math.max(240, bandBottom - bandTop);
    const slotH = usableH / activeCount;
    activeGroups.forEach((group, idx) => {
      const cy = Math.round(bandTop + slotH * (idx + 0.5));
      const rx = Math.min(288, Math.round(width * 0.275));
      const ry = Math.min(Math.round(slotH * 0.44), group.projectSubgroups.length > 2 ? 124 : 108);
      placeWorkspaceCluster(group, rightAreaX, cy, rx, Math.max(76, ry));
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

  // Structural spokes from Owner to every visible Bot
  if (ownerNode) {
    botNodes.forEach((bn) => {
      const curve = buildQuadraticCurve(ownerNode.cx, ownerNode.cy, bn.cx, bn.cy, 0.08);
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

  // Bot-to-bot collaboration edges & bot-to-workspace edges (zero triggers, zero empty workspaces)
  const bucketedEdges = new Map<
    string,
    {
      fromKey: string;
      toKey: string;
      count: number;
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
      prev.count += Math.max(1, edge.count);
      prev.isBlocked = prev.isBlocked || blocked;
      prev.sourceEdges.push(edge);
    } else {
      bucketedEdges.set(pairKey, {
        fromKey,
        toKey,
        count: Math.max(1, edge.count),
        isHistory,
        isBlocked: blocked,
        sourceEdges: [edge],
      });
    }
  });

  // Also ensure every workspace node has a gentle link from its owner bot if no direct edge existed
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
        count: Math.max(1, wn.entry.workspace.activeAgents.length),
        isHistory: false,
        isBlocked: wn.entry.dominantBucket === "bad",
        sourceEdges: [],
      });
    }
  });

  let idx = 0;
  bucketedEdges.forEach((be, pairKey) => {
    const fromBot = botCoordByKey.get(be.fromKey)!;
    const toBot = botCoordByKey.get(be.toKey);
    const toWs = wsCoordByKey.get(be.toKey);
    const tx = toBot ? toBot.cx : toWs!.cx;
    const ty = toBot ? toBot.cy : toWs!.cy;
    const bend = idx % 2 === 0 ? 0.12 : -0.1;
    idx += 1;
    const curve = buildQuadraticCurve(fromBot.cx, fromBot.cy, tx, ty, bend);
    let targetBucket: CommandCenterStatusBucket = toBot ? toBot.bucket : "ok";
    if (be.isBlocked) {
      targetBucket = "bad";
    } else if (toWs) {
      targetBucket = toWs.entry.dominantBucket;
    }
    edgeSpecs.push({
      edgeKey: pairKey,
      fromNodeKey: be.fromKey,
      toNodeKey: be.toKey,
      d: curve.d,
      midX: curve.midX,
      midY: curve.midY,
      bucket: be.isHistory ? "ok" : targetBucket,
      isHistory: be.isHistory,
      isBlocked: be.isBlocked,
      count: be.count,
      sourceEdges: be.sourceEdges,
      animated:
        !be.isHistory &&
        (targetBucket === "run" || targetBucket === "bad" || targetBucket === "warn"),
      pulseDurationSec: be.isBlocked ? 2.1 : 3.2,
    });
  });

  return {
    width,
    height,
    owner: ownerNode,
    extraOwners,
    orbitCenterX,
    orbitCenterY,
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
    label: formatGenerousWorkspaceLabel(entry.workspaceLabel, 24),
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
