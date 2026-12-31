/**
 * Pure, data-driven organization archetype inference and bounded bidirectional
 * connected-chain tracing for Bot Graph topologies.
 *
 * Strictly zero hardcoded member names, hostnames, bot IDs, or role-name regexes.
 * Uses minimal structural input types to avoid circular imports with `bot-graph-model.ts`.
 */

export type BotGraphOrgArchetype = "single" | "flat" | "hub_spoke" | "hybrid";

/**
 * Edge kinds that represent real bot-to-bot collaboration for archetype inference
 * and structured hub detection. Historical overlay edges (`bot_bot_history_30d`) and
 * non-collaboration edges (`member_bot`, `trigger_bot`, `bot_workspace`, `bot_agent`)
 * are intentionally excluded.
 */
export const BOT_GRAPH_ARCHETYPE_COLLAB_EDGE_KINDS = [
  "delegation",
  "cross_bot_task",
  "bot_bot_active",
] as const;

export type BotGraphArchetypeCollabEdgeKind =
  (typeof BOT_GRAPH_ARCHETYPE_COLLAB_EDGE_KINDS)[number];

const COLLAB_EDGE_KIND_SET: ReadonlySet<string> = new Set(BOT_GRAPH_ARCHETYPE_COLLAB_EDGE_KINDS);

export const DEFAULT_CHAIN_TRACE_MAX_DEPTH = 16 as const;
export const DEFAULT_CHAIN_TRACE_MAX_NODES = 200 as const;

export interface BotGraphArchetypeBotInput {
  readonly nodeKey: string;
  readonly scope?: string | null;
  readonly hidden?: boolean | null;
  readonly ownerMemberId?: string | null;
  readonly teamSlug?: string | null;
  readonly isPrimaryPersonalBot?: boolean | null;
}

export interface BotGraphArchetypeEdgeInput {
  readonly edgeKey?: string | null;
  readonly edgeId?: string | null;
  readonly kind: string;
  readonly fromNodeKey: string;
  readonly toNodeKey: string;
  readonly layer?: string | null;
}

export interface BotGraphArchetypeThreadOwnerInput {
  readonly nodeKey?: string | null;
  readonly threadId?: string | null;
  readonly botId: string;
}

export interface BotGraphArchetypeTaskOwnerInput {
  readonly nodeKey?: string | null;
  readonly taskId?: string | null;
  readonly ownerBotId: string;
}

export type BotGraphArchetypeNodeResolver = (nodeKey: string) => string | null | undefined;

function buildNodeToBotResolver(params: {
  readonly bots: readonly BotGraphArchetypeBotInput[];
  readonly threads?: readonly BotGraphArchetypeThreadOwnerInput[];
  readonly tasks?: readonly BotGraphArchetypeTaskOwnerInput[];
  readonly resolveNodeToBotKey?: BotGraphArchetypeNodeResolver;
}): BotGraphArchetypeNodeResolver {
  const ownerMap = new Map<string, string>();
  for (const bot of params.bots) {
    const key = bot.nodeKey.trim();
    if (key) ownerMap.set(key, key);
  }
  if (params.threads) {
    for (const thr of params.threads) {
      const botId = thr.botId.trim();
      if (!botId) continue;
      const botKey = botId.startsWith("bot:") ? botId : `bot:${botId}`;
      const nodeKey = thr.nodeKey?.trim();
      if (nodeKey) ownerMap.set(nodeKey, botKey);
      const threadId = thr.threadId?.trim();
      if (threadId) ownerMap.set(`thread:${threadId}`, botKey);
    }
  }
  if (params.tasks) {
    for (const task of params.tasks) {
      const botId = task.ownerBotId.trim();
      if (!botId) continue;
      const botKey = botId.startsWith("bot:") ? botId : `bot:${botId}`;
      const nodeKey = task.nodeKey?.trim();
      if (nodeKey) ownerMap.set(nodeKey, botKey);
      const taskId = task.taskId?.trim();
      if (taskId) ownerMap.set(`task:${taskId}`, botKey);
    }
  }

  return (rawKey: string): string | null => {
    const key = rawKey.trim();
    if (!key) return null;
    if (params.resolveNodeToBotKey) {
      const resolved = params.resolveNodeToBotKey(key)?.trim();
      if (resolved) return resolved;
    }
    return ownerMap.get(key) ?? (key.startsWith("bot:") ? key : null);
  };
}

