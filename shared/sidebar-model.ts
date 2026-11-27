import {
  SYSTEM_BOT_DEFAULT_NAME,
  SYSTEM_BOT_MEMBER_ID,
  type MemberTodayBrief,
  type TeamMemberProfile,
  type WorkspaceGuardState,
  type WorkspaceOwnerMetadata,
  type WorkspaceUsageBrief,
} from "./contracts.js";

export type SidebarGroupBy = "owner" | "project" | "status" | "none";
export type SidebarSortBy = "recent" | "name" | "newest";
export type SidebarQuickFilter = "all" | "mine" | "unclaimed" | "attention" | "bot";
export type SidebarAgentStatus = "running" | "needs_input" | "error" | "idle";

export interface SidebarWorkspaceItem {
  key: string;
  hostId: string;
  workspaceId: string;
  hostName?: string | null;
  teamCollabEnabledOnHost: boolean;
  title: string;
  projectId?: string | null;
  projectName?: string | null;
  branch?: string | null;
  cwd?: string | null;
  isWorktree: boolean;
  gitDirty?: boolean;
  gitAhead?: number;
  gitBehind?: number;
  owner: WorkspaceOwnerMetadata | null;
  guard?: WorkspaceGuardState | null;
  usage?: WorkspaceUsageBrief | null;
  agentStatus: SidebarAgentStatus;
  runningAgentCount: number;
  agentLabel?: string | null;
  modelLabel?: string | null;
  thinkingLabel?: string | null;
  labels: readonly string[];
  createdAtMs: number;
  lastActivityAtMs: number;
  pinned: boolean;
}

export type SidebarFilterCounts = Record<SidebarQuickFilter, number>;

export type SidebarGroupKind =
  | "mine"
  | "unclaimed"
  | "member"
  | "bot"
  | "external_host"
  | "project"
  | "status"
  | "flat";

export interface SidebarGroupSection {
  id: string;
  kind: SidebarGroupKind;
  title: string;
  ownerId?: string | null;
  memberProfile?: TeamMemberProfile | null;
  runningCount: number;
  todayCostUsd?: number;
  items: SidebarWorkspaceItem[];
}

export interface GroupSidebarItemsParams {
  items: readonly SidebarWorkspaceItem[];
  groupBy: SidebarGroupBy;
  sortBy: SidebarSortBy;
  actingMemberId: string | null;
  includeEmptyMineGroup?: boolean;
  membersByHost?: ReadonlyMap<string, readonly TeamMemberProfile[]>;
  memberTodayByHost?: ReadonlyMap<string, ReadonlyMap<string, MemberTodayBrief>>;
}

function roundUsd(val: number): number {
  if (!Number.isFinite(val) || val <= 0) {
    return 0;
  }
  return Number(val.toFixed(8));
}

function isWorkspaceRunning(item: SidebarWorkspaceItem): boolean {
  return item.agentStatus === "running" || item.runningAgentCount > 0;
}

function countRunningWorkspaces(items: readonly SidebarWorkspaceItem[]): number {
  let count = 0;
  for (const item of items) {
    if (isWorkspaceRunning(item)) {
      count += 1;
    }
  }
  return count;
}

function isBotOwner(owner: WorkspaceOwnerMetadata | null | undefined): boolean {
  if (!owner) return false;
  return owner.kind === "bot" || owner.id === SYSTEM_BOT_MEMBER_ID;
}

export function makeWorkspaceKey(hostId: string, workspaceId: string): string {
  return JSON.stringify([hostId, workspaceId]);
}

export function parseWorkspaceKey(key: string): { hostId: string; workspaceId: string } | null {
  if (typeof key !== "string" || key.length < 4) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      parsed[0].length > 0 &&
      typeof parsed[1] === "string" &&
      parsed[1].length > 0
    ) {
      return {
        hostId: parsed[0],
        workspaceId: parsed[1],
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function matchesSidebarSearch(item: SidebarWorkspaceItem, rawQuery: string): boolean {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return true;
  }

  const tokens = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return true;
  }

  const candidates: string[] = [];
  if (item.title) candidates.push(item.title.toLowerCase());
  if (item.projectName) candidates.push(item.projectName.toLowerCase());
  if (item.branch) candidates.push(item.branch.toLowerCase());
  if (item.cwd) candidates.push(item.cwd.toLowerCase());
  if (item.owner) {
    candidates.push(`@${item.owner.id.toLowerCase()}`);
    candidates.push(item.owner.id.toLowerCase());
    if (item.owner.name) {
      candidates.push(item.owner.name.toLowerCase());
    }
  }
  for (const label of item.labels) {
    if (label) {
      candidates.push(label.toLowerCase());
    }
  }

  for (const token of tokens) {
    let matchedToken = false;
    for (const candidate of candidates) {
      if (candidate.includes(token)) {
        matchedToken = true;
        break;
      }
    }
    if (!matchedToken) {
      return false;
    }
  }

  return true;
}

