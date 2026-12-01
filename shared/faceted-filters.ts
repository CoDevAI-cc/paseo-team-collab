import {
  DEFAULT_SIDEBAR_CUSTOM_FIELDS,
  DEFAULT_SIDEBAR_FIELD_PLACEMENTS,
  type SavedSidebarView,
  type SidebarCustomFields,
  type SidebarDensityMode,
  type SidebarFacetFilters,
  type SidebarFieldPlacement,
  type SidebarFieldPlacementKey,
  type SidebarFieldPlacements,
  type SidebarIndentation,
  type SidebarLabelLimit,
  type SidebarPrStateFacet,
  type SidebarRowHeight,
  type SidebarStatusFacet,
  type SidebarTextSize,
} from "./contracts.js";
import {
  matchesQuickFilter,
  resolveWorkspaceRunningState,
  type SidebarWorkspaceItem,
} from "./sidebar-model.js";

export const ALL_STATUS_FACETS: readonly SidebarStatusFacet[] = [
  "running",
  "needs_input",
  "attention",
  "error",
  "idle",
] as const;

export const ALL_PR_STATE_FACETS: readonly SidebarPrStateFacet[] = [
  "open",
  "draft",
  "merged",
  "conflict",
  "failing_ci",
  "none",
] as const;

export const EMPTY_SIDEBAR_FACET_FILTERS: Readonly<SidebarFacetFilters> = Object.freeze({
  statuses: [],
  hostIds: [],
  projectKeys: [],
  labels: [],
  prStates: [],
});

const LEADING_EMOJI_RE =
  /^(?:\p{Regional_Indicator}{2}|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*)/u;

function normalizeLabelWhitespace(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

export function extractLabelGroup(label: string): string {
  if (typeof label !== "string") {
    return "";
  }
  const trimmed = normalizeLabelWhitespace(label);
  if (!trimmed) {
    return "";
  }

  const emojiMatch = LEADING_EMOJI_RE.exec(trimmed);
  if (emojiMatch && emojiMatch[0]) {
    return emojiMatch[0];
  }

  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const prefix = trimmed.slice(0, colonIdx).trim();
    const suffix = trimmed.slice(colonIdx + 1).trim();
    if (prefix.length > 0 && suffix.length > 0) {
      return prefix;
    }
  }

  return "";
}

export interface LabelFacetGroupEntry {
  group: string;
  labels: string[];
}

export function buildLabelFacetGroups(labels: readonly string[]): {
  groups: LabelFacetGroupEntry[];
  ungrouped: string[];
} {
  const seenExact = new Set<string>();
  const groupBuckets = new Map<string, { displayGroup: string; labels: string[] }>();
  const ungrouped: string[] = [];

  for (const rawLabel of labels) {
    if (typeof rawLabel !== "string") continue;
    const cleaned = normalizeLabelWhitespace(rawLabel);
    if (!cleaned) continue;
    const lowerKey = cleaned.toLowerCase();
    if (seenExact.has(lowerKey)) continue;
    seenExact.add(lowerKey);

    const group = extractLabelGroup(cleaned);
    if (!group) {
      ungrouped.push(cleaned);
      continue;
    }

    const groupKey = group.toLowerCase();
    let bucket = groupBuckets.get(groupKey);
    if (!bucket) {
      bucket = { displayGroup: group, labels: [] };
      groupBuckets.set(groupKey, bucket);
    }
    bucket.labels.push(cleaned);
  }

  const groups: LabelFacetGroupEntry[] = Array.from(groupBuckets.values())
    .map((b) => ({
      group: b.displayGroup,
      labels: [...b.labels].sort((a, bLabel) => a.localeCompare(bLabel)),
    }))
    .sort((a, b) => {
      const aEmoji = LEADING_EMOJI_RE.test(a.group);
      const bEmoji = LEADING_EMOJI_RE.test(b.group);
      if (aEmoji !== bEmoji) {
        return aEmoji ? 1 : -1;
      }
      return a.group.localeCompare(b.group);
    });

  ungrouped.sort((a, b) => a.localeCompare(b));

  return { groups, ungrouped };
}

export function resolveWorkspaceProjectFacetKey(item: SidebarWorkspaceItem): string {
  const byName = item.projectName?.trim();
  if (byName) {
    return byName;
  }
  const byId = item.projectId?.trim();
  if (byId) {
    return byId;
  }
  return "Uncategorized";
}