export interface BotGraphArchetypeInferenceResult {
  readonly archetype: BotGraphOrgArchetype;
  readonly nonHiddenBotCount: number;
  readonly hubBotNodeKeys: readonly string[];
  readonly scopes: readonly string[];
  readonly ownerMemberIds: readonly string[];
  readonly teamSlugs: readonly string[];
  /** Number of active bot-to-bot collaboration edges between visible non-hidden bots (excluding self-loops). */
  readonly collabEdgeCount: number;
  readonly hasLateralEdge: boolean;
  readonly hasCycle: boolean;
  readonly reasons: readonly string[];
}

export interface BotGraphChainNodeInput {
  readonly nodeKey: string;
}

export interface BotGraphChainEdgeInput {
  readonly edgeKey?: string | null;
  readonly edgeId?: string | null;
  readonly fromNodeKey: string;
  readonly toNodeKey: string;
  readonly kind?: string;
}

export interface BotGraphChainTraceInput {
  readonly nodes?: readonly BotGraphChainNodeInput[];
  readonly edges: readonly BotGraphChainEdgeInput[];
  readonly startNodeKey?: string | null;
  readonly startEdgeKey?: string | null;
  readonly startEdgeId?: string | null;
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  /** Optional edge kind whitelist; omit to traverse all provided edges. */
  readonly allowedEdgeKinds?: readonly string[];
}

export interface BotGraphChainTraceResult {
  readonly found: boolean;
  readonly startKind: "node" | "edge" | null;
  readonly startId: string | null;
  readonly seedNodeKeys: readonly string[];
  readonly upstreamNodeKeys: readonly string[];
  readonly downstreamNodeKeys: readonly string[];
  readonly allNodeKeys: readonly string[];
  readonly upstreamEdgeKeys: readonly string[];
  readonly downstreamEdgeKeys: readonly string[];
  readonly allEdgeKeys: readonly string[];
  readonly truncated: boolean;
}

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function sortedUnique(values: Iterable<string>): string[] {
  return Array.from(new Set(values)).sort(compareLex);
}

