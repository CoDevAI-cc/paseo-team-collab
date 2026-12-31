import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contributeServer from "../index.server.js";
import { SavedViewsStore } from "../server/saved-views-store.js";
import * as Contracts from "../shared/contracts.js";
import {
  DEFAULT_SIDEBAR_CUSTOM_FIELDS,
  DEFAULT_SIDEBAR_FIELD_PLACEMENTS,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  parseWorkspaceColorMetadata,
  parseWorkspaceIconMetadata,
  parseWorkspaceNoteMetadata,
  sanitizeWorkspaceColorInput,
  sanitizeWorkspaceIconInput,
  sanitizeWorkspaceNoteInput,
  SavedSidebarViewSchema,
  sidebarDevicePreferencesSettings,
  TEAM_COLLAB_COLOR_META_KEY,
  TEAM_COLLAB_ICON_META_KEY,
  TEAM_COLLAB_NOTE_META_KEY,
  WORKSPACE_ICON_NAMES,
  teamCollabSidebarSavedViewsSetRpc,
  teamCollabSidebarSnapshotRpc,
  teamCollabTriageSnapshotRpc,
  type SavedSidebarView,
  type SidebarFacetFilters,
  type TeamCollabSettings,
} from "../shared/contracts.js";
import {
  buildLabelFacetGroups,
  computeFacetCounts,
  extractLabelGroup,
  filterDisplayWorkspaceLabels,
  getVisibleSavedViews,
  isEmptyFacetFilters,
  matchesFacetFilters,
  mergeSavedViewsAcrossHosts,
  pruneSavedViewsToLimit,
  resolveEffectiveFieldPlacements,
  resolveEffectiveRowFields,
  resolveSidebarDensityMetrics,
} from "../shared/faceted-filters.js";
import {
  groupSidebarItems,
  makeWorkspaceKey,
  matchesSidebarSearch,
  type SidebarWorkspaceItem,
} from "../shared/sidebar-model.js";

function makeItem(
  overrides: Partial<SidebarWorkspaceItem> & { hostId?: string; workspaceId: string },
): SidebarWorkspaceItem {
  const hostId = overrides.hostId ?? "m4";
  const workspaceId = overrides.workspaceId;
  return {
    key: overrides.key ?? makeWorkspaceKey(hostId, workspaceId),
    hostId,
    workspaceId,
    hostName: overrides.hostName ?? hostId,
    teamCollabEnabledOnHost: overrides.teamCollabEnabledOnHost ?? true,
    title: overrides.title ?? workspaceId,
    projectId: overrides.projectId !== undefined ? overrides.projectId : "proj_paseo",
    projectName: overrides.projectName !== undefined ? overrides.projectName : "Paseo",
    branch: overrides.branch !== undefined ? overrides.branch : "feat/organizer",
    cwd: overrides.cwd !== undefined ? overrides.cwd : `/worktrees/${workspaceId}`,
    isWorktree: overrides.isWorktree ?? true,
    gitDirty: overrides.gitDirty ?? false,
    gitAhead: overrides.gitAhead ?? 0,
    gitBehind: overrides.gitBehind ?? 0,
    owner: overrides.owner !== undefined ? overrides.owner : null,
    guard: overrides.guard ?? null,
    usage: overrides.usage ?? null,
    triage: overrides.triage ?? null,
    agentStatus: overrides.agentStatus ?? "idle",
    runningAgentCount: overrides.runningAgentCount ?? 0,
    agentLabel: overrides.agentLabel ?? null,
    modelLabel: overrides.modelLabel ?? null,
    thinkingLabel: overrides.thinkingLabel ?? null,
    labels: overrides.labels ?? [],
    createdAtMs: overrides.createdAtMs ?? 1_700_000_000_000,
    lastActivityAtMs: overrides.lastActivityAtMs ?? 1_700_000_000_000,
    pinned: overrides.pinned ?? false,
    projectKind: overrides.projectKind,
    gitStateKnown: overrides.gitStateKnown,
    diffStat: overrides.diffStat,
    changeRequest: overrides.changeRequest,
    linkedIssues: overrides.linkedIssues,
    servicePorts: overrides.servicePorts,
    setupStatus: overrides.setupStatus,
    backgroundWorkCount: overrides.backgroundWorkCount,
    currentModeId: overrides.currentModeId,
    todoProgress: overrides.todoProgress,
    runStartedAtMs: overrides.runStartedAtMs,
    note: overrides.note,
    handoffStatus: overrides.handoffStatus,
    openAnnotationCount: overrides.openAnnotationCount,
    openActionRequiredCount: overrides.openActionRequiredCount,
    pendingTeam: overrides.pendingTeam,
    botAttribution: overrides.botAttribution,
  };
}

const EMPTY_FILTERS: SidebarFacetFilters = {
  statuses: [],
  hostIds: [],
  projectKeys: [],
  labels: [],
  prStates: [],
  botIds: [],
};