export function isEmptyFacetFilters(filters: SidebarFacetFilters | null | undefined): boolean {
  if (!filters) {
    return true;
  }
  return (
    filters.statuses.length === 0 &&
    filters.hostIds.length === 0 &&
    filters.projectKeys.length === 0 &&
    filters.labels.length === 0 &&
    filters.prStates.length === 0
  );
}

export function matchesStatusFacetOption(
  item: SidebarWorkspaceItem,
  option: SidebarStatusFacet,
): boolean {
  const running = resolveWorkspaceRunningState(item).isRunning;
  switch (option) {
    case "running":
      return running;
    case "needs_input":
      return (
        item.agentStatus === "needs_input" ||
        (item.triage?.permissionCount ?? 0) > 0 ||
        (item.triage?.questionCount ?? 0) > 0
      );
    case "attention":
      return matchesQuickFilter(item, "attention", null);
    case "error":
      return (
        item.agentStatus === "error" ||
        (item.triage?.errorCount ?? 0) > 0 ||
        (item.triage?.liveIssueCount ?? 0) > 0
      );
    case "idle":
      return !running && item.agentStatus === "idle";
  }
}

function matchesProjectFacetOption(item: SidebarWorkspaceItem, projectKey: string): boolean {
  const normalizedTarget = projectKey.trim();
  if (!normalizedTarget) {
    return false;
  }
  if (resolveWorkspaceProjectFacetKey(item) === normalizedTarget) {
    return true;
  }
  if (item.projectId?.trim() === normalizedTarget) {
    return true;
  }
  if (item.projectName?.trim() === normalizedTarget) {
    return true;
  }
  return false;
}

export function matchesLabelFacetOption(itemLabels: readonly string[], rawToken: string): boolean {
  if (!rawToken || itemLabels.length === 0) {
    return false;
  }
  const trimmedToken = normalizeLabelWhitespace(rawToken);
  if (!trimmedToken) {
    return false;
  }

  if (trimmedToken.startsWith("=")) {
    const exactLower = normalizeLabelWhitespace(trimmedToken.slice(1)).toLowerCase();
    if (!exactLower) {
      return false;
    }
    for (const label of itemLabels) {
      if (normalizeLabelWhitespace(label).toLowerCase() === exactLower) {
        return true;
      }
    }
    return false;
  }

  const targetLower = trimmedToken.toLowerCase();
  for (const label of itemLabels) {
    const cleaned = normalizeLabelWhitespace(label);
    if (!cleaned) continue;
    if (cleaned.toLowerCase() === targetLower) {
      return true;
    }
    const group = extractLabelGroup(cleaned);
    if (group && group.toLowerCase() === targetLower) {
      return true;
    }
  }
  return false;
}

export function matchesPrStateFacetOption(
  item: SidebarWorkspaceItem,
  option: SidebarPrStateFacet,
): boolean {
  const cr = item.changeRequest ?? null;
  switch (option) {
    case "none":
      return cr === null;
    case "open":
      return cr?.state === "open";
    case "draft":
      return cr?.state === "draft";
    case "merged":
      return cr?.state === "merged";
    case "conflict":
      return cr?.hasConflict === true;
    case "failing_ci":
      return cr?.checksStatus === "failure";
  }
}

function matchesDimensionStatuses(
  item: SidebarWorkspaceItem,
  selected: readonly SidebarStatusFacet[],
): boolean {
  if (selected.length === 0) return true;
  for (const opt of selected) {
    if (matchesStatusFacetOption(item, opt)) return true;
  }
  return false;
}

function matchesDimensionHosts(item: SidebarWorkspaceItem, selected: readonly string[]): boolean {
  if (selected.length === 0) return true;
  return selected.includes(item.hostId);
}

function matchesDimensionProjects(
  item: SidebarWorkspaceItem,
  selected: readonly string[],
): boolean {
  if (selected.length === 0) return true;
  for (const key of selected) {
    if (matchesProjectFacetOption(item, key)) return true;
  }
  return false;
}

function matchesDimensionLabels(item: SidebarWorkspaceItem, selected: readonly string[]): boolean {
  if (selected.length === 0) return true;
  for (const token of selected) {
    if (matchesLabelFacetOption(item.labels, token)) return true;
  }
  return false;
}