export function matchesQuickFilter(
  item: SidebarWorkspaceItem,
  filter: SidebarQuickFilter,
  actingMemberId: string | null,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "mine":
      return Boolean(actingMemberId) && item.owner?.id === actingMemberId;
    case "unclaimed":
      return item.teamCollabEnabledOnHost && item.owner === null;
    case "attention":
      return (
        item.agentStatus === "needs_input" ||
        item.agentStatus === "error" ||
        Boolean(item.guard?.commitPushBlocked)
      );
    case "bot":
      return isBotOwner(item.owner);
  }
}

export function computeQuickFilterCounts(
  items: readonly SidebarWorkspaceItem[],
  searchQuery: string,
  actingMemberId: string | null,
): SidebarFilterCounts {
  const counts: SidebarFilterCounts = {
    all: 0,
    mine: 0,
    unclaimed: 0,
    attention: 0,
    bot: 0,
  };

  for (const item of items) {
    if (!matchesSidebarSearch(item, searchQuery)) {
      continue;
    }
    counts.all += 1;
    if (matchesQuickFilter(item, "mine", actingMemberId)) counts.mine += 1;
    if (matchesQuickFilter(item, "unclaimed", actingMemberId)) counts.unclaimed += 1;
    if (matchesQuickFilter(item, "attention", actingMemberId)) counts.attention += 1;
    if (matchesQuickFilter(item, "bot", actingMemberId)) counts.bot += 1;
  }

  return counts;
}

export function computeSecondaryAlertCount(
  items: readonly SidebarWorkspaceItem[],
  searchQuery: string,
  actingMemberId: string | null,
): number {
  let count = 0;
  for (const item of items) {
    if (!matchesSidebarSearch(item, searchQuery)) {
      continue;
    }
    if (
      matchesQuickFilter(item, "unclaimed", actingMemberId) ||
      matchesQuickFilter(item, "attention", actingMemberId)
    ) {
      count += 1;
    }
  }
  return count;
}

function compareWorkspaceKeys(aKey: string, bKey: string): number {
  if (aKey < bKey) {
    return -1;
  }
  if (aKey > bKey) {
    return 1;
  }
  return 0;
}

export function sortSidebarItems(
  items: readonly SidebarWorkspaceItem[],
  sortBy: SidebarSortBy,
): SidebarWorkspaceItem[] {
  return [...items].sort((a, b) => {
    if (a.pinned !== b.pinned) {
      return a.pinned ? -1 : 1;
    }

    if (sortBy === "recent") {
      if (b.lastActivityAtMs !== a.lastActivityAtMs) {
        return b.lastActivityAtMs - a.lastActivityAtMs;
      }
    } else if (sortBy === "name") {
      const titleCmp = a.title.localeCompare(b.title);
      if (titleCmp !== 0) {
        return titleCmp;
      }
    } else if (sortBy === "newest") {
      if (b.createdAtMs !== a.createdAtMs) {
        return b.createdAtMs - a.createdAtMs;
      }
    }

    return compareWorkspaceKeys(a.key, b.key);
  });
}

function resolveMemberProfileAcrossHosts(
  ownerId: string,
  membersByHost: ReadonlyMap<string, readonly TeamMemberProfile[]> | undefined,
  preferredHostIds?: Iterable<string>,
): TeamMemberProfile | null {
  if (!membersByHost) {
    return null;
  }
  if (preferredHostIds) {
    for (const hostId of preferredHostIds) {
      const roster = membersByHost.get(hostId);
      const found = roster?.find((m) => m.id === ownerId);
      if (found) return found;
    }
  }
  for (const roster of membersByHost.values()) {
    const found = roster.find((m) => m.id === ownerId);
    if (found) return found;
  }
  return null;
}