function normalizeToken(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function resolveEdgeId(edge: BotGraphChainEdgeInput): string {
  const key = edge.edgeKey?.trim();
  if (key) return key;
  const id = edge.edgeId?.trim();
  if (id) return id;
  return edge.kind
    ? `${edge.kind}:${edge.fromNodeKey}->${edge.toNodeKey}`
    : `${edge.fromNodeKey}->${edge.toNodeKey}`;
}

export function isBotToBotCollabEdgeKind(kind: string): kind is BotGraphArchetypeCollabEdgeKind {
  return COLLAB_EDGE_KIND_SET.has(kind);
}

/**
 * Pure structural coordinator candidate check.
 * A bot qualifies strictly when marked `isPrimaryPersonalBot === true` or when it has
 * at least one active bot-to-bot collaboration edge pointing to another visible bot.
 */
export function isStructuredCoordinatorCandidate(
  bot: Pick<BotGraphArchetypeBotInput, "nodeKey" | "isPrimaryPersonalBot">,
  visibleBotKeySet: ReadonlySet<string>,
  edges: readonly Pick<
    BotGraphArchetypeEdgeInput,
    "kind" | "fromNodeKey" | "toNodeKey" | "layer"
  >[],
  resolveNodeToBotKey?: BotGraphArchetypeNodeResolver,
): boolean {
  if (bot.isPrimaryPersonalBot === true) return true;
  for (const edge of edges) {
    if (edge.layer === "history_30d" || !isBotToBotCollabEdgeKind(edge.kind)) {
      continue;
    }
    const rawFrom = edge.fromNodeKey.trim();
    const rawTo = edge.toNodeKey.trim();
    const from = resolveNodeToBotKey?.(rawFrom)?.trim() || rawFrom;
    const to = resolveNodeToBotKey?.(rawTo)?.trim() || rawTo;
    if (from === bot.nodeKey && to !== bot.nodeKey && visibleBotKeySet.has(to)) {
      return true;
    }
  }
  return false;
}

function detectDirectedCycle(adj: ReadonlyMap<string, ReadonlySet<string>>): boolean {
  // 0 = unvisited, 1 = visiting (on current stack), 2 = done
  const color = new Map<string, 0 | 1 | 2>();
  const nodes = Array.from(adj.keys()).sort(compareLex);

  for (const start of nodes) {
    if ((color.get(start) ?? 0) !== 0) continue;
    const stack: Array<{ node: string; neighbors: string[]; index: number }> = [
      {
        node: start,
        neighbors: Array.from(adj.get(start) ?? []).sort(compareLex),
        index: 0,
      },
    ];
    color.set(start, 1);

    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (frame.index >= frame.neighbors.length) {
        color.set(frame.node, 2);
        stack.pop();
        continue;
      }
      const next = frame.neighbors[frame.index]!;
      frame.index += 1;
      const nextState = color.get(next) ?? 0;
      if (nextState === 1) return true;
      if (nextState === 0) {
        color.set(next, 1);
        stack.push({
          node: next,
          neighbors: Array.from(adj.get(next) ?? []).sort(compareLex),
          index: 0,
        });
      }
    }
  }
  return false;
}

/**
 * Infer organization archetype from visible non-hidden bots and active bot-to-bot edges:
 * - `single`: <= 1 non-hidden bot
 * - `hybrid`: mixed scopes (`personal` + `team` or >1 scope), multiple `ownerMemberId`,
 *   multiple `teamSlug`, multiple hub bots, lateral edges not touching the single hub,
 *   peer-only collaboration without a hub, or directed cycles
 * - `flat`: >= 2 non-hidden bots in one scope/owner/team with zero bot-to-bot collab edges
 * - `hub_spoke`: exactly one hub (from `isPrimaryPersonalBot === true`—preserving `hub_spoke`
 *   when `>= 2` visible bots share 1 explicit primary hub—or when none is set, from real
 *   `delegation` out-degree >= 1) with all collab edges incident to that hub and no cycle;
 *   multiple explicit `isPrimaryPersonalBot` bots classify as `hybrid`
 */