function matchesDimensionPrStates(
  item: SidebarWorkspaceItem,
  selected: readonly SidebarPrStateFacet[],
): boolean {
  if (selected.length === 0) return true;
  for (const opt of selected) {
    if (matchesPrStateFacetOption(item, opt)) return true;
  }
  return false;
}

export function matchesFacetFilters(
  item: SidebarWorkspaceItem,
  filters: SidebarFacetFilters,
): boolean {
  return (
    matchesDimensionStatuses(item, filters.statuses) &&
    matchesDimensionHosts(item, filters.hostIds) &&
    matchesDimensionProjects(item, filters.projectKeys) &&
    matchesDimensionLabels(item, filters.labels) &&
    matchesDimensionPrStates(item, filters.prStates)
  );
}

export interface FacetAvailableOptions {
  statuses: readonly SidebarStatusFacet[];
  hostIds: readonly string[];
  projectKeys: readonly string[];
  labels: readonly string[];
  prStates: readonly SidebarPrStateFacet[];
}

export interface FacetCountsResult {
  statuses: Record<SidebarStatusFacet, number>;
  hostIds: Record<string, number>;
  projectKeys: Record<string, number>;
  labels: Record<string, number>;
  prStates: Record<SidebarPrStateFacet, number>;
}

function collectDefaultOptions(
  items: readonly SidebarWorkspaceItem[],
  filters: SidebarFacetFilters,
  provided?: Partial<FacetAvailableOptions>,
): FacetAvailableOptions {
  const statuses = provided?.statuses ?? ALL_STATUS_FACETS;
  const prStates = provided?.prStates ?? ALL_PR_STATE_FACETS;

  let hostIds = provided?.hostIds;
  if (!hostIds) {
    const set = new Set<string>(filters.hostIds);
    for (const item of items) {
      if (item.hostId) set.add(item.hostId);
    }
    hostIds = Array.from(set);
  }

  let projectKeys = provided?.projectKeys;
  if (!projectKeys) {
    const set = new Set<string>(filters.projectKeys);
    for (const item of items) {
      set.add(resolveWorkspaceProjectFacetKey(item));
    }
    projectKeys = Array.from(set);
  }

  let labels = provided?.labels;
  if (!labels) {
    const set = new Set<string>(filters.labels);
    for (const item of items) {
      for (const lbl of item.labels) {
        const cleaned = normalizeLabelWhitespace(lbl);
        if (!cleaned) continue;
        set.add(`=${cleaned.toLowerCase()}`);
        const grp = extractLabelGroup(cleaned);
        if (grp) {
          set.add(grp);
        }
      }
    }
    labels = Array.from(set);
  }

  return { statuses, hostIds, projectKeys, labels, prStates };
}