describe("shared/faceted-filters, settings/contracts extensions & SavedViewsStore integration", () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-facets-"));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("keeps shared/contracts pure (zero transform, catch, or preprocess), keeps shared/settings free of transform/preprocess, and validates device settings & note metadata", () => {
    const contractsSource = fs.readFileSync(
      new URL("../shared/contracts.ts", import.meta.url),
      "utf8",
    );
    const settingsSource = fs.readFileSync(
      new URL("../shared/settings.ts", import.meta.url),
      "utf8",
    );
    expect(
      /\.(?:transform|catch|preprocess)\s*\(/.test(contractsSource),
      "Impure Zod in contracts.ts",
    ).toBe(false);
    expect(
      /\.(?:transform|preprocess)\s*\(/.test(settingsSource),
      "Impure transform/preprocess Zod in settings.ts",
    ).toBe(false);

    expect(Contracts.teamCollabSidebarSavedViewsSetRpc.name).toBe(
      "team_collab.sidebar.saved_views.set.request",
    );

    // Device preferences preserve all legacy fields + new density/customFields/labelLimit/stickyHeaders
    expect(sidebarDevicePreferencesSettings.id).toBe("sidebar-device-prefs");
    expect(sidebarDevicePreferencesSettings.scope).toBe("device");
    expect(sidebarDevicePreferencesSettings.version).toBe(1);
    const defaultDevicePrefs = sidebarDevicePreferencesSettings.schema.parse({});
    expect(defaultDevicePrefs).toMatchObject({
      groupBy: "owner",
      sortBy: "recent",
      titleLines: 1,
      pinnedKeys: [],
      collapsedGroups: [],
      stickyHeaders: true,
      useBracketHistoryShortcuts: false,
      densityMode: "standard",
      densityModeUserSet: false,
      labelLimit: "2",
      customFields: DEFAULT_SIDEBAR_CUSTOM_FIELDS,
    });

    // Workspace note metadata parsing & 280 code-point truncation (safe on surrogate-pair emojis)
    expect(parseWorkspaceNoteMetadata(null)).toBeNull();
    expect(parseWorkspaceNoteMetadata({ [TEAM_COLLAB_NOTE_META_KEY]: "   " })).toBeNull();
    expect(
      parseWorkspaceNoteMetadata({
        [TEAM_COLLAB_NOTE_META_KEY]: "  等待上游鉴权接口联调  ",
      }),
    ).toBe("等待上游鉴权接口联调");

    const emoji285 = "🚀".repeat(285);
    const truncated = sanitizeWorkspaceNoteInput(emoji285);
    expect(truncated).not.toBeNull();
    expect(Array.from(truncated!).length).toBe(280);

    // Workspace icon & color metadata sanitization and parsing
    expect(WORKSPACE_ICON_NAMES.length).toBeGreaterThanOrEqual(12);
    expect(sanitizeWorkspaceIconInput("  Rocket  ")).toBe("Rocket");
    expect(sanitizeWorkspaceIconInput("invalid-icon")).toBeNull();
    expect(sanitizeWorkspaceIconInput("")).toBeNull();
    expect(parseWorkspaceIconMetadata(null)).toBeNull();
    expect(parseWorkspaceIconMetadata({ [TEAM_COLLAB_ICON_META_KEY]: "Code2" })).toBe("Code2");
    expect(parseWorkspaceIconMetadata({ [TEAM_COLLAB_ICON_META_KEY]: "123Bad" })).toBeNull();

    expect(sanitizeWorkspaceColorInput("  SKY ")).toBe("sky");
    expect(sanitizeWorkspaceColorInput("neon-pink")).toBeNull();
    expect(parseWorkspaceColorMetadata(null)).toBeNull();
    expect(parseWorkspaceColorMetadata({ [TEAM_COLLAB_COLOR_META_KEY]: "Emerald" })).toBe(
      "emerald",
    );
    expect(parseWorkspaceColorMetadata({ [TEAM_COLLAB_COLOR_META_KEY]: "unknown" })).toBeNull();
  });

  it("extracts leading Emoji and prefix:value label groups and evaluates 5-dimension faceted filters + cross-dimension counts", () => {
    expect(extractLabelGroup("🔥 hotfix")).toBe("🔥");
    expect(extractLabelGroup("🇺🇸 prod")).toBe("🇺🇸");
    expect(extractLabelGroup("🛠️ infra")).toBe("🛠️");
    expect(extractLabelGroup("team:fe")).toBe("team");
    expect(extractLabelGroup("  env : staging ")).toBe("env");
    expect(extractLabelGroup("urgent")).toBe("");
    expect(extractLabelGroup(":orphan")).toBe("");
    expect(extractLabelGroup("team:")).toBe("");

    const grouped = buildLabelFacetGroups(["team:fe", "team:be", "🔥 p0", "urgent"]);
    expect(grouped).toEqual({
      groups: [
        { group: "team", labels: ["team:be", "team:fe"] },
        { group: "🔥", labels: ["🔥 p0"] },
      ],
      ungrouped: ["urgent"],
    });

    const items: SidebarWorkspaceItem[] = [
      makeItem({
        hostId: "m4",
        workspaceId: "ws_1",
        projectName: "Paseo",
        agentStatus: "running",
        runningAgentCount: 1,
        labels: ["team:fe", "🔥 p0"],
        changeRequest: {
          forgeKind: "gitea",
          number: 45,
          url: "http://gitea.local:3000/acme/paseo/pulls/45",
          title: "FE organizer",
          state: "open",
          checksStatus: "failure",
          reviewDecision: null,
          hasConflict: true,
          isAuthoritative: true,
        },
      }),
      makeItem({
        hostId: "m4",
        workspaceId: "ws_2",
        projectName: "Paseo",
        agentStatus: "idle",
        labels: ["team:be"],
        changeRequest: {
          forgeKind: "gitea",
          number: 46,
          url: "http://gitea.local:3000/acme/paseo/pulls/46",
          title: "BE store",
          state: "merged",
          checksStatus: "success",
          reviewDecision: "approved",
          hasConflict: false,
          isAuthoritative: true,
        },
      }),
      makeItem({
        hostId: "nuc1",
        workspaceId: "ws_3",
        projectName: "Gateway",
        agentStatus: "needs_input",
        labels: ["urgent"],
        changeRequest: {
          forgeKind: "github",
          number: 90,
          url: "https://github.com/acme/gateway/pull/90",
          title: "WIP",
          state: "draft",
          checksStatus: "pending",
          reviewDecision: null,
          hasConflict: false,
          isAuthoritative: true,
        },
      }),
      makeItem({
        hostId: "nuc2",
        workspaceId: "ws_4",
        projectName: "Gateway",
        agentStatus: "error",
        labels: ["team:fe"],
        changeRequest: null,
      }),
    ];

    expect(isEmptyFacetFilters(EMPTY_FILTERS)).toBe(true);
    expect(isEmptyFacetFilters({ ...EMPTY_FILTERS, hostIds: ["m4"] })).toBe(false);

    // Group label token "team" matches ws_1, ws_2, ws_4; exact token "=team:fe" matches only ws_1, ws_4
    expect(
      items
        .filter((i) => matchesFacetFilters(i, { ...EMPTY_FILTERS, labels: ["team"] }))
        .map((i) => i.workspaceId),
    ).toEqual(["ws_1", "ws_2", "ws_4"]);
    expect(
      items
        .filter((i) => matchesFacetFilters(i, { ...EMPTY_FILTERS, labels: ["=team:fe"] }))
        .map((i) => i.workspaceId),
    ).toEqual(["ws_1", "ws_4"]);

    // Active Host = m4 + PR = open -> matches only ws_1
    const activeFilters: SidebarFacetFilters = {
      statuses: [],
      hostIds: ["m4"],
      projectKeys: [],
      labels: [],
      prStates: ["open"],
      botIds: [],
    };
    expect(
      items.filter((i) => matchesFacetFilters(i, activeFilters)).map((i) => i.workspaceId),
    ).toEqual(["ws_1"]);

    // Cross-dimension counts:
    // - Within prStates (holding hostIds = ["m4"]): open=1 (ws_1), conflict=1 (ws_1), failing_ci=1 (ws_1), merged=1 (ws_2), draft=0, none=0
    // - Within hostIds (holding prStates = ["open"]): m4=1 (ws_1), nuc1=0 (ws_3 is draft), nuc2=0 (ws_4 has no PR)
    const counts = computeFacetCounts(items, activeFilters, {
      hostIds: ["m4", "nuc1", "nuc2"],
      projectKeys: ["Paseo", "Gateway"],
      labels: ["team", "=team:fe", "=team:be", "🔥", "=urgent"],
    });

    expect(counts.prStates).toEqual({
      open: 1,
      draft: 0,
      merged: 1,
      conflict: 1,
      failing_ci: 1,
      none: 0,
    });
    expect(counts.hostIds).toEqual({
      m4: 1,
      nuc1: 0,
      nuc2: 0,
    });
    expect(counts.labels).toEqual({
      team: 1,
      "=team:fe": 1,
      "=team:be": 0,
      "🔥": 1,
      "=urgent": 0,
    });
  });

  it("aligns status facet matching and counts with the 5-bucket status model including unread", () => {
    const baseTriage = {
      permissionCount: 0,
      questionCount: 0,
      errorCount: 0,
      liveIssueCount: 0,
      unreadCount: 0,
      delegatedRunningCount: 0,
      totalActionableCount: 0,
      topUrgencyBadge: null,
      cacheWarmth: null,
      handoff: null,
      budgetStatus: null,
    };

    const items: SidebarWorkspaceItem[] = [
      makeItem({
        workspaceId: "ws_perm",
        agentStatus: "waiting_permission",
        triage: { ...baseTriage, permissionCount: 1, totalActionableCount: 1 },
      }),
      makeItem({
        workspaceId: "ws_q_running",
        agentStatus: "running",
        runningAgentCount: 1,
        triage: { ...baseTriage, questionCount: 1, runningCount: 1, totalActionableCount: 1 },
      }),
      makeItem({
        workspaceId: "ws_unread",
        agentStatus: "idle",
        triage: { ...baseTriage, unreadCount: 1, totalActionableCount: 1 },
      }),
      makeItem({
        workspaceId: "ws_running",
        agentStatus: "running",
        runningAgentCount: 1,
      }),
      makeItem({
        workspaceId: "ws_changes",
        agentStatus: "idle",
        handoffStatus: "changes_requested",
      }),
      makeItem({
        workspaceId: "ws_idle",
        agentStatus: "idle",
      }),
    ];

    expect(
      items
        .filter((i) =>
          matchesFacetFilters(i, { ...EMPTY_FILTERS, statuses: ["waiting_permission"] }),
        )
        .map((i) => i.workspaceId),
    ).toEqual(["ws_perm"]);
    expect(
      items
        .filter((i) => matchesFacetFilters(i, { ...EMPTY_FILTERS, statuses: ["needs_input"] }))
        .map((i) => i.workspaceId),
    ).toEqual(["ws_q_running"]);
    expect(
      items
        .filter((i) => matchesFacetFilters(i, { ...EMPTY_FILTERS, statuses: ["running"] }))
        .map((i) => i.workspaceId),
    ).toEqual(["ws_running"]);
    expect(
      items
        .filter((i) => matchesFacetFilters(i, { ...EMPTY_FILTERS, statuses: ["unread"] }))
        .map((i) => i.workspaceId),
    ).toEqual(["ws_unread"]);
    expect(
      items
        .filter((i) => matchesFacetFilters(i, { ...EMPTY_FILTERS, statuses: ["error"] }))
        .map((i) => i.workspaceId),
    ).toEqual(["ws_changes"]);
    expect(
      items
        .filter((i) => matchesFacetFilters(i, { ...EMPTY_FILTERS, statuses: ["idle"] }))
        .map((i) => i.workspaceId),
    ).toEqual(["ws_idle"]);

    const counts = computeFacetCounts(items, EMPTY_FILTERS);
    expect(counts.statuses).toEqual({
      waiting_permission: 1,
      needs_input: 1,
      error: 1,
      unread: 1,
      running: 1,
      attention: 4,
      idle: 1,
    });

    // Historical SavedSidebarView containing only needs_input parses without migration
    const legacyParsed = SavedSidebarViewSchema.parse({
      id: "v_legacy",
      name: "Legacy Needs Input",
      facets: { statuses: ["needs_input"] },
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(legacyParsed.facets.statuses).toEqual(["needs_input"]);
  });

  it("groups sidebar items by host and pr state, searches notes and #PR/#Issue tokens, and resolves Compact / Standard / Custom row fields", () => {
    const items: SidebarWorkspaceItem[] = [
      makeItem({
        hostId: "nuc1",
        hostName: "NUC-1 Linux",
        workspaceId: "ws_merged",
        note: "等待上游鉴权接口联调",
        changeRequest: {
          forgeKind: "gitea",
          number: 45,
          url: "http://gitea.local:3000/acme/auth/pulls/45",
          title: "Auth",
          state: "merged",
          checksStatus: "success",
          reviewDecision: "approved",
          hasConflict: false,
          isAuthoritative: true,
        },
        linkedIssues: [
          {
            kind: "issue",
            number: 128,
            label: "#128",
            url: "http://gitea.local:3000/acme/auth/issues/128",
          },
        ],
      }),
      makeItem({
        hostId: "m4",
        hostName: "Mac M4",
        workspaceId: "ws_open",
        agentStatus: "running",
        runningAgentCount: 1,
        changeRequest: {
          forgeKind: "github",
          number: 77,
          url: "https://github.com/octo/paseo/pull/77",
          title: "Sidebar",
          state: "open",
          checksStatus: "pending",
          reviewDecision: null,
          hasConflict: false,
          isAuthoritative: true,
        },
      }),
      makeItem({
        hostId: "m4",
        hostName: "Mac M4",
        workspaceId: "ws_none",
        changeRequest: null,
      }),
    ];

    // Search matches workspace note AND #45, #128, owner/repo#45
    expect(matchesSidebarSearch(items[0], "鉴权接口")).toBe(true);
    expect(matchesSidebarSearch(items[0], "#45")).toBe(true);
    expect(matchesSidebarSearch(items[0], "#128")).toBe(true);
    expect(matchesSidebarSearch(items[0], "acme/auth#45")).toBe(true);
    expect(matchesSidebarSearch(items[0], "#999")).toBe(false);

    // groupBy === "host"
    const hostGroups = groupSidebarItems({
      items,
      groupBy: "host",
      sortBy: "recent",
      actingMemberId: null,
    });
    expect(
      hostGroups.map((g) => ({ id: g.id, kind: g.kind, title: g.title, count: g.items.length })),
    ).toEqual([
      { id: "host:m4", kind: "host", title: "Mac M4", count: 2 },
      { id: "host:nuc1", kind: "host", title: "NUC-1 Linux", count: 1 },
    ]);

    // groupBy === "pr" preserves exact bucket order: Open PRs -> Draft PRs -> Merged PRs -> Closed PRs -> No PR
    const prGroups = groupSidebarItems({
      items,
      groupBy: "pr",
      sortBy: "recent",
      actingMemberId: null,
    });
    expect(prGroups.map((g) => ({ id: g.id, kind: g.kind, title: g.title }))).toEqual([
      { id: "pr:open", kind: "pr", title: "Open PRs" },
      { id: "pr:merged", kind: "pr", title: "Merged PRs" },
      { id: "pr:none", kind: "pr", title: "No PR" },
    ]);

    // Density field matrices
    const compact = resolveEffectiveRowFields("compact", DEFAULT_SIDEBAR_CUSTOM_FIELDS, "2");
    expect(compact.showHost).toBe(true);
    expect(compact.showOwner).toBe(true);
    expect(compact.showTopUrgency).toBe(true);
    expect(compact.showPrBadge).toBe(true);
    expect(compact.showProgressAndElapsed).toBe(false);
    expect(compact.showPorts).toBe(false);
    expect(compact.showLabels).toBe(false);
    expect(compact.maxVisibleLabels).toBe(0);
    expect(compact.showDiffStat).toBe(false);
    expect(compact.showBackgroundWork).toBe(false);

    const standard = resolveEffectiveRowFields("standard", DEFAULT_SIDEBAR_CUSTOM_FIELDS, "3");
    expect(standard.showProgressAndElapsed).toBe(true);
    expect(standard.showPrConflict).toBe(true);
    expect(standard.showPorts).toBe(true);
    expect(standard.showSetupStatus).toBe(true);
    expect(standard.showLabels).toBe(true);
    expect(standard.maxVisibleLabels).toBe(3);
    expect(standard.showDiffStat).toBe(false);
    expect(standard.showBackgroundWork).toBe(false);
    expect(standard.showNote).toBe(false);

    const custom = resolveEffectiveRowFields(
      "custom",
      {
        ...DEFAULT_SIDEBAR_CUSTOM_FIELDS,
        showDiffStat: true,
        showBackgroundWork: true,
        showNote: true,
      },
      "all",
    );
    expect(custom.showDiffStat).toBe(true);
    expect(custom.showBackgroundWork).toBe(true);
    expect(custom.showNote).toBe(true);
    expect(custom.maxVisibleLabels).toBe(Number.POSITIVE_INFINITY);
  });

  it("merges SavedSidebarViews across hosts by LWW, persists atomically at 0600, prunes oldest tombstones past 50, and wires into index.server.ts", async () => {
    const dataDir = path.join(tempRoot, "plugin-data", "team-collab");
    const store = new SavedViewsStore({ dataDir });

    const v1Old: SavedSidebarView = SavedSidebarViewSchema.parse({
      id: "view_m4_pr",
      name: "m4 Old Title",
      query: "",
      facets: { ...EMPTY_FILTERS, hostIds: ["m4"] },
      updatedAt: "2026-11-28T10:00:00.000Z",
    });
    const v1New: SavedSidebarView = SavedSidebarViewSchema.parse({
      id: "view_m4_pr",
      name: "m4 待审 PR",
      query: "#45",
      facets: { ...EMPTY_FILTERS, hostIds: ["m4"], prStates: ["open"] },
      updatedAt: "2026-11-28T11:00:00.000Z",
    });
    const vDeleted: SavedSidebarView = SavedSidebarViewSchema.parse({
      id: "view_deleted",
      name: "Deleted",
      query: "",
      facets: EMPTY_FILTERS,
      updatedAt: "2026-11-28T10:30:00.000Z",
      deletedAt: "2026-11-28T10:30:00.000Z",
    });

    const mergedAcrossHosts = mergeSavedViewsAcrossHosts([[v1Old], [v1New, vDeleted]]);
    expect(mergedAcrossHosts.find((v) => v.id === "view_m4_pr")?.name).toBe("m4 待审 PR");
    // Tombstone is preserved for sync, filtered out for visible UI list
    expect(mergedAcrossHosts.some((v) => v.id === "view_deleted")).toBe(true);
    expect(getVisibleSavedViews(mergedAcrossHosts).map((v) => v.id)).toEqual(["view_m4_pr"]);

    // Regression [HIGH #2]: deleting "z-temp" when 45 active + 10 older tombstones exist
    // preserves "z-temp"'s newest tombstone instead of dropping it alphabetically past index 50!
    const active45: SavedSidebarView[] = Array.from({ length: 45 }, (_, idx) => ({
      id: `a_${String(idx).padStart(2, "0")}`,
      name: `Active ${idx}`,
      query: "",
      facets: EMPTY_FILTERS,
      updatedAt: "2026-11-28T09:00:00.000Z",
    }));
    const oldTombs10: SavedSidebarView[] = Array.from({ length: 10 }, (_, idx) => ({
      id: `b_tomb_${String(idx).padStart(2, "0")}`,
      name: `Old Tomb ${idx}`,
      query: "",
      facets: EMPTY_FILTERS,
      updatedAt: new Date(Date.parse("2026-11-20T00:00:00.000Z") + idx * 1000).toISOString(),
      deletedAt: new Date(Date.parse("2026-11-20T00:00:00.000Z") + idx * 1000).toISOString(),
    }));
    const zTempNewTombstone: SavedSidebarView = {
      id: "z-temp",
      name: "Z Temp Deleted",
      query: "",
      facets: EMPTY_FILTERS,
      updatedAt: "2026-11-28T12:00:00.000Z",
      deletedAt: "2026-11-28T12:00:00.000Z",
    };
    const pruned50 = pruneSavedViewsToLimit(
      mergeSavedViewsAcrossHosts([active45, oldTombs10, [zTempNewTombstone]]),
      50,
    );
    expect(pruned50).toHaveLength(50);
    expect(getVisibleSavedViews(pruned50)).toHaveLength(45);
    expect(pruned50.some((v) => v.id === "z-temp" && Boolean(v.deletedAt))).toBe(true);
    expect(pruned50.some((v) => v.id === "b_tomb_00")).toBe(false);

    store.save([v1New, vDeleted]);
    const fileStat = fs.statSync(store.filePath);
    if (process.platform !== "win32") {
      expect(fileStat.mode & 0o777).toBe(0o600);
    }

    // Attempting to save stale v1Old does NOT overwrite newer v1New
    const afterStaleWrite = store.save([v1Old]);
    expect(afterStaleWrite.find((v) => v.id === "view_m4_pr")?.name).toBe("m4 待审 PR");

    // Bounding at 50 entries prunes oldest tombstones first before touching active views
    const manyTombstones: SavedSidebarView[] = Array.from({ length: 15 }, (_, idx) => ({
      id: `tomb_${idx}`,
      name: `Tomb ${idx}`,
      query: "",
      facets: EMPTY_FILTERS,
      updatedAt: new Date(Date.parse("2026-11-20T00:00:00.000Z") + idx * 1000).toISOString(),
      deletedAt: new Date(Date.parse("2026-11-20T00:00:00.000Z") + idx * 1000).toISOString(),
    }));
    const manyActive: SavedSidebarView[] = Array.from({ length: 40 }, (_, idx) => ({
      id: `active_${idx}`,
      name: `Active ${idx}`,
      query: "",
      facets: EMPTY_FILTERS,
      updatedAt: new Date(Date.parse("2026-11-25T00:00:00.000Z") + idx * 1000).toISOString(),
    }));
    store.save(manyTombstones);
    const bounded = store.save(manyActive);
    expect(bounded.length).toBe(50);
    // All 41 active views (v1New + 40 manyActive) survive; oldest tombstones were pruned!
    expect(getVisibleSavedViews(bounded).length).toBe(41);
    expect(bounded.some((v) => v.id === "tomb_0")).toBe(false);

    // Legacy saved-views.json missing facets.botIds upgrades cleanly to [] and survives cached reads
    const legacyStore = new SavedViewsStore({ dataDir: path.join(tempRoot, "legacy-views") });
    fs.mkdirSync(legacyStore.dataDir, { recursive: true });
    fs.writeFileSync(
      legacyStore.filePath,
      JSON.stringify({
        version: 1,
        views: [
          {
            id: "legacy_no_bot_ids",
            name: "Legacy View",
            query: "",
            facets: {
              statuses: ["running"],
              hostIds: ["m4"],
              projectKeys: [],
              labels: [],
              prStates: [],
            },
            updatedAt: "2026-11-28T08:00:00.000Z",
          },
        ],
      }),
      "utf8",
    );
    const firstRead = legacyStore.list();
    const cachedRead = legacyStore.list();
    expect(firstRead[0]?.facets.botIds).toEqual([]);
    expect(cachedRead[0]?.facets.botIds).toEqual([]);

    // Server integration: index.server.ts attaches fresh labelColors + savedViews even on 5s snapshot cache hit,
    // exposes activeTurnStartedAt in triage snapshot, and does NOT register device settings on server!
    const registeredSettingsIds: string[] = [];
    const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const currentSettings: TeamCollabSettings = { ...DEFAULT_TEAM_COLLAB_SETTINGS };

    const fakeServer = {
      registerSettings: (def: { id: string }) => {
        registeredSettingsIds.push(def.id);
        return {
          read: async () => ({
            status: "ready" as const,
            revision: "rev_1",
            values: currentSettings,
          }),
          subscribe: () => () => {},
        };
      },
      handle: (
        contract: { name: string },
        handler: (input: unknown, ctx: unknown) => Promise<unknown>,
      ) => {
        rpcHandlers.set(contract.name, handler);
      },
      addHook: () => () => {},
    } as unknown as PluginServerContext;

    const customPaseoHome = path.join(tempRoot, "custom-home");
    fs.mkdirSync(path.join(customPaseoHome, "projects"), { recursive: true });
    fs.writeFileSync(
      path.join(customPaseoHome, "projects", "workspace-labels.json"),
      JSON.stringify([{ name: "WT", color: "emerald" }]),
      "utf8",
    );

    const serverDataDir = path.join(tempRoot, "srv-data");
    const cleanup = contributeServer(fakeServer, {
      dataDir: serverDataDir,
      paseoHome: customPaseoHome,
      hostDiscovery: {
        homeDir: path.join(tempRoot, "empty-home"),
        hostTeaConfigPaths: [],
      },
    });

    // Device-scoped settings must NEVER be passed to server.registerSettings
    expect(registeredSettingsIds).toEqual([
      "team-collab",
      "groups",
      "appearance",
      "team-bots",
      "team-mcp-registry",
    ]);

    const fakePaseo = {
      hosts: {
        list: async () => ({ self: { serverId: "m4" }, hosts: [] }),
      },
      workspaces: {
        list: async () => ({ entries: [] }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag_running",
                workspaceId: "ws_1",
                provider: "claude",
                model: "claude-sonnet-4-5",
                status: "running",
                title: "Implement organizer",
                activeTurn: {
                  id: "turn_9",
                  startedAt: "2026-11-28T11:56:00.000Z",
                },
                lastActivityAt: "2026-11-28T11:59:00.000Z",
              },
            },
          ],
        }),
      },
    };

    const callRpc = async <TOut>(
      contract: {
        name: string;
        input: { parse: (v: unknown) => unknown };
        output: { parse: (v: unknown) => TOut };
      },
      rawInput: unknown,
    ): Promise<TOut> => {
      const handler = rpcHandlers.get(contract.name);
      expect(handler).toBeTypeOf("function");
      const parsedIn = contract.input.parse(rawInput);
      const rawOut = await handler!(parsedIn, { paseo: fakePaseo });
      return contract.output.parse(rawOut);
    };

    const snap1 = await callRpc(teamCollabSidebarSnapshotRpc, undefined);
    expect(snap1.labelColors).toEqual([{ name: "WT", color: "emerald" }]);
    expect(snap1.savedViews).toEqual([]);

    // Mutate saved views and label colors within the 5s snapshot cache window -> snap2 still reflects both immediately!
    const setRes = await callRpc(teamCollabSidebarSavedViewsSetRpc, { views: [v1New] });
    expect(setRes.savedViews).toHaveLength(1);

    const futureDate = new Date(Date.now() + 5_000);
    fs.writeFileSync(
      path.join(customPaseoHome, "projects", "workspace-labels.json"),
      JSON.stringify([
        { name: "WT", color: "emerald" },
        { name: "urgent", color: "red" },
      ]),
      "utf8",
    );
    fs.utimesSync(
      path.join(customPaseoHome, "projects", "workspace-labels.json"),
      futureDate,
      futureDate,
    );

    const snapCachedHit = await callRpc(teamCollabSidebarSnapshotRpc, undefined);
    expect(snapCachedHit.labelColors).toEqual([
      { name: "WT", color: "emerald" },
      { name: "urgent", color: "red" },
    ]);
    expect(snapCachedHit.savedViews.map((v) => v.id)).toEqual(["view_m4_pr"]);

    // Triage snapshot emits activeTurnStartedAt
    const triageSnap = await callRpc(teamCollabTriageSnapshotRpc, { includeIdle: true });
    expect(triageSnap.items[0]?.activeTurnStartedAt).toBe("2026-11-28T11:56:00.000Z");

    if (typeof cleanup === "function") {
      await cleanup();
    }
  });

  it("filters out native @<owner> labels case-insensitively in filterDisplayWorkspaceLabels", () => {
    expect(filterDisplayWorkspaceLabels(["@jerry", "WT", " @Jerry ", "backend"], "jerry")).toEqual([
      "WT",
      "backend",
    ]);
    expect(filterDisplayWorkspaceLabels(["@JERRY", "@alice", "WT"], "Jerry")).toEqual([
      "@alice",
      "WT",
    ]);
    expect(filterDisplayWorkspaceLabels(["@jerry", "WT"], null)).toEqual(["@jerry", "WT"]);
    expect(filterDisplayWorkspaceLabels(["@jerry", "WT"], undefined)).toEqual(["@jerry", "WT"]);
    expect(filterDisplayWorkspaceLabels(["@jerry", "WT"], "   ")).toEqual(["@jerry", "WT"]);
    expect(filterDisplayWorkspaceLabels([], "jerry")).toEqual([]);
  });

  it("computes 3-axis density metrics independently across textSize, rowHeight, and indentation", () => {
    const standard = resolveSidebarDensityMetrics("standard", "standard", "standard");
    expect(standard).toMatchObject({
      titleFontSize: 14,
      rowPaddingVertical: 8,
      rowPaddingLeft: 12,
    });

    const denseLargeWide = resolveSidebarDensityMetrics("large", "compact", "wide");
    expect(denseLargeWide).toMatchObject({
      titleFontSize: 15,
      metaFontSize: 12,
      rowPaddingVertical: 4,
      rowGap: 2,
      rowPaddingLeft: 18,
    });
  });

  it("resolves effective field placements per density mode and custom field overrides", () => {
    expect(resolveEffectiveFieldPlacements("compact")).toEqual({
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
    });

    expect(resolveEffectiveFieldPlacements("standard")).toEqual(DEFAULT_SIDEBAR_FIELD_PLACEMENTS);

    const custom = resolveEffectiveFieldPlacements(
      "custom",
      {
        host: "line2",
        owner: "hidden",
        diffStat: "line2",
      },
      {
        showProjectBranch: false,
        showNote: true,
      },
    );
    expect(custom.projectBranch).toBe("hidden");
    expect(custom.host).toBe("line2");
    expect(custom.owner).toBe("hidden");
    expect(custom.diffStat).toBe("line2");
    expect(custom.note).toBe("line3");
  });

  it("supports 6th botIds facet dimension including multi-bot participants, system-bot, and manual fallback", () => {
    const botA = {
      botId: "bot-a",
      name: "Alpha",
      isInitial: true,
      hasActiveAgent: false,
      hasActiveTask: false,
      activeAtMs: 0,
      firstSeenAtMs: 100,
      lastActivityAtMs: 100,
    };
    const botB = {
      botId: "bot-b",
      name: "Beta",
      isInitial: false,
      hasActiveAgent: true,
      hasActiveTask: false,
      activeAtMs: 200,
      firstSeenAtMs: 150,
      lastActivityAtMs: 200,
    };
    const wsMulti = makeItem({
      workspaceId: "ws_multi",
      hostId: "m4",
      botAttribution: {
        primaryBotId: "bot-b",
        primaryBot: botB,
        otherBots: [botA],
        allBots: [botB, botA],
        isSystemBotFallback: false,
      },
    });
    const wsSys = makeItem({
      workspaceId: "ws_sys",
      hostId: "m4",
      owner: {
        id: "system-bot",
        name: "System Bot",
        email: "bot@acme.dev",
        kind: "bot",
        assignedAt: "2026-12-01T00:00:00.000Z",
      },
      botAttribution: {
        primaryBotId: null,
        primaryBot: null,
        otherBots: [],
        allBots: [],
        isSystemBotFallback: true,
      },
    });
    const wsManual = makeItem({
      workspaceId: "ws_manual",
      hostId: "m4",
      botAttribution: null,
    });
    const all = [wsMulti, wsSys, wsManual];

    expect(
      all
        .filter((i) => matchesFacetFilters(i, { ...EMPTY_FILTERS, botIds: ["bot-a"] }))
        .map((i) => i.workspaceId),
    ).toEqual(["ws_multi"]);
    expect(
      all
        .filter((i) => matchesFacetFilters(i, { ...EMPTY_FILTERS, botIds: ["__system_bot__"] }))
        .map((i) => i.workspaceId),
    ).toEqual(["ws_sys"]);
    expect(
      all
        .filter((i) => matchesFacetFilters(i, { ...EMPTY_FILTERS, botIds: ["__manual__"] }))
        .map((i) => i.workspaceId),
    ).toEqual(["ws_manual"]);

    const counts = computeFacetCounts(all, { ...EMPTY_FILTERS, botIds: ["bot-a"] });
    expect(counts.botIds).toEqual({
      "bot-a": 1,
      "bot-b": 1,
      __system_bot__: 1,
      __manual__: 1,
    });

    const parsedLegacy = SavedSidebarViewSchema.parse({
      id: "v_old",
      name: "Old",
      facets: {
        statuses: [],
        hostIds: [],
        projectKeys: [],
        labels: [],
        prStates: [],
      },
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(parsedLegacy.facets.botIds).toEqual([]);
  });
});