export function inferOrgArchetype(input: {
  readonly bots: readonly BotGraphArchetypeBotInput[];
  readonly edges: readonly BotGraphArchetypeEdgeInput[];
  readonly threads?: readonly BotGraphArchetypeThreadOwnerInput[];
  readonly tasks?: readonly BotGraphArchetypeTaskOwnerInput[];
  readonly resolveNodeToBotKey?: BotGraphArchetypeNodeResolver;
}): BotGraphArchetypeInferenceResult {
  const visibleBotsByKey = new Map<string, { isPrimaryPersonalBot: boolean }>();
  const scopeSet = new Set<string>();
  const ownerSet = new Set<string>();
  const teamSet = new Set<string>();

  for (const bot of input.bots) {
    if (bot.hidden === true) continue;
    const key = bot.nodeKey.trim();
    if (!key) continue;
    const existing = visibleBotsByKey.get(key);
    const isPrimary = bot.isPrimaryPersonalBot === true;
    if (existing) {
      if (isPrimary) existing.isPrimaryPersonalBot = true;
    } else {
      visibleBotsByKey.set(key, { isPrimaryPersonalBot: isPrimary });
    }
    const scope = normalizeToken(bot.scope);
    if (scope) scopeSet.add(scope);
    const owner = normalizeToken(bot.ownerMemberId);
    if (owner) ownerSet.add(owner);
    const team = normalizeToken(bot.teamSlug);
    if (team) teamSet.add(team);
  }

  const scopes = Array.from(scopeSet).sort(compareLex);
  const ownerMemberIds = Array.from(ownerSet).sort(compareLex);
  const teamSlugs = Array.from(teamSet).sort(compareLex);
  const nonHiddenBotCount = visibleBotsByKey.size;

  if (nonHiddenBotCount <= 1) {
    return {
      archetype: "single",
      nonHiddenBotCount,
      hubBotNodeKeys: [],
      scopes,
      ownerMemberIds,
      teamSlugs,
      collabEdgeCount: 0,
      hasLateralEdge: false,
      hasCycle: false,
      reasons: ["single_or_empty"],
    };
  }

  const directedAdj = new Map<string, Set<string>>();
  const delegationTargetsByBot = new Map<string, Set<string>>();
  const filteredEdges: Array<{ from: string; to: string; kind: BotGraphArchetypeCollabEdgeKind }> =
    [];

  for (const key of visibleBotsByKey.keys()) {
    directedAdj.set(key, new Set<string>());
  }

  const resolveToBotKey = buildNodeToBotResolver({
    bots: input.bots,
    threads: input.threads,
    tasks: input.tasks,
    resolveNodeToBotKey: input.resolveNodeToBotKey,
  });
  const seenCollabPairKinds = new Set<string>();

  for (const edge of input.edges) {
    if (edge.layer === "history_30d") continue;
    if (!isBotToBotCollabEdgeKind(edge.kind)) continue;
    const rawFrom = edge.fromNodeKey.trim();
    const rawTo = edge.toNodeKey.trim();
    const from = resolveToBotKey(rawFrom) ?? rawFrom;
    const to = resolveToBotKey(rawTo) ?? rawTo;
    if (!from || !to || from === to) continue;
    if (!visibleBotsByKey.has(from) || !visibleBotsByKey.has(to)) continue;
    const dedupeKey = `${edge.kind}\0${from}\0${to}`;
    if (seenCollabPairKinds.has(dedupeKey)) continue;
    seenCollabPairKinds.add(dedupeKey);

    filteredEdges.push({ from, to, kind: edge.kind });
    directedAdj.get(from)!.add(to);
    if (edge.kind === "delegation") {
      let targets = delegationTargetsByBot.get(from);
      if (!targets) {
        targets = new Set<string>();
        delegationTargetsByBot.set(from, targets);
      }
      targets.add(to);
    }
  }

  const primaryBotKeys: string[] = [];
  for (const [key, meta] of visibleBotsByKey.entries()) {
    if (meta.isPrimaryPersonalBot) {
      primaryBotKeys.push(key);
    }
  }
  primaryBotKeys.sort(compareLex);

  const delegationHubKeys: string[] = [];
  for (const [key, targets] of delegationTargetsByBot.entries()) {
    if (targets.size >= 1) {
      delegationHubKeys.push(key);
    }
  }
  delegationHubKeys.sort(compareLex);

  const hubBotNodeKeys =
    primaryBotKeys.length === 0
      ? delegationHubKeys
      : sortedUnique([...primaryBotKeys, ...delegationHubKeys]);

  const hasCycle = filteredEdges.length > 0 ? detectDirectedCycle(directedAdj) : false;
  const hubSet = new Set(hubBotNodeKeys);

  let hasLateralEdge = false;
  if (hubSet.size > 0) {
    for (const edge of filteredEdges) {
      if (!hubSet.has(edge.from) && !hubSet.has(edge.to)) {
        hasLateralEdge = true;
        break;
      }
    }
  }

  const reasons: string[] = [];
  const hasMixedScope =
    scopes.length > 1 || (scopes.includes("personal") && scopes.includes("team"));
  if (hasMixedScope) reasons.push("mixed_scope");
  if (ownerMemberIds.length > 1) reasons.push("multiple_owners");
  if (teamSlugs.length > 1) reasons.push("multiple_teams");

  if (reasons.length > 0) {
    if (hubBotNodeKeys.length > 1) reasons.push("multiple_hubs");
    if (hasLateralEdge) reasons.push("lateral_edge");
    if (hasCycle) reasons.push("cycle");
    return {
      archetype: "hybrid",
      nonHiddenBotCount,
      hubBotNodeKeys,
      scopes,
      ownerMemberIds,
      teamSlugs,
      collabEdgeCount: filteredEdges.length,
      hasLateralEdge,
      hasCycle,
      reasons,
    };
  }

  if (filteredEdges.length === 0) {
    if (primaryBotKeys.length === 1 && nonHiddenBotCount >= 2) {
      return {
        archetype: "hub_spoke",
        nonHiddenBotCount,
        hubBotNodeKeys,
        scopes,
        ownerMemberIds,
        teamSlugs,
        collabEdgeCount: 0,
        hasLateralEdge: false,
        hasCycle: false,
        reasons: ["single_primary_hub", "no_collab_edges"],
      };
    }
    if (primaryBotKeys.length > 1) {
      return {
        archetype: "hybrid",
        nonHiddenBotCount,
        hubBotNodeKeys,
        scopes,
        ownerMemberIds,
        teamSlugs,
        collabEdgeCount: 0,
        hasLateralEdge: false,
        hasCycle: false,
        reasons: ["multiple_hubs", "no_collab_edges"],
      };
    }
    return {
      archetype: "flat",
      nonHiddenBotCount,
      hubBotNodeKeys: [],
      scopes,
      ownerMemberIds,
      teamSlugs,
      collabEdgeCount: 0,
      hasLateralEdge: false,
      hasCycle: false,
      reasons: ["no_collab_edges"],
    };
  }

  if (hubBotNodeKeys.length === 1 && !hasLateralEdge && !hasCycle) {
    reasons.push(primaryBotKeys.length === 1 ? "single_primary_hub" : "single_delegation_hub");
    return {
      archetype: "hub_spoke",
      nonHiddenBotCount,
      hubBotNodeKeys,
      scopes,
      ownerMemberIds,
      teamSlugs,
      collabEdgeCount: filteredEdges.length,
      hasLateralEdge: false,
      hasCycle: false,
      reasons,
    };
  }

  if (hubBotNodeKeys.length === 0) reasons.push("no_hub_collab");
  if (hubBotNodeKeys.length > 1) reasons.push("multiple_hubs");
  if (hasLateralEdge) reasons.push("lateral_edge");
  if (hasCycle) reasons.push("cycle");

  return {
    archetype: "hybrid",
    nonHiddenBotCount,
    hubBotNodeKeys,
    scopes,
    ownerMemberIds,
    teamSlugs,
    collabEdgeCount: filteredEdges.length,
    hasLateralEdge,
    hasCycle,
    reasons,
  };
}