export function computeFacetCounts(
  items: readonly SidebarWorkspaceItem[],
  filters: SidebarFacetFilters,
  availableOptions?: Partial<FacetAvailableOptions>,
): FacetCountsResult {
  const opts = collectDefaultOptions(items, filters, availableOptions);

  const statusCounts: Record<SidebarStatusFacet, number> = {
    running: 0,
    needs_input: 0,
    attention: 0,
    error: 0,
    idle: 0,
  };
  const hostCounts: Record<string, number> = {};
  for (const h of opts.hostIds) {
    hostCounts[h] = 0;
  }
  const projectCounts: Record<string, number> = {};
  for (const p of opts.projectKeys) {
    projectCounts[p] = 0;
  }
  const labelCounts: Record<string, number> = {};
  for (const l of opts.labels) {
    labelCounts[l] = 0;
  }
  const prStateCounts: Record<SidebarPrStateFacet, number> = {
    open: 0,
    draft: 0,
    merged: 0,
    conflict: 0,
    failing_ci: 0,
    none: 0,
  };

  for (const item of items) {
    const pass0 = matchesDimensionStatuses(item, filters.statuses);
    const pass1 = matchesDimensionHosts(item, filters.hostIds);
    const pass2 = matchesDimensionProjects(item, filters.projectKeys);
    const pass3 = matchesDimensionLabels(item, filters.labels);
    const pass4 = matchesDimensionPrStates(item, filters.prStates);

    let failCount = 0;
    let failedDim = -1;
    if (!pass0) {
      failCount += 1;
      failedDim = 0;
    }
    if (!pass1) {
      failCount += 1;
      failedDim = 1;
    }
    if (!pass2) {
      failCount += 1;
      failedDim = 2;
    }
    if (!pass3) {
      failCount += 1;
      failedDim = 3;
    }
    if (!pass4) {
      failCount += 1;
      failedDim = 4;
    }

    if (failCount >= 2) {
      continue;
    }

    if (failCount === 0 || failedDim === 0) {
      for (const st of opts.statuses) {
        if (matchesStatusFacetOption(item, st)) {
          statusCounts[st] += 1;
        }
      }
    }

    if (failCount === 0 || failedDim === 1) {
      if (item.hostId in hostCounts) {
        hostCounts[item.hostId] += 1;
      }
    }

    if (failCount === 0 || failedDim === 2) {
      for (const pk of opts.projectKeys) {
        if (matchesProjectFacetOption(item, pk)) {
          projectCounts[pk] += 1;
        }
      }
    }

    if (failCount === 0 || failedDim === 3) {
      if (item.labels.length > 0) {
        for (const token of opts.labels) {
          if (matchesLabelFacetOption(item.labels, token)) {
            labelCounts[token] += 1;
          }
        }
      }
    }

    if (failCount === 0 || failedDim === 4) {
      for (const prOpt of opts.prStates) {
        if (matchesPrStateFacetOption(item, prOpt)) {
          prStateCounts[prOpt] += 1;
        }
      }
    }
  }

  return {
    statuses: statusCounts,
    hostIds: hostCounts,
    projectKeys: projectCounts,
    labels: labelCounts,
    prStates: prStateCounts,
  };
}

export function parseSavedViewTimestampMs(updatedAt: string | null | undefined): number {
  if (typeof updatedAt !== "string" || !updatedAt.trim()) {
    return 0;
  }
  const ms = Date.parse(updatedAt);
  return Number.isNaN(ms) ? 0 : ms;
}

function shouldReplaceSavedView(existing: SavedSidebarView, incoming: SavedSidebarView): boolean {
  const existingMs = parseSavedViewTimestampMs(existing.updatedAt);
  const incomingMs = parseSavedViewTimestampMs(incoming.updatedAt);
  if (incomingMs !== existingMs) {
    return incomingMs > existingMs;
  }
  const existingDeleted = Boolean(existing.deletedAt);
  const incomingDeleted = Boolean(incoming.deletedAt);
  if (incomingDeleted !== existingDeleted) {
    return incomingDeleted;
  }
  return incoming.updatedAt > existing.updatedAt;
}

export function mergeSavedViewsAcrossHosts(
  lists: readonly (readonly SavedSidebarView[])[],
): SavedSidebarView[] {
  const byId = new Map<string, SavedSidebarView>();

  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const view of list) {
      if (!view || typeof view.id !== "string" || !view.id.trim()) {
        continue;
      }
      const existing = byId.get(view.id);
      if (!existing || shouldReplaceSavedView(existing, view)) {
        byId.set(view.id, view);
      }
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    const aDeleted = Boolean(a.deletedAt);
    const bDeleted = Boolean(b.deletedAt);
    if (aDeleted !== bDeleted) {
      return aDeleted ? 1 : -1;
    }
    const nameCmp = a.name.localeCompare(b.name);
    if (nameCmp !== 0) {
      return nameCmp;
    }
    return a.id.localeCompare(b.id);
  });
}

export function getVisibleSavedViews(views: readonly SavedSidebarView[]): SavedSidebarView[] {
  return views.filter((view) => !view.deletedAt);
}

export function pruneSavedViewsToLimit(
  views: readonly SavedSidebarView[],
  maxEntries: number = 50,
): SavedSidebarView[] {
  if (views.length <= maxEntries) {
    return [...views];
  }

  const active: SavedSidebarView[] = [];
  const tombstones: SavedSidebarView[] = [];
  for (const view of views) {
    if (view.deletedAt) {
      tombstones.push(view);
    } else {
      active.push(view);
    }
  }

  const byUpdatedDesc = (a: SavedSidebarView, b: SavedSidebarView): number => {
    const diff = parseSavedViewTimestampMs(b.updatedAt) - parseSavedViewTimestampMs(a.updatedAt);
    if (diff !== 0) {
      return diff;
    }
    return a.id.localeCompare(b.id);
  };

  if (active.length >= maxEntries) {
    const newestActive = [...active].sort(byUpdatedDesc).slice(0, maxEntries);
    return mergeSavedViewsAcrossHosts([newestActive]);
  }

  const remainingTombstoneSlots = maxEntries - active.length;
  const newestTombstones = [...tombstones].sort(byUpdatedDesc).slice(0, remainingTombstoneSlots);
  return mergeSavedViewsAcrossHosts([active, newestTombstones]);
}

