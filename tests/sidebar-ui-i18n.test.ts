import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
import { messages } from "../client/messages.js";
import {
  getTeamCollabHostEntry,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
} from "../client/host-registry.js";
import {
  assignCrossHostWorkspace,
  setOptimisticCrossHostOwner,
} from "../client/remote-workspaces.js";
import { executeGuardedBatchArchive } from "../client/batch-archive-bar.js";
import { matchesWorkspaceLinkSearch } from "../client/pr-links-screen.js";
import {
  resolveDateRangeFromPreset,
  resolveDayTimestampWindow,
  resolveHourTimestampWindow,
} from "../client/ui-primitives.js";
import {
  getLiveWorkspaceRecord,
  setLiveWorkspaceOwner,
  upsertLiveWorkspace,
} from "../client/workspace-store.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_MIGRATED_TO_META_KEY,
} from "../shared/contracts.js";
import { makeWorkspaceKey, type SidebarWorkspaceItem } from "../shared/sidebar-model.js";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function collectFlatLeafEntries(obj: Record<string, unknown>, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, val] of Object.entries(obj)) {
    const nextPath = prefix ? `${prefix}.${key}` : key;
    if (val && typeof val === "object" && !Array.isArray(val)) {
      for (const [subK, subV] of collectFlatLeafEntries(val as Record<string, unknown>, nextPath)) {
        out.set(subK, subV);
      }
    } else {
      out.set(nextPath, String(val));
    }
  }
  return out;
}

function findMaxNestedPressableDepth(source: string): number {
  let idx = 0;
  let depth = 0;
  let maxDepth = 0;

  while (idx < source.length) {
    const nextClose = source.indexOf("</Pressable>", idx);
    const nextOpen = source.indexOf("<Pressable", idx);
    if (nextOpen === -1 && nextClose === -1) {
      break;
    }

    if (nextClose !== -1 && (nextOpen === -1 || nextClose < nextOpen)) {
      depth = Math.max(0, depth - 1);
      idx = nextClose + "</Pressable>".length;
      continue;
    }

    // Check word boundary after "<Pressable"
    const afterName = source[nextOpen + "<Pressable".length];
    if (afterName && /[A-Za-z0-9_]/.test(afterName)) {
      idx = nextOpen + "<Pressable".length;
      continue;
    }

    // Scan to closing '>' while respecting '{...}' JSX attribute expressions
    let cursor = nextOpen + "<Pressable".length;
    let braceDepth = 0;
    while (cursor < source.length) {
      const ch = source[cursor];
      if (ch === "{") {
        braceDepth += 1;
      } else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
      } else if (ch === ">" && braceDepth === 0) {
        break;
      }
      cursor += 1;
    }

    const selfClosing = source[cursor - 1] === "/";
    if (!selfClosing) {
      depth += 1;
      if (depth > maxDepth) {
        maxDepth = depth;
      }
    }
    idx = cursor + 1;
  }

  return maxDepth;
}
function extractPlaceholders(template: string): string[] {
  const matches = template.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g);
  return Array.from(new Set(Array.from(matches, (m) => m[1]))).sort();
}