interface NormalizedChainEdge {
  readonly id: string;
  readonly rawEdgeKey: string | null;
  readonly rawEdgeId: string | null;
  readonly from: string;
  readonly to: string;
}

interface AdjEdgeEntry {
  readonly neighbor: string;
  readonly edgeId: string;
}

function compareAdjEntry(a: AdjEdgeEntry, b: AdjEdgeEntry): number {
  const nodeCmp = compareLex(a.neighbor, b.neighbor);
  return nodeCmp !== 0 ? nodeCmp : compareLex(a.edgeId, b.edgeId);
}

function emptyTraceResult(): BotGraphChainTraceResult {
  return {
    found: false,
    startKind: null,
    startId: null,
    seedNodeKeys: [],
    upstreamNodeKeys: [],
    downstreamNodeKeys: [],
    allNodeKeys: [],
    upstreamEdgeKeys: [],
    downstreamEdgeKeys: [],
    allEdgeKeys: [],
    truncated: false,
  };
}

function resolvePositiveLimit(value: number | undefined, fallback: number, min: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.floor(value));
}

/**
 * Bounded, cycle-safe bidirectional BFS tracing upstream (reverse edges) and downstream
 * (forward edges) from either a starting nodeKey or a starting edgeKey/edgeId.
 * All returned arrays are deterministically sorted in lexicographical code-unit order.
 */