export function filterDisplayWorkspaceLabels(
  labels: readonly string[],
  ownerId: string | null | undefined,
): string[] {
  if (labels.length === 0) {
    return [];
  }
  const trimmedOwnerId = typeof ownerId === "string" ? ownerId.trim() : "";
  if (!trimmedOwnerId) {
    return [...labels];
  }
  const ownerTagLower = `@${trimmedOwnerId.toLowerCase()}`;
  return labels.filter((lbl) => lbl.trim().toLowerCase() !== ownerTagLower);
}

export interface EffectiveSidebarRowFields {
  densityMode: SidebarDensityMode;
  showHost: boolean;
  showOwner: boolean;
  showTopUrgency: boolean;
  showPrBadge: boolean;
  showProjectBranch: boolean;
  showProgressAndElapsed: boolean;
  showPrConflict: boolean;
  showLinkedIssues: boolean;
  showPorts: boolean;
  showSetupStatus: boolean;
  showLabels: boolean;
  maxVisibleLabels: number;
  showModelAndMode: boolean;
  showDiffStat: boolean;
  showBackgroundWork: boolean;
  showNote: boolean;
  showResultSummary: boolean;
}

function resolveNumericLabelLimit(limit: SidebarLabelLimit): number {
  if (limit === "1") return 1;
  if (limit === "2") return 2;
  if (limit === "3") return 3;
  return Number.POSITIVE_INFINITY;
}

export function resolveEffectiveRowFields(
  densityMode: SidebarDensityMode,
  customFields?: Partial<SidebarCustomFields> | null,
  labelLimit: SidebarLabelLimit = "2",
): EffectiveSidebarRowFields {
  if (densityMode === "compact") {
    return {
      densityMode: "compact",
      showHost: true,
      showOwner: true,
      showTopUrgency: true,
      showPrBadge: true,
      showProjectBranch: false,
      showProgressAndElapsed: false,
      showPrConflict: false,
      showLinkedIssues: false,
      showPorts: false,
      showSetupStatus: false,
      showLabels: false,
      maxVisibleLabels: 0,
      showModelAndMode: false,
      showDiffStat: false,
      showBackgroundWork: false,
      showNote: false,
      showResultSummary: false,
    };
  }

  if (densityMode === "standard") {
    return {
      densityMode: "standard",
      showHost: true,
      showOwner: true,
      showTopUrgency: true,
      showPrBadge: true,
      showProjectBranch: true,
      showProgressAndElapsed: true,
      showPrConflict: true,
      showLinkedIssues: true,
      showPorts: true,
      showSetupStatus: true,
      showLabels: true,
      maxVisibleLabels: resolveNumericLabelLimit(labelLimit),
      showModelAndMode: false,
      showDiffStat: false,
      showBackgroundWork: false,
      showNote: false,
      showResultSummary: false,
    };
  }

  const mergedCustom: SidebarCustomFields = {
    ...DEFAULT_SIDEBAR_CUSTOM_FIELDS,
    ...(customFields ?? {}),
  };

  return {
    densityMode: "custom",
    showHost: true,
    showOwner: true,
    showTopUrgency: true,
    showPrBadge: true,
    showProjectBranch: mergedCustom.showProjectBranch,
    showProgressAndElapsed: mergedCustom.showProgressAndElapsed,
    showPrConflict: mergedCustom.showPrConflict,
    showLinkedIssues: mergedCustom.showLinkedIssues,
    showPorts: mergedCustom.showPorts,
    showSetupStatus: mergedCustom.showSetupStatus,
    showLabels: mergedCustom.showLabels,
    maxVisibleLabels: mergedCustom.showLabels ? resolveNumericLabelLimit(labelLimit) : 0,
    showModelAndMode: mergedCustom.showModelAndMode,
    showDiffStat: mergedCustom.showDiffStat,
    showBackgroundWork: mergedCustom.showBackgroundWork,
    showNote: mergedCustom.showNote,
    showResultSummary: mergedCustom.showResultSummary,
  };
}