describe("sidebar UI i18n parity, import boundaries & cross-host assignment routing", () => {
  beforeEach(() => {
    resetTeamCollabHostRegistry();
  });

  afterEach(() => {
    resetTeamCollabHostRegistry();
    vi.restoreAllMocks();
  });

  it("maintains 100% key parity and interpolation token parity between zh-CN.json and en.json", () => {
    const zhLeaves = collectFlatLeafEntries(zhCN as Record<string, unknown>);
    const enLeaves = collectFlatLeafEntries(en as Record<string, unknown>);

    const zhKeys = Array.from(zhLeaves.keys()).sort();
    const enKeys = Array.from(enLeaves.keys()).sort();

    expect(zhKeys).toEqual(enKeys);

    const bannedBuzzwords = [
      "赋能",
      "闭环",
      "抓手",
      "心智",
      "壁垒",
      "组合拳",
      "开箱即用",
      "一键神效",
      "秒级自愈",
    ];

    for (const key of zhKeys) {
      const zhVal = zhLeaves.get(key)!;
      const enVal = enLeaves.get(key)!;
      expect(zhVal.trim().length, `Empty zh-CN string at ${key}`).toBeGreaterThan(0);
      expect(enVal.trim().length, `Empty en string at ${key}`).toBeGreaterThan(0);
      expect(extractPlaceholders(zhVal), `Interpolation placeholder mismatch at ${key}`).toEqual(
        extractPlaceholders(enVal),
      );

      for (const buzz of bannedBuzzwords) {
        expect(zhVal.includes(buzz), `Banned buzzword "${buzz}" at ${key}`).toBe(false);
      }

      if (
        key.startsWith("sidebarView.") ||
        key.startsWith("sidebarRow.") ||
        key.startsWith("filterSheet.") ||
        key.startsWith("batchArchive.") ||
        key.startsWith("prLinks.")
      ) {
        expect(
          /\bcheckout\b/i.test(enVal),
          `Avoid Git jargon "checkout" in user-facing string at ${key}`,
        ).toBe(false);
      }
    }
  });

  it("enforces strict @getpaseo/plugin import boundaries and .js relative specifiers across sidebar client modules", () => {
    const checkedFiles = [
      "index.client.tsx",
      "client/audit-view.tsx",
      "client/appearance.ts",
      "client/batch-archive-bar.tsx",
      "client/bot-avatars.tsx",
      "client/bot-dock.tsx",
      "client/bot-editor-modal.tsx",
      "client/bot-inspector-panels.tsx",
      "client/bot-workbench-screen.tsx",
      "client/cross-host-handoff.ts",
      "client/federated-observability.ts",
      "client/flow-board-view.tsx",
      "client/group-editor.tsx",
      "client/group-menu.tsx",
      "client/groups.ts",
      "client/handoff-card.tsx",
      "client/handoff-panel.tsx",
      "client/host-registry.ts",
      "client/in-place-actions.tsx",
      "client/move-project.tsx",
      "client/owner-popover.tsx",
      "client/pr-links-screen.tsx",
      "client/project-menu.tsx",
      "client/remote-workspaces.ts",
      "client/sidebar-filter-sheet.tsx",
      "client/sidebar-row.tsx",
      "client/sidebar-view.tsx",
      "client/sound-engine.ts",
      "client/sound-settings-section.tsx",
      "client/triage-view.tsx",
      "client/usage-screen.tsx",
      "client/settings-screen.tsx",
      "client/ui-primitives.tsx",
      "client/web.ts",
    ];

    const allowedBareSpecifiers = new Set([
      "@getpaseo/plugin",
      "@getpaseo/plugin/client",
      "@getpaseo/plugin/client/ui",
      "zod",
      "react",
      "react-native",
    ]);

    const importRegex = /(?:import|export)\s+(?:[^"']*?\s+from\s+)?["']([^"']+)["']/g;

    for (const relPath of checkedFiles) {
      const source = readFileSync(path.join(pluginRoot, relPath), "utf8");
      for (const match of source.matchAll(importRegex)) {
        const spec = match[1];
        if (spec.startsWith(".")) {
          expect(
            spec.endsWith(".js") || spec.endsWith(".json"),
            `${relPath} relative import "${spec}" must use .js or .json extension`,
          ).toBe(true);
        } else {
          expect(
            allowedBareSpecifiers.has(spec),
            `${relPath} imports forbidden specifier "${spec}"`,
          ).toBe(true);
        }
      }
    }
  });

  it("enforces outer View pointer-hover tracking and zero nested Pressables across sidebar & organizer UI modules", () => {
    const rowSource = readFileSync(path.join(pluginRoot, "client/sidebar-row.tsx"), "utf8");
    const viewSource = readFileSync(path.join(pluginRoot, "client/sidebar-view.tsx"), "utf8");
    const filterSheetSource = readFileSync(
      path.join(pluginRoot, "client/sidebar-filter-sheet.tsx"),
      "utf8",
    );
    const batchBarSource = readFileSync(
      path.join(pluginRoot, "client/batch-archive-bar.tsx"),
      "utf8",
    );
    const prLinksSource = readFileSync(path.join(pluginRoot, "client/pr-links-screen.tsx"), "utf8");
    const handoffPanelSource = readFileSync(
      path.join(pluginRoot, "client/handoff-panel.tsx"),
      "utf8",
    );
    const flowBoardSource = readFileSync(
      path.join(pluginRoot, "client/flow-board-view.tsx"),
      "utf8",
    );
    const soundSettingsSource = readFileSync(
      path.join(pluginRoot, "client/sound-settings-section.tsx"),
      "utf8",
    );
    const popoverSource = readFileSync(path.join(pluginRoot, "client/owner-popover.tsx"), "utf8");
    const groupEditorSource = readFileSync(
      path.join(pluginRoot, "client/group-editor.tsx"),
      "utf8",
    );
    const groupMenuSource = readFileSync(path.join(pluginRoot, "client/group-menu.tsx"), "utf8");
    const moveProjectSource = readFileSync(
      path.join(pluginRoot, "client/move-project.tsx"),
      "utf8",
    );
    const projectMenuSource = readFileSync(
      path.join(pluginRoot, "client/project-menu.tsx"),
      "utf8",
    );
    const botModulePaths = [
      "client/bot-avatars.tsx",
      "client/bot-dock.tsx",
      "client/bot-editor-modal.tsx",
      "client/bot-inspector-panels.tsx",
      "client/bot-workbench-screen.tsx",
    ];
    for (const botRel of botModulePaths) {
      expect(
        findMaxNestedPressableDepth(readFileSync(path.join(pluginRoot, botRel), "utf8")),
      ).toBeLessThanOrEqual(1);
    }

    expect(rowSource).toContain("onPointerEnter={handlePointerEnter}");
    expect(rowSource).toContain("onPointerLeave={handlePointerLeave}");
    expect(findMaxNestedPressableDepth(rowSource)).toBeLessThanOrEqual(1);
    expect(findMaxNestedPressableDepth(viewSource)).toBeLessThanOrEqual(1);
    expect(findMaxNestedPressableDepth(filterSheetSource)).toBeLessThanOrEqual(1);
    expect(findMaxNestedPressableDepth(batchBarSource)).toBeLessThanOrEqual(1);
    expect(findMaxNestedPressableDepth(prLinksSource)).toBeLessThanOrEqual(1);
    expect(findMaxNestedPressableDepth(handoffPanelSource)).toBeLessThanOrEqual(1);
    expect(findMaxNestedPressableDepth(flowBoardSource)).toBeLessThanOrEqual(1);
    expect(findMaxNestedPressableDepth(soundSettingsSource)).toBeLessThanOrEqual(1);
    expect(findMaxNestedPressableDepth(popoverSource)).toBeLessThanOrEqual(1);
    expect(findMaxNestedPressableDepth(groupEditorSource)).toBeLessThanOrEqual(1);
    expect(findMaxNestedPressableDepth(groupMenuSource)).toBeLessThanOrEqual(1);
    expect(findMaxNestedPressableDepth(moveProjectSource)).toBeLessThanOrEqual(1);
    expect(findMaxNestedPressableDepth(projectMenuSource)).toBeLessThanOrEqual(1);

    // Ensure sidebar-view.tsx never reintroduces RNScrollView or flexWrap: "wrap"
    expect(viewSource).not.toContain("RNScrollView");
    expect(viewSource).not.toContain('flexWrap: "wrap"');

    // Regression checks for iPhone sidebar polish invariants
    expect(viewSource).toContain("FoldVertical");
    expect(viewSource).toContain("UnfoldVertical");
    expect(viewSource).not.toContain("ChevronsDownUp");
    expect(viewSource).not.toContain("ChevronsUpDown");
    expect(viewSource).toContain("hideOwnerInRow={hideOwnerInRow}");
    expect(viewSource).toContain("densityModeUserSet: true");
    expect(viewSource).toContain("resolveSectionLabelPaletteColor");
    expect(viewSource).toContain("resolveSectionTopWorkspace");
    expect(viewSource).toContain("resolveCollapsedSectionSet");
    expect(viewSource).toContain("collapsedByDefault");
    expect(viewSource).toContain("openTopWorkspaceOn");
    expect(viewSource).toContain("navigation.openProject");
    expect(viewSource).toContain('section.kind !== "status"');
    expect(viewSource).toContain('section.id !== "status:running"');
    expect(viewSource).toContain('sec.id === "status:unread"');
    expect(filterSheetSource).toContain('t("filterSheet.statusUnread")');

    expect(rowSource).toContain("filterDisplayWorkspaceLabels");
    expect(rowSource).toContain("hasWorktreeLabel");
    expect(rowSource).toContain("item.changeRequest?.isAuthoritative === true");
    expect(rowSource).toContain('resolveIdentityForeground("sky", isDark)');
    expect(rowSource).toContain('flexWrap: "nowrap"');
    expect(rowSource).toContain('fontWeight: "600"');
    expect(rowSource).toContain("saveCrossHostWorkspaceAppearance");

    const settingsScreenSource = readFileSync(
      path.join(pluginRoot, "client/settings-screen.tsx"),
      "utf8",
    );
    expect(settingsScreenSource).toContain("densityModeUserSet: true");
  });

  it("routes assignCrossHostWorkspace through registered host and triggers immediate snapshot refresh", async () => {
    const fetchedWorkspaces: Array<string[] | undefined> = [];

    const reg = registerTeamCollabHost({
      hostId: "srv_team_node",
      assignWorkspace: async (workspaceId, memberId) => ({
        workspaceId,
        owner: memberId
          ? {
              id: memberId,
              name: "Jerry",
              email: "jerry@team.local",
              kind: "member",
              assignedAt: "2026-11-27T12:00:00.000Z",
            }
          : null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async (workspaceIds) => {
        fetchedWorkspaces.push(workspaceIds);
        return {
          hostId: "srv_team_node",
          members: [],
          policies: {
            enforceWorktreeOnCreate: true,
            blockUnclaimedGitCommitPush: true,
            allowSharedLocalCheckoutCommit: false,
            retentionDays: DEFAULT_TEAM_COLLAB_SETTINGS.retentionDays,
          },
          memberToday: [],
          workspaceUsage: [],
          workspaceGuards: [],
        };
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const assigned = await assignCrossHostWorkspace("srv_team_node", "ws_99", "jerry");
    expect(assigned.owner?.id).toBe("jerry");
    expect(fetchedWorkspaces).toEqual([["ws_99"]]);
    expect(getTeamCollabHostEntry("srv_team_node")?.latestSnapshot?.hostId).toBe("srv_team_node");

    setOptimisticCrossHostOwner("srv_team_node", "ws_99", null, true);

    await expect(assignCrossHostWorkspace("srv_unregistered", "ws_1", "jerry")).rejects.toThrow(
      "Team Collab is not active on host srv_unregistered",
    );

    reg.dispose();
  });

  it("caps per-host batch archive concurrency at <= 3, skips newly-running or offline items, and retains failed keys", async () => {
    const makeCandidate = (hostId: string, workspaceId: string): SidebarWorkspaceItem => ({
      key: makeWorkspaceKey(hostId, workspaceId),
      hostId,
      workspaceId,
      hostName: hostId,
      teamCollabEnabledOnHost: true,
      title: workspaceId,
      projectKind: "git",
      isWorktree: true,
      gitStateKnown: true,
      gitDirty: false,
      gitAhead: 0,
      gitBehind: 0,
      owner: {
        id: "jerry",
        name: "Jerry",
        email: "jerry@team.local",
        kind: "member",
        assignedAt: "2026-11-28T00:00:00.000Z",
      },
      agentStatus: "idle",
      runningAgentCount: 0,
      labels: [],
      createdAtMs: 1_700_000_000_000,
      lastActivityAtMs: 1_700_000_000_000,
      pinned: false,
      changeRequest: {
        forgeKind: "gitea",
        number: 45,
        url: "https://git.local/acme/paseo/pulls/45",
        title: "Organizer",
        state: "merged",
        checksStatus: "success",
        reviewDecision: "approved",
        hasConflict: false,
        isAuthoritative: true,
      },
    });

    const liveItems = new Map<string, SidebarWorkspaceItem>();
    for (let i = 1; i <= 5; i += 1) {
      const it = makeCandidate("m4", `ws_${i}`);
      liveItems.set(it.key, it);
    }
    const offlineItem = makeCandidate("offline_host", "ws_off");
    liveItems.set(offlineItem.key, offlineItem);

    const activeByHost = new Map<string, number>();
    const peakByHost = new Map<string, number>();

    const selectedKeys = [
      ...Array.from({ length: 5 }, (_, idx) => makeWorkspaceKey("m4", `ws_${idx + 1}`)),
      offlineItem.key,
    ];

    const result = await executeGuardedBatchArchive({
      selectedKeys,
      actingMemberId: "jerry",
      getLatestItemsByKey: () => liveItems,
      isHostOnline: (hostId) => hostId !== "offline_host",
      maxConcurrencyPerHost: 3,
      archiveOnHost: async (hostId, workspaceId) => {
        const cur = (activeByHost.get(hostId) ?? 0) + 1;
        activeByHost.set(hostId, cur);
        peakByHost.set(hostId, Math.max(peakByHost.get(hostId) ?? 0, cur));

        // While first batch is in flight, ws_5 transitions to running!
        if (workspaceId === "ws_1") {
          const ws5Key = makeWorkspaceKey("m4", "ws_5");
          const prev5 = liveItems.get(ws5Key)!;
          liveItems.set(ws5Key, {
            ...prev5,
            agentStatus: "running",
            runningAgentCount: 1,
          });
        }

        await new Promise((resolve) => setTimeout(resolve, 15));
        activeByHost.set(hostId, (activeByHost.get(hostId) ?? 1) - 1);

        if (workspaceId === "ws_3") {
          return { error: "Daemon rejected archive", archivedAt: null };
        }
        return { error: null, archivedAt: "2026-11-28T12:00:00.000Z" };
      },
    });

    expect(peakByHost.get("m4")).toBeLessThanOrEqual(3);
    expect(result.succeededCount).toBe(3); // ws_1, ws_2, ws_4
    expect(result.failedCount).toBe(1); // ws_3
    expect(result.skippedCount).toBe(2); // ws_off (offline) + ws_5 (became running while queued)
    expect(result.retainedKeys).toEqual([
      makeWorkspaceKey("m4", "ws_3"),
      makeWorkspaceKey("m4", "ws_5"),
      offlineItem.key,
    ]);
    expect(result.firstError).toBe("Daemon rejected archive");
  });

  it("matches PR numbers, GitLab !MR sigils, linked issues, and active :port queries in matchesWorkspaceLinkSearch", () => {
    const item: SidebarWorkspaceItem = {
      key: makeWorkspaceKey("m4", "ws_links"),
      hostId: "m4",
      workspaceId: "ws_links",
      teamCollabEnabledOnHost: true,
      title: "Fix sidebar organizer",
      projectName: "paseo",
      branch: "feat/issue-128",
      isWorktree: true,
      owner: null,
      agentStatus: "idle",
      runningAgentCount: 0,
      labels: ["m4:ready"],
      createdAtMs: 1,
      lastActivityAtMs: 1,
      pinned: false,
      note: "waiting on QA",
      changeRequest: {
        forgeKind: "gitlab",
        number: 12,
        url: "https://gitlab.local/acme/paseo/-/merge_requests/12",
        title: "Sidebar organizer",
        state: "open",
        checksStatus: "success",
        reviewDecision: null,
        hasConflict: false,
        isAuthoritative: true,
      },
      linkedIssues: [{ kind: "issue", number: 128, label: "#128", url: null }],
      servicePorts: [{ scriptName: "web-dev", port: 5173, proxyUrl: null, status: "healthy" }],
    };

    expect(matchesWorkspaceLinkSearch(item, "!12")).toBe(true);
    expect(matchesWorkspaceLinkSearch(item, "#128")).toBe(true);
    expect(matchesWorkspaceLinkSearch(item, ":5173")).toBe(true);
    expect(matchesWorkspaceLinkSearch(item, "web-dev")).toBe(true);
    expect(matchesWorkspaceLinkSearch(item, "waiting qa")).toBe(true);
    expect(matchesWorkspaceLinkSearch(item, "#999")).toBe(false);
  });

  it("keeps cross-host migrated badge i18n keys aligned and sidebar-row free of nested Pressables", () => {
    expect(en.sidebarRow.migratedToBadge).toContain("{{host}}");
    expect(zhCN.sidebarRow.migratedToBadge).toContain("{{host}}");
    expect(en.flowBoard.migratedToBadge).toContain("{{host}}");
    expect(zhCN.flowBoard.migratedToBadge).toContain("{{host}}");
    expect(en.handoffPanel.migratedBannerTitle).toContain("{{host}}");
    expect(zhCN.handoffPanel.migratedBannerTitle).toContain("{{host}}");
    expect(en.header.migratedOutTitle).toContain("{{host}}");
    expect(zhCN.header.migratedOutTitle).toContain("{{host}}");
    expect(en.header.migratedOutLabel).toContain("{{host}}");
    expect(zhCN.header.migratedOutLabel).toContain("{{host}}");
    expect(en.groupEditor.scopePersonalHint).toContain("{{id}}");
    expect(zhCN.groupEditor.scopePersonalHint).toContain("{{id}}");
    expect(en.moveGroup.scopePersonal).toContain("{{id}}");
    expect(zhCN.moveGroup.scopePersonal).toContain("{{id}}");
    expect(en.sidebarView.newPersonalGroupToolbar).toContain("{{id}}");
    expect(zhCN.sidebarView.newPersonalGroupToolbar).toContain("{{id}}");
    expect(en.sidebarView.personalGroupsCopiedToast).toContain("{{id}}");
    expect(zhCN.sidebarView.personalGroupsCopiedToast).toContain("{{id}}");

    const rowSrc = readFileSync(path.join(pluginRoot, "client/sidebar-row.tsx"), "utf8");
    expect(rowSrc).toContain("sidebarRow.migratedToBadge");
    expect(rowSrc).toContain("sidebarRow.detailMigratedValue");
    expect(rowSrc).toContain("isUnclaimedOnTeamHost && !isMigratedOut");
    expect(rowSrc).toContain("buildWorkspaceDetailModel");
    expect(rowSrc).toContain("sidebarRow.detailsAction");
    expect(rowSrc).not.toContain("HOVER_DETAIL_DELAY_MS");
    expect(findMaxNestedPressableDepth(rowSrc)).toBeLessThanOrEqual(1);

    const migratedMeta = {
      targetHostId: "srv_nuc",
      targetHostLabel: "Linux NUC",
      targetWorkspaceId: "ws_nuc_1",
      targetBranch: "feat/x",
      targetCommitSha: "abc1234",
      lineageId: "lin_1",
      transferId: "xfer_1",
      migratedAt: "2026-11-30T04:00:00.000Z",
    };
    upsertLiveWorkspace({
      id: "ws_migrated_store_test",
      metadata: { [TEAM_COLLAB_MIGRATED_TO_META_KEY]: migratedMeta },
      workspaceKind: "worktree",
    });
    expect(getLiveWorkspaceRecord("ws_migrated_store_test")?.migratedTo).toEqual(migratedMeta);

    setLiveWorkspaceOwner("ws_migrated_store_test", null, { migratedTo: null });
    expect(getLiveWorkspaceRecord("ws_migrated_store_test")?.migratedTo).toBeNull();
  });

  it("supports today preset timezone window, member today shortcut, audit view structure, and i18n parity", () => {
    const todayRange = resolveDateRangeFromPreset("today");
    expect(todayRange.fromDate).toBe(todayRange.toDate);
    expect(todayRange.fromTimestamp).toBeTruthy();
    expect(todayRange.toTimestamp).toBeTruthy();
    expect(typeof todayRange.utcOffsetMinutes).toBe("number");

    const dayWin = resolveDayTimestampWindow("2026-11-30");
    expect(Date.parse(dayWin.toTimestamp!) - Date.parse(dayWin.fromTimestamp!)).toBe(
      24 * 60 * 60 * 1000 - 1,
    );

    const hourWin = resolveHourTimestampWindow(14, new Date(2026, 10, 30, 9, 0, 0));
    expect(Date.parse(hourWin.toTimestamp!) - Date.parse(hourWin.fromTimestamp!)).toBe(
      60 * 60 * 1000 - 1,
    );

    const sidebarSrc = readFileSync(path.join(pluginRoot, "client/sidebar-view.tsx"), "utf8");
    expect(sidebarSrc).toMatch(/tab:\s*"ledger",\s*range:\s*"today"/);

    const auditSrc = readFileSync(path.join(pluginRoot, "client/audit-view.tsx"), "utf8");
    expect(findMaxNestedPressableDepth(auditSrc)).toBeLessThanOrEqual(1);
    expect(auditSrc).toContain("isComposing");

    const usageSrc = readFileSync(path.join(pluginRoot, "client/usage-screen.tsx"), "utf8");
    expect(findMaxNestedPressableDepth(usageSrc)).toBeLessThanOrEqual(1);
    expect(usageSrc).toContain("isComposing");

    // Full key + placeholder parity between en.json and zh-CN.json
    const enLeaf = collectFlatLeafEntries(en as unknown as Record<string, unknown>);
    const zhLeaf = collectFlatLeafEntries(zhCN as unknown as Record<string, unknown>);
    expect([...zhLeaf.keys()].sort()).toEqual([...enLeaf.keys()].sort());
    const literalSingleBraceAllowlist = new Set(["bots.eventPromptPlaceholder"]);
    const singleBraceInterpolationPattern = /(?<!\{)\{[a-zA-Z_][a-zA-Z0-9_]*\}(?!\})/;
    for (const [k, enVal] of enLeaf.entries()) {
      const zhVal = zhLeaf.get(k) ?? "";
      if (!literalSingleBraceAllowlist.has(k)) {
        expect(enVal, `Single-brace placeholder in en.${k}`).not.toMatch(
          singleBraceInterpolationPattern,
        );
        expect(zhVal, `Single-brace placeholder in zh-CN.${k}`).not.toMatch(
          singleBraceInterpolationPattern,
        );
      }
      const enPlaceholders = [...enVal.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)]
        .map((m) => m[1])
        .sort();
      const zhPlaceholders = [...zhVal.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)]
        .map((m) => m[1])
        .sort();
      expect(zhPlaceholders, `placeholder mismatch on ${k}`).toEqual(enPlaceholders);
    }

    // Registered translations cover BCP-47 Chinese aliases and canonical locale keys
    const resourceKeys = Object.keys(messages.resources);
    expect(resourceKeys).toEqual(
      expect.arrayContaining(["en", "zh", "zh-CN", "zh-Hans", "zh-Hans-CN"]),
    );
    for (const localeKey of resourceKeys) {
      expect(Intl.getCanonicalLocales(localeKey)[0]).toBe(localeKey);
    }
  });
});