function computeOwnerTodayCostUsd(
  ownerIds: readonly string[],
  groupItems: readonly SidebarWorkspaceItem[],
  memberTodayByHost: ReadonlyMap<string, ReadonlyMap<string, MemberTodayBrief>> | undefined,
): number | undefined {
  if (memberTodayByHost) {
    let total = 0;
    const uniqueOwnerIds = new Set(ownerIds);
    for (const hostTodayMap of memberTodayByHost.values()) {
      for (const ownerId of uniqueOwnerIds) {
        const brief = hostTodayMap.get(ownerId);
        if (brief && Number.isFinite(brief.costTodayUsd) && brief.costTodayUsd > 0) {
          total += brief.costTodayUsd;
        }
      }
    }
    for (const item of groupItems) {
      if (!memberTodayByHost.has(item.hostId) && item.usage?.todayCostUsd) {
        total += item.usage.todayCostUsd;
      }
    }
    return roundUsd(total);
  }

  let hasUsage = false;
  let fallbackTotal = 0;
  for (const item of groupItems) {
    if (item.usage != null) {
      hasUsage = true;
      if (Number.isFinite(item.usage.todayCostUsd) && item.usage.todayCostUsd > 0) {
        fallbackTotal += item.usage.todayCostUsd;
      }
    }
  }
  return hasUsage ? roundUsd(fallbackTotal) : undefined;
}

const STATUS_GROUP_ORDER: ReadonlyArray<{ status: SidebarAgentStatus; title: string }> = [
  { status: "running", title: "Running" },
  { status: "needs_input", title: "Needs Input" },
  { status: "error", title: "Error" },
  { status: "idle", title: "Idle" },
];