export interface SidebarDensityMetrics {
  textSize: SidebarTextSize;
  rowHeight: SidebarRowHeight;
  indentation: SidebarIndentation;
  titleFontSize: number;
  titleLineHeight: number;
  metaFontSize: number;
  metaLineHeight: number;
  pillFontSize: number;
  pillLineHeight: number;
  iconSize: number;
  sectionHeaderFontSize: number;
  rowPaddingVertical: number;
  rowGap: number;
  rowMarginVertical: number;
  statusRailInset: number;
  firstLineMinHeight: number;
  rowPaddingLeft: number;
  rowPaddingRight: number;
  sectionRowsPaddingHorizontal: number;
  titleGap: number;
  metaGap: number;
}

const TEXT_SIZE_TOKENS: Record<
  SidebarTextSize,
  Pick<
    SidebarDensityMetrics,
    | "titleFontSize"
    | "titleLineHeight"
    | "metaFontSize"
    | "metaLineHeight"
    | "pillFontSize"
    | "pillLineHeight"
    | "iconSize"
    | "sectionHeaderFontSize"
  >
> = {
  compact: {
    titleFontSize: 12,
    titleLineHeight: 16,
    metaFontSize: 10,
    metaLineHeight: 14,
    pillFontSize: 10,
    pillLineHeight: 13,
    iconSize: 11,
    sectionHeaderFontSize: 11,
  },
  standard: {
    titleFontSize: 14,
    titleLineHeight: 20,
    metaFontSize: 11,
    metaLineHeight: 16,
    pillFontSize: 11,
    pillLineHeight: 14,
    iconSize: 12,
    sectionHeaderFontSize: 12,
  },
  large: {
    titleFontSize: 15,
    titleLineHeight: 22,
    metaFontSize: 12,
    metaLineHeight: 18,
    pillFontSize: 12,
    pillLineHeight: 16,
    iconSize: 13,
    sectionHeaderFontSize: 13,
  },
};

const ROW_HEIGHT_TOKENS: Record<
  SidebarRowHeight,
  Pick<
    SidebarDensityMetrics,
    "rowPaddingVertical" | "rowGap" | "rowMarginVertical" | "statusRailInset" | "firstLineMinHeight"
  >
> = {
  compact: {
    rowPaddingVertical: 4,
    rowGap: 2,
    rowMarginVertical: 1,
    statusRailInset: 4,
    firstLineMinHeight: 16,
  },
  standard: {
    rowPaddingVertical: 8,
    rowGap: 4,
    rowMarginVertical: 2,
    statusRailInset: 8,
    firstLineMinHeight: 20,
  },
  comfortable: {
    rowPaddingVertical: 11,
    rowGap: 6,
    rowMarginVertical: 3,
    statusRailInset: 10,
    firstLineMinHeight: 22,
  },
};

const INDENTATION_TOKENS: Record<
  SidebarIndentation,
  Pick<
    SidebarDensityMetrics,
    "rowPaddingLeft" | "rowPaddingRight" | "sectionRowsPaddingHorizontal" | "titleGap" | "metaGap"
  >
> = {
  compact: {
    rowPaddingLeft: 8,
    rowPaddingRight: 6,
    sectionRowsPaddingHorizontal: 0,
    titleGap: 4,
    metaGap: 4,
  },
  standard: {
    rowPaddingLeft: 12,
    rowPaddingRight: 8,
    sectionRowsPaddingHorizontal: 2,
    titleGap: 6,
    metaGap: 6,
  },
  wide: {
    rowPaddingLeft: 18,
    rowPaddingRight: 10,
    sectionRowsPaddingHorizontal: 6,
    titleGap: 8,
    metaGap: 6,
  },
};

export function resolveSidebarDensityMetrics(
  textSize: SidebarTextSize = "standard",
  rowHeight: SidebarRowHeight = "standard",
  indentation: SidebarIndentation = "standard",
): SidebarDensityMetrics {
  return {
    textSize,
    rowHeight,
    indentation,
    ...TEXT_SIZE_TOKENS[textSize],
    ...ROW_HEIGHT_TOKENS[rowHeight],
    ...INDENTATION_TOKENS[indentation],
  };
}