export function traceConnectedChain(input: BotGraphChainTraceInput): BotGraphChainTraceResult {
  const maxDepth = resolvePositiveLimit(input.maxDepth, DEFAULT_CHAIN_TRACE_MAX_DEPTH, 0);
  const maxNodes = resolvePositiveLimit(input.maxNodes, DEFAULT_CHAIN_TRACE_MAX_NODES, 1);

  const hasExplicitNodes = Array.isArray(input.nodes);
  const validNodeSet = new Set<string>();
  if (hasExplicitNodes) {
    for (const node of input.nodes!) {
      const key = node.nodeKey.trim();
      if (key) validNodeSet.add(key);
    }
  }

  const allowedKindSet =
    input.allowedEdgeKinds && input.allowedEdgeKinds.length > 0
      ? new Set(input.allowedEdgeKinds)
      : null;

  const forwardAdj = new Map<string, AdjEdgeEntry[]>();
  const reverseAdj = new Map<string, AdjEdgeEntry[]>();
  const edgeList: NormalizedChainEdge[] = [];
  const knownEdgeNodeSet = new Set<string>();
  const seenEdges = new Set<string>();

  for (const edge of input.edges) {
    if (allowedKindSet && (!edge.kind || !allowedKindSet.has(edge.kind))) continue;
    const from = edge.fromNodeKey.trim();
    const to = edge.toNodeKey.trim();
    if (!from || !to || from === to) continue;
    if (hasExplicitNodes && (!validNodeSet.has(from) || !validNodeSet.has(to))) continue;

    const id = resolveEdgeId(edge);
    const dedupeKey = `${id}\0${from}\0${to}`;
    if (seenEdges.has(dedupeKey)) continue;
    seenEdges.add(dedupeKey);

    const normalized: NormalizedChainEdge = {
      id,
      rawEdgeKey: edge.edgeKey?.trim() || null,
      rawEdgeId: edge.edgeId?.trim() || null,
      from,
      to,
    };
    edgeList.push(normalized);
    knownEdgeNodeSet.add(from);
    knownEdgeNodeSet.add(to);

    let fwd = forwardAdj.get(from);
    if (!fwd) {
      fwd = [];
      forwardAdj.set(from, fwd);
    }
    fwd.push({ neighbor: to, edgeId: id });

    let rev = reverseAdj.get(to);
    if (!rev) {
      rev = [];
      reverseAdj.set(to, rev);
    }
    rev.push({ neighbor: from, edgeId: id });
  }

  for (const entries of forwardAdj.values()) entries.sort(compareAdjEntry);
  for (const entries of reverseAdj.values()) entries.sort(compareAdjEntry);
  edgeList.sort((a, b) => compareLex(a.id, b.id));

  const startNode = input.startNodeKey?.trim() || null;
  const startEdgeTarget = input.startEdgeKey?.trim() || input.startEdgeId?.trim() || null;

  if (!startNode && !startEdgeTarget) {
    return emptyTraceResult();
  }

  let startKind: "node" | "edge";
  let startId: string;
  let upSeed: string;
  let downSeed: string;
  let skipEdgeId: string | null = null;
  const allNodeSet = new Set<string>();
  const allEdgeSet = new Set<string>();
  const upstreamNodeSet = new Set<string>();
  const downstreamNodeSet = new Set<string>();
  const upstreamEdgeSet = new Set<string>();
  const downstreamEdgeSet = new Set<string>();
  let truncated = false;

  if (startNode) {
    const exists = hasExplicitNodes ? validNodeSet.has(startNode) : knownEdgeNodeSet.has(startNode);
    if (!exists) return emptyTraceResult();
    startKind = "node";
    startId = startNode;
    upSeed = startNode;
    downSeed = startNode;
    allNodeSet.add(startNode);
  } else {
    let matched: NormalizedChainEdge | null = null;
    for (const edge of edgeList) {
      if (
        edge.id === startEdgeTarget ||
        edge.rawEdgeKey === startEdgeTarget ||
        edge.rawEdgeId === startEdgeTarget
      ) {
        matched = edge;
        break;
      }
    }
    if (!matched) return emptyTraceResult();
    startKind = "edge";
    startId = matched.id;
    skipEdgeId = matched.id;
    upSeed = matched.from;
    downSeed = matched.to;
    allNodeSet.add(matched.from);
    if (allNodeSet.size < maxNodes || allNodeSet.has(matched.to)) {
      allNodeSet.add(matched.to);
    } else {
      truncated = true;
    }
    if (allNodeSet.has(matched.from) && allNodeSet.has(matched.to)) {
      allEdgeSet.add(matched.id);
    }
  }

  const seedNodeKeys = Array.from(allNodeSet).sort(compareLex);
  const visitedUp = new Set<string>([upSeed]);
  const visitedDown = new Set<string>([downSeed]);

  const queue: Array<{ dir: "up" | "down"; nodeKey: string; depth: number }> = [
    { dir: "up", nodeKey: upSeed, depth: 0 },
  ];
  if (allNodeSet.has(downSeed)) {
    queue.push({ dir: "down", nodeKey: downSeed, depth: 0 });
  }

  let head = 0;
  while (head < queue.length) {
    const current = queue[head]!;
    head += 1;
    const isUp = current.dir === "up";
    const entries = isUp ? reverseAdj.get(current.nodeKey) : forwardAdj.get(current.nodeKey);
    if (!entries || entries.length === 0) continue;

    const visitedDir = isUp ? visitedUp : visitedDown;
    const targetNodeSet = isUp ? upstreamNodeSet : downstreamNodeSet;
    const targetEdgeSet = isUp ? upstreamEdgeSet : downstreamEdgeSet;

    for (const entry of entries) {
      if (skipEdgeId && entry.edgeId === skipEdgeId) continue;
      const alreadyInDir = visitedDir.has(entry.neighbor);
      const alreadyInAll = allNodeSet.has(entry.neighbor);

      if (current.depth >= maxDepth) {
        if (!alreadyInDir) truncated = true;
        continue;
      }

      if (alreadyInDir) {
        targetEdgeSet.add(entry.edgeId);
        allEdgeSet.add(entry.edgeId);
        continue;
      }

      if (!alreadyInAll && allNodeSet.size >= maxNodes) {
        truncated = true;
        continue;
      }

      visitedDir.add(entry.neighbor);
      allNodeSet.add(entry.neighbor);
      targetNodeSet.add(entry.neighbor);
      targetEdgeSet.add(entry.edgeId);
      allEdgeSet.add(entry.edgeId);
      queue.push({ dir: current.dir, nodeKey: entry.neighbor, depth: current.depth + 1 });
    }
  }

  return {
    found: true,
    startKind,
    startId,
    seedNodeKeys,
    upstreamNodeKeys: Array.from(upstreamNodeSet).sort(compareLex),
    downstreamNodeKeys: Array.from(downstreamNodeSet).sort(compareLex),
    allNodeKeys: Array.from(allNodeSet).sort(compareLex),
    upstreamEdgeKeys: Array.from(upstreamEdgeSet).sort(compareLex),
    downstreamEdgeKeys: Array.from(downstreamEdgeSet).sort(compareLex),
    allEdgeKeys: Array.from(allEdgeSet).sort(compareLex),
    truncated,
  };
}