export function groupSidebarItems(params: GroupSidebarItemsParams): SidebarGroupSection[] {
  const {
    items,
    groupBy,
    sortBy,
    actingMemberId,
    includeEmptyMineGroup = false,
    membersByHost,
    memberTodayByHost,
  } = params;

  if (groupBy === "none") {
    if (items.length === 0) {
      return [];
    }
    const sorted = sortSidebarItems(items, sortBy);
    return [
      {
        id: "flat",
        kind: "flat",
        title: "Workspaces",
        runningCount: countRunningWorkspaces(sorted),
        items: sorted,
      },
    ];
  }

  if (groupBy === "project") {
    const buckets = new Map<string, SidebarWorkspaceItem[]>();
    for (const item of items) {
      const name = item.projectName?.trim() ? item.projectName.trim() : "Uncategorized";
      let list = buckets.get(name);
      if (!list) {
        list = [];
        buckets.set(name, list);
      }
      list.push(item);
    }

    const sortedProjectNames = Array.from(buckets.keys()).sort((a, b) => {
      const aUncat = a === "Uncategorized";
      const bUncat = b === "Uncategorized";
      if (aUncat !== bUncat) {
        return aUncat ? 1 : -1;
      }
      return a.localeCompare(b);
    });

    return sortedProjectNames.map((projectTitle) => {
      const sortedItems = sortSidebarItems(buckets.get(projectTitle) ?? [], sortBy);
      return {
        id: `project:${projectTitle}`,
        kind: "project",
        title: projectTitle,
        runningCount: countRunningWorkspaces(sortedItems),
        items: sortedItems,
      };
    });
  }

  if (groupBy === "status") {
    const buckets = new Map<SidebarAgentStatus, SidebarWorkspaceItem[]>();
    for (const item of items) {
      let list = buckets.get(item.agentStatus);
      if (!list) {
        list = [];
        buckets.set(item.agentStatus, list);
      }
      list.push(item);
    }

    const sections: SidebarGroupSection[] = [];
    for (const { status, title } of STATUS_GROUP_ORDER) {
      const raw = buckets.get(status);
      if (!raw || raw.length === 0) continue;
      const sortedItems = sortSidebarItems(raw, sortBy);
      sections.push({
        id: `status:${status}`,
        kind: "status",
        title,
        runningCount: countRunningWorkspaces(sortedItems),
        items: sortedItems,
      });
    }
    return sections;
  }

  // groupBy === "owner"
  const normalizedActingId = actingMemberId?.trim() ? actingMemberId.trim() : null;

  const mineItems: SidebarWorkspaceItem[] = [];
  const unclaimedItems: SidebarWorkspaceItem[] = [];
  const memberBuckets = new Map<string, SidebarWorkspaceItem[]>();
  const botItems: SidebarWorkspaceItem[] = [];
  const externalHostItems: SidebarWorkspaceItem[] = [];

  for (const item of items) {
    if (normalizedActingId && item.owner?.id === normalizedActingId) {
      mineItems.push(item);
      continue;
    }

    if (item.owner === null) {
      if (item.teamCollabEnabledOnHost) {
        unclaimedItems.push(item);
      } else {
        externalHostItems.push(item);
      }
      continue;
    }

    if (isBotOwner(item.owner)) {
      botItems.push(item);
      continue;
    }

    let list = memberBuckets.get(item.owner.id);
    if (!list) {
      list = [];
      memberBuckets.set(item.owner.id, list);
    }
    list.push(item);
  }

  const sections: SidebarGroupSection[] = [];

  // 1. mine
  if (mineItems.length > 0 || (includeEmptyMineGroup && normalizedActingId !== null)) {
    const ownerId = normalizedActingId!;
    const sortedMine = sortSidebarItems(mineItems, sortBy);
    const profile = resolveMemberProfileAcrossHosts(
      ownerId,
      membersByHost,
      sortedMine.map((i) => i.hostId),
    );
    const todayCostUsd = computeOwnerTodayCostUsd([ownerId], sortedMine, memberTodayByHost);
    sections.push({
      id: `owner:mine:${ownerId}`,
      kind: "mine",
      title: profile?.name ?? sortedMine[0]?.owner?.name ?? ownerId,
      ownerId,
      memberProfile: profile,
      runningCount: countRunningWorkspaces(sortedMine),
      ...(todayCostUsd !== undefined ? { todayCostUsd } : {}),
      items: sortedMine,
    });
  }

  // 2. unclaimed
  if (unclaimedItems.length > 0) {
    const sortedUnclaimed = sortSidebarItems(unclaimedItems, sortBy);
    sections.push({
      id: "owner:unclaimed",
      kind: "unclaimed",
      title: "Unclaimed",
      ownerId: null,
      memberProfile: null,
      runningCount: countRunningWorkspaces(sortedUnclaimed),
      items: sortedUnclaimed,
    });
  }

  // 3. other human members (stable order by display name, then ownerId)
  const memberSections: SidebarGroupSection[] = [];
  for (const [ownerId, memberItems] of memberBuckets.entries()) {
    const sortedMemberItems = sortSidebarItems(memberItems, sortBy);
    const profile = resolveMemberProfileAcrossHosts(
      ownerId,
      membersByHost,
      sortedMemberItems.map((i) => i.hostId),
    );
    const title = profile?.name || sortedMemberItems[0]?.owner?.name || ownerId;
    const todayCostUsd = computeOwnerTodayCostUsd([ownerId], sortedMemberItems, memberTodayByHost);
    memberSections.push({
      id: `owner:member:${ownerId}`,
      kind: "member",
      title,
      ownerId,
      memberProfile: profile,
      runningCount: countRunningWorkspaces(sortedMemberItems),
      ...(todayCostUsd !== undefined ? { todayCostUsd } : {}),
      items: sortedMemberItems,
    });
  }
  memberSections.sort(
    (a, b) => a.title.localeCompare(b.title) || (a.ownerId ?? "").localeCompare(b.ownerId ?? ""),
  );
  sections.push(...memberSections);

  // 4. bot
  if (botItems.length > 0) {
    const sortedBot = sortSidebarItems(botItems, sortBy);
    const botOwnerIds = Array.from(
      new Set([
        SYSTEM_BOT_MEMBER_ID,
        ...sortedBot.map((i) => i.owner?.id).filter((id): id is string => Boolean(id)),
      ]),
    );
    const todayCostUsd = computeOwnerTodayCostUsd(botOwnerIds, sortedBot, memberTodayByHost);
    sections.push({
      id: "owner:bot",
      kind: "bot",
      title: sortedBot[0]?.owner?.name || SYSTEM_BOT_DEFAULT_NAME,
      ownerId: SYSTEM_BOT_MEMBER_ID,
      memberProfile: null,
      runningCount: countRunningWorkspaces(sortedBot),
      ...(todayCostUsd !== undefined ? { todayCostUsd } : {}),
      items: sortedBot,
    });
  }

  // 5. external_host
  if (externalHostItems.length > 0) {
    const sortedExt = sortSidebarItems(externalHostItems, sortBy);
    sections.push({
      id: "owner:external_host",
      kind: "external_host",
      title: "External Host",
      ownerId: null,
      memberProfile: null,
      runningCount: countRunningWorkspaces(sortedExt),
      items: sortedExt,
    });
  }

  return sections;
}

export function requiresTeammateRunningConfirmation(params: {
  item: SidebarWorkspaceItem;
  actingMemberId: string | null;
  action: "transfer" | "release" | "archive";
}): boolean {
  const { item, actingMemberId } = params;
  if (!item.owner || item.owner.kind !== "member" || item.owner.id === SYSTEM_BOT_MEMBER_ID) {
    return false;
  }
  if (!isWorkspaceRunning(item)) {
    return false;
  }
  return actingMemberId === null || item.owner.id !== actingMemberId;
}