export const FIELD_PLACEMENT_TO_CUSTOM_FIELD: Readonly<
  Partial<Record<SidebarFieldPlacementKey, keyof SidebarCustomFields>>
> = Object.freeze({
  projectBranch: "showProjectBranch",
  guardSetup: "showSetupStatus",
  labels: "showLabels",
  linkedIssues: "showLinkedIssues",
  ports: "showPorts",
  modelAndMode: "showModelAndMode",
  diffStat: "showDiffStat",
  backgroundWork: "showBackgroundWork",
  note: "showNote",
  resultSummary: "showResultSummary",
});

export const CUSTOM_FIELD_TO_FIELD_PLACEMENT: Readonly<
  Partial<Record<keyof SidebarCustomFields, SidebarFieldPlacementKey>>
> = Object.freeze(
  Object.fromEntries(
    Object.entries(FIELD_PLACEMENT_TO_CUSTOM_FIELD).map(([placementKey, customKey]) => [
      customKey,
      placementKey as SidebarFieldPlacementKey,
    ]),
  ) as Partial<Record<keyof SidebarCustomFields, SidebarFieldPlacementKey>>,
);

export type EffectiveSidebarFieldPlacements = Record<
  SidebarFieldPlacementKey,
  SidebarFieldPlacement
>;

export function resolveEffectiveFieldPlacements(
  densityMode: SidebarDensityMode,
  fieldPlacements?: Partial<SidebarFieldPlacements> | null,
  customFields?: Partial<SidebarCustomFields> | null,
): EffectiveSidebarFieldPlacements {
  if (densityMode === "compact") {
    return {
      projectBranch: "hidden",
      host: "line3",
      owner: "line3",
      urgency: "line3",
      guardSetup: "hidden",
      labels: "hidden",
      prLinks: "line3",
      linkedIssues: "hidden",
      ports: "hidden",
      modelAndMode: "hidden",
      diffStat: "hidden",
      backgroundWork: "hidden",
      note: "hidden",
      resultSummary: "hidden",
    };
  }

  if (densityMode === "standard") {
    return { ...DEFAULT_SIDEBAR_FIELD_PLACEMENTS };
  }

  const mergedPlacements: SidebarFieldPlacements = {
    ...DEFAULT_SIDEBAR_FIELD_PLACEMENTS,
    ...fieldPlacements,
  };
  const mergedCustom: SidebarCustomFields = {
    ...DEFAULT_SIDEBAR_CUSTOM_FIELDS,
    ...customFields,
  };

  const resolveDefaultVisible = (
    key: SidebarFieldPlacementKey,
    showFlag: boolean,
  ): SidebarFieldPlacement => {
    if (!showFlag) return "hidden";
    return mergedPlacements[key];
  };

  const resolveDefaultHidden = (
    key: SidebarFieldPlacementKey,
    showFlag: boolean,
  ): SidebarFieldPlacement => {
    if (mergedPlacements[key] !== "hidden") {
      return mergedPlacements[key];
    }
    return showFlag ? "line3" : "hidden";
  };

  return {
    projectBranch: resolveDefaultVisible("projectBranch", mergedCustom.showProjectBranch),
    host: mergedPlacements.host,
    owner: mergedPlacements.owner,
    urgency: mergedPlacements.urgency,
    guardSetup: resolveDefaultVisible("guardSetup", mergedCustom.showSetupStatus),
    labels: resolveDefaultVisible("labels", mergedCustom.showLabels),
    prLinks: mergedPlacements.prLinks,
    linkedIssues: resolveDefaultVisible("linkedIssues", mergedCustom.showLinkedIssues),
    ports: resolveDefaultVisible("ports", mergedCustom.showPorts),
    modelAndMode: resolveDefaultHidden("modelAndMode", mergedCustom.showModelAndMode),
    diffStat: resolveDefaultHidden("diffStat", mergedCustom.showDiffStat),
    backgroundWork: resolveDefaultHidden("backgroundWork", mergedCustom.showBackgroundWork),
    note: resolveDefaultHidden("note", mergedCustom.showNote),
    resultSummary: resolveDefaultHidden("resultSummary", mergedCustom.showResultSummary),
  };
}
