import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostNavigationActions, PluginHostProps } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCNMessages from "../client/locales/zh-CN.json";
import {
  buildShowcaseAuditOutput,
  buildShowcaseTriageSnapshot,
  buildShowcaseUsageOutput,
  SHOWCASE_HOSTS,
  SHOWCASE_ROSTER_MEMBERS,
} from "../preview/showcase.js";
import type {
  TeamCollabTriageSnapshotOutput,
  TeamCollabUsageQueryOutput,
} from "../shared/contracts.js";

function lookupMessage(
  dict: Record<string, unknown>,
  key: string,
  params?: Record<string, string | number>,
): string {
  const parts = key.split(".");
  let cursor: unknown = dict;
  parts.forEach((part) => {
    if (cursor && typeof cursor === "object" && part in (cursor as Record<string, unknown>)) {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      cursor = key;
    }
  });
  let text = typeof cursor === "string" ? cursor : key;
  if (params) {
    Object.entries(params).forEach(([k, v]) => {
      text = text.replaceAll(`{{${k}}}`, String(v));
    });
  }
  return text;
}

const activeLocaleBox = vi.hoisted(() => ({ current: "en" as "en" | "zh-CN" }));

const toastMocks = vi.hoisted(() => ({
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

const rpcMocks = vi.hoisted(() => ({
  roster: vi.fn(),
  triage: vi.fn(),
  usage: vi.fn(),
  audit: vi.fn(),
  exportUsage: vi.fn(),
  exportAudit: vi.fn(),
  lookupPricing: vi.fn(),
  refreshPricing: vi.fn(),
  backfillCost: vi.fn(),
}));

const hostsMockBox = vi.hoisted(() => ({
  hosts: [] as Array<{ serverId: string; label: string; status: string }>,
}));

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: <T,>(config: T) => config,
  getPaseoClient: () => ({
    workspaces: {
      list: async () => ({
        entries: [],
        pageInfo: { hasNextPage: false, endCursor: null },
        subscription: { subscribe: () => () => {}, release: async () => {} },
      }),
    },
    providers: {
      snapshot: async () => ({ entries: [] }),
      subscribe: () => () => {},
    },
  }),
  openExternalUrl: async () => {},
  useHosts: () => hostsMockBox.hosts,
  useProjects: () => [],
  useWorkspaces: () => [],
  useAgents: () => [],
  useRpc: (contract: { name?: string }) => {
    const name = String(contract?.name ?? "");
    if (name.includes("roster")) return rpcMocks.roster;
    if (name.includes("triage.snapshot")) return rpcMocks.triage;
    if (name.includes("usage.query")) return rpcMocks.usage;
    if (name.includes("usage.export")) return rpcMocks.exportUsage;
    if (name.includes("audit.query")) return rpcMocks.audit;
    if (name.includes("audit.export")) return rpcMocks.exportAudit;
    if (name.includes("pricing.lookup")) return rpcMocks.lookupPricing;
    if (name.includes("pricing.refresh")) return rpcMocks.refreshPricing;
    if (name.includes("backfill")) return rpcMocks.backfillCost;
    return vi.fn(async () => ({}));
  },
  useSettings: undefined,
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      lookupMessage(
        (activeLocaleBox.current === "zh-CN" ? zhCNMessages : enMessages) as Record<
          string,
          unknown
        >,
        key,
        params,
      ),
    locale: activeLocaleBox.current,
  }),
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  return {
    Icon: ({ name }: { name?: string }) =>
      ReactMod.createElement(RnMod.View, { accessibilityLabel: `icon:${name ?? ""}` }),
    Loading: () => ReactMod.createElement(RnMod.View, { testID: "loading" }),
    Modal: Object.assign(
      ({
        open,
        visible,
        title,
        onOpenChange,
        children,
      }: {
        open?: boolean;
        visible?: boolean;
        title?: string;
        onOpenChange?: (next: boolean) => void;
        children?: React.ReactNode;
      }) =>
        (open ?? visible)
          ? ReactMod.createElement(
              RnMod.View,
              { testID: "mock-modal", accessibilityLabel: title },
              title ? ReactMod.createElement(RnMod.Text, null, title) : null,
              onOpenChange
                ? ReactMod.createElement(
                    RnMod.Pressable,
                    {
                      accessibilityLabel: "close-modal",
                      onPress: () => onOpenChange(false),
                    },
                    ReactMod.createElement(RnMod.Text, null, "x"),
                  )
                : null,
              children,
            )
          : null,
      {
        Content: ({ children, ...rest }: { children?: React.ReactNode }) =>
          ReactMod.createElement(RnMod.View, rest, children),
      },
    ),
    ScrollView: ({ children, ...rest }: { children?: React.ReactNode }) =>
      ReactMod.createElement(RnMod.View, rest, children),
    SidebarRow: ({ label, onPress }: { label?: string; onPress(): void }) =>
      ReactMod.createElement(RnMod.Pressable, { onPress }, label),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    copyText: vi.fn(async () => {}),
    useToast: () => toastMocks,
  };
});

import { StyleSheet } from "react-native";
import {
  AuditView,
  countActiveAuditFilters,
  formatTruncatedDeviceId,
} from "../client/audit-view.js";
import {
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
  type TeamCollabHostEntry,
} from "../client/host-registry.js";
import { TriageView } from "../client/triage-view.js";
import {
  computeVisibleTrendValueIndices,
  formatTrendMetricValue,
  mergeDegradedHosts,
  TeamUsageScreen,
  UsageTrendCard,
} from "../client/usage-screen.js";

const MOCK_THEME = {
  id: "dark-test",
  mode: "dark",
  colors: {
    surface0: "#14171f",
    surface1: "#1c202b",
    surface2: "#242936",
    surface3: "#2e3445",
    foreground: "#e7e9ef",
    foregroundMuted: "#9aa4b2",
    border: "#323846",
    primary: "#6366f1",
    primaryForeground: "#ffffff",
    accent: "#7dd3fc",
    accentForeground: "#0f172a",
    statusSuccess: "#34d399",
    statusWarning: "#fbbf24",
    statusDanger: "#f87171",
    statusInfo: "#38bdf8",
  },
} as unknown as PluginTheme;

const DESKTOP_LAYOUT = {
  compact: false,
  platform: "web",
  width: 1280,
  height: 820,
} as unknown as PluginHostProps["layout"];

const MOBILE_LAYOUT = {
  compact: true,
  platform: "ios",
  width: 390,
  height: 844,
} as unknown as PluginHostProps["layout"];

const NAV: PluginHostNavigationActions = {
  openWorkspace: vi.fn(),
  openAgent: vi.fn(),
};

function collectText(node: ReactTestInstance): string {
  const parts: string[] = [];
  const visit = (cur: ReactTestInstance | string) => {
    if (typeof cur === "string") {
      parts.push(cur);
      return;
    }
    cur.children.forEach((child) => visit(child));
  };
  visit(node);
  return parts.join(" ");
}

function findByTestId(root: ReactTestInstance, testID: string): ReactTestInstance {
  const matches = root.findAll((inst) => inst.props?.testID === testID);
  if (matches.length === 0) {
    throw new Error(`No node found with testID="${testID}"`);
  }
  return matches[0]!;
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function makeHostEntry(
  hostId: string,
  overrides: Partial<TeamCollabHostEntry> = {},
): TeamCollabHostEntry {
  return {
    hostId,
    latestSnapshot: {
      hostId,
      members: SHOWCASE_ROSTER_MEMBERS,
      policies: {
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 90,
      },
      memberToday: [],
      workspaceUsage: [],
      workspaceGuards: [],
    },
    assignWorkspace: async (workspaceId) => ({
      workspaceId,
      owner: null,
      gitConfigured: true,
      isWorktree: true,
    }),
    fetchSnapshot: async () => ({
      hostId,
      members: SHOWCASE_ROSTER_MEMBERS,
      policies: {
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 90,
      },
      memberToday: [],
      workspaceUsage: [],
      workspaceGuards: [],
    }),
    fetchTriageSnapshot: async () => buildShowcaseTriageSnapshot(hostId),
    fetchUsageLedger: async () => buildShowcaseUsageOutput(hostId),
    fetchAuditEvents: async () => buildShowcaseAuditOutput(hostId),
    openUsageScreen: () => {},
    openSettingsScreen: () => {},
    ...overrides,
  };
}

describe("Batch 2B Step 1: TeamUsageScreen shared header & degraded host aggregation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activeLocaleBox.current = "en";
    hostsMockBox.hosts = SHOWCASE_HOSTS.map((h) => ({ ...h }));
    resetTeamCollabHostRegistry();
    rpcMocks.roster.mockResolvedValue({ members: SHOWCASE_ROSTER_MEMBERS });
    rpcMocks.triage.mockResolvedValue(buildShowcaseTriageSnapshot("mac-studio-01"));
    rpcMocks.usage.mockResolvedValue(buildShowcaseUsageOutput("mac-studio-01"));
    rpcMocks.audit.mockResolvedValue(buildShowcaseAuditOutput("mac-studio-01"));
  });

  afterEach(() => {
    resetTeamCollabHostRegistry();
  });

  it("merges degraded hosts across sources by hostId preferring offline severity", () => {
    const merged = mergeDegradedHosts(
      [
        {
          hostId: "host-eu",
          hostLabel: "linux-runner-eu",
          mode: "basic",
          monitorActive: false,
          revision: null,
          error: null,
        },
      ],
      [
        {
          hostId: "host-eu",
          hostLabel: "linux-runner-eu",
          mode: "offline",
          monitorActive: false,
          revision: null,
          error: "Connection timed out",
        },
        {
          hostId: "host-ap",
          hostLabel: "linux-runner-ap",
          mode: "basic",
          monitorActive: false,
          revision: null,
          error: "Legacy RPC",
        },
      ],
    );
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({
      hostId: "host-eu",
      mode: "offline",
      error: "Connection timed out",
    });
    expect(merged[1]).toMatchObject({
      hostId: "host-ap",
      mode: "basic",
      error: "Legacy RPC",
    });
  });

  it("aggregates degraded hosts from triage, usage, and audit into the shared host trigger and hides inner banners", async () => {
    const regMac = registerTeamCollabHost(makeHostEntry("mac-studio-01"));
    const regEu = registerTeamCollabHost(
      makeHostEntry("linux-runner-eu", {
        fetchTriageSnapshot: async (): Promise<TeamCollabTriageSnapshotOutput> => {
          throw new Error("Triage offline");
        },
        fetchUsageLedger: async (): Promise<TeamCollabUsageQueryOutput> => {
          throw new Error("Usage offline");
        },
        fetchAuditEvents: async () => {
          throw new Error("Audit RPC timeout");
        },
      }),
    );

    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(TeamUsageScreen, {
            theme: MOCK_THEME,
            layout: DESKTOP_LAYOUT,
            host: { id: "mac-studio-01", label: "mac-studio-01" },
            params: { tab: "triage" },
            navigation: NAV,
            onOpenSettings: () => {},
          }),
        );
        await flush();
      });

      const hostTrigger = findByTestId(renderer.root, "team-usage-host-trigger");
      expect(collectText(hostTrigger)).toContain("All Hosts (1/2 ⚠)");
      // Standalone degraded banner in TriageView is suppressed inside TeamUsageScreen
      const screenText = collectText(renderer.root);
      expect(screenText).not.toContain("Some hosts are running in degraded mode");

      // Open host modal and verify host statuses + retry button
      await act(async () => {
        hostTrigger.props.onPress();
        await flush();
      });
      const modalText = collectText(findByTestId(renderer.root, "mock-modal"));
      expect(modalText).toContain("Host scope & health");
      expect(modalText).toContain("Online");
      expect(modalText).toContain("Offline");
      expect(modalText).toContain("Retry");

      // Switch to Audit tab -> standalone degraded banners suppressed & audit reports degraded hosts
      await act(async () => {
        findByTestId(renderer.root, "team-usage-tab-audit").props.onPress();
        await flush();
      });
      const auditText = collectText(renderer.root);
      expect(auditText).not.toContain("Unavailable hosts excluded from audit query");
      expect(auditText).not.toContain("Some hosts do not support audit log RPC yet");

      await act(async () => {
        renderer.unmount();
      });
    } finally {
      regMac.dispose();
      regEu.dispose();
    }
  });

  it("renders compact mobile 2-row header with stretched short tabs", async () => {
    activeLocaleBox.current = "zh-CN";
    const regMac = registerTeamCollabHost(makeHostEntry("mac-studio-01"));
    const regEu = registerTeamCollabHost(makeHostEntry("linux-runner-eu"));

    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(TeamUsageScreen, {
            theme: MOCK_THEME,
            layout: MOBILE_LAYOUT,
            host: { id: "mac-studio-01", label: "mac-studio-01" },
            params: { tab: "board" },
            navigation: NAV,
            onOpenSettings: () => {},
          }),
        );
        await flush();
      });

      expect(findByTestId(renderer.root, "team-usage-shared-header")).toBeDefined();
      expect(collectText(findByTestId(renderer.root, "team-usage-tab-triage"))).toContain("分诊");
      expect(collectText(findByTestId(renderer.root, "team-usage-tab-board"))).toContain("看板");
      expect(collectText(findByTestId(renderer.root, "team-usage-tab-ledger"))).toContain("账本");
      expect(collectText(findByTestId(renderer.root, "team-usage-tab-audit"))).toContain("审计");

      await act(async () => {
        renderer.unmount();
      });
    } finally {
      regMac.dispose();
      regEu.dispose();
    }
  });

  it("keeps standalone TriageView and AuditView degraded banners visible when hideDegradedBanner is omitted", async () => {
    const onDegradedChange = vi.fn();
    const failingEu = makeHostEntry("linux-runner-eu", {
      fetchAuditEvents: async () => {
        throw new Error("Audit offline");
      },
    });
    const hostLabels = new Map(SHOWCASE_HOSTS.map((h) => [h.serverId, h.label]));

    let triageTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      triageTree = TestRenderer.create(
        React.createElement(TriageView, {
          data: {
            items: [],
            handoffs: [],
            cacheWarmth: [],
            budgetStatuses: [],
            counts: {
              permission: 0,
              question: 0,
              error: 0,
              liveIssue: 0,
              handoff: 0,
              unread: 0,
              running: 0,
              delegatedRunning: 0,
              totalActionable: 0,
            },
            hostStatuses: [],
            degradedHosts: [
              {
                hostId: "linux-runner-eu",
                hostLabel: "linux-runner-eu",
                mode: "offline",
                monitorActive: false,
                revision: null,
                error: "timeout",
              },
            ],
            snapshotsByHost: new Map(),
          },
          loading: false,
          actingMemberId: "alice",
          showHostBadge: true,
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          onRefresh: () => {},
        }),
      );
      await flush();
    });
    expect(collectText(triageTree.root)).toContain("Some hosts are running in degraded mode");
    await act(async () => triageTree.unmount());

    let auditTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      auditTree = TestRenderer.create(
        React.createElement(AuditView, {
          teamHosts: [makeHostEntry("mac-studio-01"), failingEu],
          hostLabels,
          selectedHostId: null,
          currentHostId: "mac-studio-01",
          showHostBadge: true,
          onDegradedHostsChange: onDegradedChange,
          memberOptions: [{ value: "__all__", label: "All members" }],
          refreshTick: 0,
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
        }),
      );
      await flush();
    });
    expect(collectText(auditTree.root)).toContain("Unavailable hosts excluded from audit query");
    expect(onDegradedChange).toHaveBeenCalledWith([
      expect.objectContaining({ hostId: "linux-runner-eu", mode: "offline" }),
    ]);
    await act(async () => auditTree.unmount());
    expect(onDegradedChange).toHaveBeenLastCalledWith([]);
  });
});

describe("Batch 2B Step 2: Audit Log mobile filter modal, desktop dropdowns, and device ID ellipsis", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activeLocaleBox.current = "en";
    hostsMockBox.hosts = SHOWCASE_HOSTS.map((h) => ({ ...h }));
  });

  it("truncates device IDs over 12 chars with ellipsis and counts active filters", () => {
    expect(formatTruncatedDeviceId("device-mac-01")).toBe("device-mac-0…");
    expect(formatTruncatedDeviceId("short-id")).toBe("short-id");
    expect(formatTruncatedDeviceId("123456789012")).toBe("123456789012");
    expect(
      countActiveAuditFilters({
        rangePreset: "7d",
        riskFilter: "__all__",
        categoryFilter: "__all__",
        memberFilter: "__all__",
      }),
    ).toBe(0);
    expect(
      countActiveAuditFilters({
        rangePreset: "30d",
        riskFilter: "high",
        categoryFilter: "handoff",
        memberFilter: "alice",
      }),
    ).toBe(4);
  });

  it("renders compact mobile 1-row toolbar with filter modal, reset button, and truncated device IDs", async () => {
    const hostLabels = new Map(SHOWCASE_HOSTS.map((h) => [h.serverId, h.label]));
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        React.createElement(AuditView, {
          teamHosts: [makeHostEntry("mac-studio-01")],
          hostLabels,
          selectedHostId: null,
          currentHostId: "mac-studio-01",
          showHostBadge: false,
          memberOptions: [
            { value: "__all__", label: "All members" },
            { value: "alice", label: "@alice" },
          ],
          refreshTick: 0,
          theme: MOCK_THEME,
          layout: MOBILE_LAYOUT,
        }),
      );
      await flush();
    });

    expect(findByTestId(tree.root, "audit-compact-toolbar")).toBeDefined();
    expect(findByTestId(tree.root, "audit-mobile-filter-trigger")).toBeDefined();
    expect(findByTestId(tree.root, "audit-export-trigger")).toBeDefined();
    // Desktop category/member triggers are absent in compact mode
    expect(tree.root.findAll((n) => n.props?.testID === "audit-category-trigger")).toHaveLength(0);

    // Device ID is truncated with ellipsis and keeps full accessibilityLabel
    const deviceNode = findByTestId(tree.root, "audit-device-id-aud-102");
    expect(collectText(deviceNode)).toContain("device-mac-0…");
    expect(deviceNode.props.accessibilityLabel).toContain("device-mac-01");

    // Open mobile Filter modal -> pick High risk -> badge updates to Filter (1) -> Reset clears back to 0
    await act(async () => {
      findByTestId(tree.root, "audit-mobile-filter-trigger").props.onPress();
      await flush();
    });
    const modal = findByTestId(tree.root, "mock-modal");
    const highChip = modal.findAll(
      (n) =>
        typeof n.props?.onPress === "function" &&
        String(n.props?.accessibilityLabel ?? "").startsWith("High risk"),
    )[0]!;
    await act(async () => {
      highChip.props.onPress();
      await flush();
    });
    expect(collectText(findByTestId(tree.root, "audit-mobile-filter-trigger"))).toContain(
      "Filter (1)",
    );
    const resetBtn = findByTestId(tree.root, "mock-modal").findAll(
      (n) => typeof n.props?.onPress === "function" && collectText(n).includes("Reset filters"),
    )[0]!;
    await act(async () => {
      resetBtn.props.onPress();
      await flush();
    });
    expect(collectText(findByTestId(tree.root, "audit-mobile-filter-trigger"))).toBe("Filter");
    await act(async () => tree.unmount());
  });

  it("renders desktop category/member/export dropdowns instead of pill walls", async () => {
    const hostLabels = new Map(SHOWCASE_HOSTS.map((h) => [h.serverId, h.label]));
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        React.createElement(AuditView, {
          teamHosts: [makeHostEntry("mac-studio-01")],
          hostLabels,
          selectedHostId: null,
          currentHostId: "mac-studio-01",
          showHostBadge: false,
          memberOptions: [
            { value: "__all__", label: "All members" },
            { value: "alice", label: "@alice" },
          ],
          refreshTick: 0,
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
        }),
      );
      await flush();
    });

    expect(collectText(findByTestId(tree.root, "audit-category-trigger"))).toContain(
      "Category: All categories",
    );
    expect(collectText(findByTestId(tree.root, "audit-member-trigger"))).toContain(
      "Member: All members",
    );
    expect(collectText(findByTestId(tree.root, "audit-export-trigger"))).toContain("Export");
    await act(async () => tree.unmount());
  });
});

describe("Batch 2B Step 4: Usage Ledger trend chart, fallback label, and Export/More dropdowns", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activeLocaleBox.current = "en";
    hostsMockBox.hosts = SHOWCASE_HOSTS.map((h) => ({ ...h }));
    resetTeamCollabHostRegistry();
    rpcMocks.roster.mockResolvedValue({ members: SHOWCASE_ROSTER_MEMBERS });
  });

  afterEach(() => {
    resetTeamCollabHostRegistry();
  });

  it("formats trend values, throttles dense bar labels, and renders fallback daily summary tag on today without hourly data", async () => {
    expect(formatTrendMetricValue("cost", 12.34)).toBe("$12.3");
    expect(formatTrendMetricValue("cost", 128.6)).toBe("$129");
    expect(formatTrendMetricValue("tokens", 125_000)).toBe("125k");
    expect(formatTrendMetricValue("turns", 7)).toBe("7");

    const denseBars = Array.from({ length: 24 }, (_, idx) => {
      const isActive = idx >= 8 && idx <= 18;
      let val = 0;
      if (idx === 14) {
        val = 9;
      } else if (isActive) {
        val = 3;
      }
      return {
        turns: isActive ? 3 : 0,
        value: val,
        selected: idx === 10,
      };
    });
    const shown = computeVisibleTrendValueIndices(denseBars, 9);
    expect(shown.has(10)).toBe(true);
    expect(shown.has(14)).toBe(true);
    expect(shown.size).toBeLessThan(11);

    const dailyBuckets = [
      {
        date: "2026-12-18",
        turns: 10,
        completedTurns: 10,
        failedTurns: 0,
        inputTokens: 1000,
        cachedInputTokens: 200,
        outputTokens: 300,
        totalCostUsd: 1.5,
      },
      {
        date: "2026-12-19",
        turns: 14,
        completedTurns: 13,
        failedTurns: 1,
        inputTokens: 2000,
        cachedInputTokens: 400,
        outputTokens: 600,
        totalCostUsd: 2.8,
      },
      {
        date: "2026-12-20",
        turns: 8,
        completedTurns: 8,
        failedTurns: 0,
        inputTokens: 800,
        cachedInputTokens: 100,
        outputTokens: 200,
        totalCostUsd: 1.1,
      },
      {
        date: "2026-12-21",
        turns: 16,
        completedTurns: 16,
        failedTurns: 0,
        inputTokens: 2400,
        cachedInputTokens: 500,
        outputTokens: 700,
        totalCostUsd: 3.2,
      },
      {
        date: "2026-12-22",
        turns: 12,
        completedTurns: 12,
        failedTurns: 0,
        inputTokens: 1800,
        cachedInputTokens: 300,
        outputTokens: 500,
        totalCostUsd: 2.4,
      },
    ];

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        React.createElement(UsageTrendCard, {
          rangePreset: "today",
          metricKind: "cost",
          hourlySeries: [],
          dailyBuckets,
          drillBucket: null,
          onSelectDrill: () => {},
          mono: "monospace",
          platform: "web",
          theme: MOCK_THEME,
          compact: false,
        }),
      );
      await flush();
    });

    expect(collectText(findByTestId(tree.root, "usage-trend-unit"))).toContain("USD ($)");
    expect(collectText(findByTestId(tree.root, "usage-trend-fallback-tag"))).toContain(
      "Last 5 days summary",
    );
    expect(collectText(findByTestId(tree.root, "usage-trend-yaxis"))).toContain("$3.20");
    expect(collectText(findByTestId(tree.root, "usage-trend-yaxis"))).toContain("$0");
    await act(async () => tree.unmount());
  });

  it("consolidates export and pricing/backfill buttons into Export and More dropdown menus with updated copy", async () => {
    const regMac = registerTeamCollabHost(makeHostEntry("mac-studio-01"));
    let tree!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        tree = TestRenderer.create(
          React.createElement(TeamUsageScreen, {
            theme: MOCK_THEME,
            layout: DESKTOP_LAYOUT,
            host: { id: "mac-studio-01", label: "mac-studio-01" },
            params: { tab: "ledger" },
            navigation: NAV,
            onOpenSettings: () => {},
          }),
        );
        await flush();
      });

      const exportTrigger = findByTestId(tree.root, "usage-export-trigger");
      const moreTrigger = findByTestId(tree.root, "usage-more-trigger");
      expect(collectText(exportTrigger)).toContain("Export");
      expect(collectText(moreTrigger)).toContain("More");

      await act(async () => {
        exportTrigger.props.onPress();
        await flush();
      });
      const exportModalText = collectText(findByTestId(tree.root, "mock-modal"));
      expect(exportModalText).toContain("Rollup CSV");
      expect(exportModalText).toContain("Rollup JSON");
      expect(exportModalText).toContain("Turns CSV");
      expect(exportModalText).toContain("Turns JSON");

      await act(async () => {
        findByTestId(tree.root, "usage-export-option-rollups:csv").props.onPress();
        await flush();
      });

      await act(async () => {
        moreTrigger.props.onPress();
        await flush();
      });
      const moreModalText = collectText(findByTestId(tree.root, "mock-modal"));
      expect(moreModalText).toContain("Model Pricing");
      expect(moreModalText).toContain("Backfill Missing Cost");
      expect(moreModalText).not.toContain("Backfill $0");

      await act(async () => tree.unmount());
    } finally {
      regMac.dispose();
    }
  });
});

describe("Batch 2B Step 5: Triage/Usage 4-state, monotonic race guards, and cardTime flexShrink", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activeLocaleBox.current = "en";
    hostsMockBox.hosts = SHOWCASE_HOSTS.map((h) => ({ ...h }));
    resetTeamCollabHostRegistry();
    rpcMocks.roster.mockResolvedValue({ members: SHOWCASE_ROSTER_MEMBERS });
  });

  afterEach(() => {
    resetTeamCollabHostRegistry();
  });

  it("renders Triage 4 states (loading, refreshing, error+retry, data) and protects cardTime with flexShrink: 0", async () => {
    const onRetry = vi.fn();
    let tree!: TestRenderer.ReactTestRenderer;

    // 1. Initial loading
    await act(async () => {
      tree = TestRenderer.create(
        React.createElement(TriageView, {
          data: null,
          loading: true,
          actingMemberId: "alice",
          showHostBadge: false,
          theme: MOCK_THEME,
          layout: MOBILE_LAYOUT,
          onRefresh: () => {},
          onRetry,
        }),
      );
    });
    expect(findByTestId(tree.root, "triage-initial-loading")).toBeDefined();

    // 2. Error + retry button
    await act(async () => {
      tree.update(
        React.createElement(TriageView, {
          data: null,
          loading: false,
          error: "Gateway 502",
          actingMemberId: "alice",
          showHostBadge: false,
          theme: MOCK_THEME,
          layout: MOBILE_LAYOUT,
          onRefresh: () => {},
          onRetry,
        }),
      );
    });
    expect(collectText(findByTestId(tree.root, "triage-error-banner"))).toContain("Gateway 502");
    const retryBtn = findByTestId(tree.root, "triage-error-banner").findAll(
      (n) => typeof n.props?.onPress === "function" && n.props?.accessibilityLabel === "Retry",
    )[0]!;
    await act(async () => {
      retryBtn.props.onPress();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    // 3. Existing data + incremental refreshing banner + cardTime non-truncation style
    const snap = buildShowcaseTriageSnapshot("mac-studio-01");
    await act(async () => {
      tree.update(
        React.createElement(TriageView, {
          data: {
            items: snap.items.map((it) => ({
              ...it,
              hostId: "mac-studio-01",
              hostLabel: "mac-studio-01",
              basicMode: false,
            })),
            handoffs: [],
            cacheWarmth: [],
            budgetStatuses: [],
            counts: snap.counts,
            hostStatuses: [],
            degradedHosts: [],
            snapshotsByHost: new Map(),
          },
          loading: true,
          refreshing: true,
          actingMemberId: null,
          showHostBadge: false,
          theme: MOCK_THEME,
          layout: MOBILE_LAYOUT,
          onRefresh: () => {},
        }),
      );
    });
    expect(findByTestId(tree.root, "triage-refreshing-banner")).toBeDefined();
    const cardTimeNodes = tree.root.findAll((inst) =>
      String(inst.props?.testID ?? "").startsWith("triage-card-time-"),
    );
    expect(cardTimeNodes.length).toBeGreaterThan(0);
    const cardTimeStyle = StyleSheet.flatten(cardTimeNodes[0]!.props.style) as {
      flexShrink?: number;
    };
    expect(cardTimeStyle.flexShrink).toBe(0);

    await act(async () => tree.unmount());
  });

  it("guards against stale slow responses overwriting newer host data in Triage and Usage", async () => {
    let resolveSlowTriage!: (v: TeamCollabTriageSnapshotOutput) => void;
    let resolveSlowUsage!: (v: TeamCollabUsageQueryOutput) => void;
    let triageCall = 0;
    let usageCall = 0;

    const macSnap = buildShowcaseTriageSnapshot("mac-studio-01");
    const euSnap = buildShowcaseTriageSnapshot("linux-runner-eu");
    const macUsage = buildShowcaseUsageOutput("mac-studio-01");
    const euUsage = buildShowcaseUsageOutput("linux-runner-eu");

    const regMac = registerTeamCollabHost(
      makeHostEntry("mac-studio-01", {
        fetchTriageSnapshot: () => {
          triageCall += 1;
          if (triageCall === 1) {
            return new Promise<TeamCollabTriageSnapshotOutput>((resolve) => {
              resolveSlowTriage = resolve;
            });
          }
          return Promise.resolve({
            ...macSnap,
            items: macSnap.items.map((it) => ({ ...it, title: "FRESH_MAC_TRIAGE" })),
          });
        },
        fetchUsageLedger: () => {
          usageCall += 1;
          if (usageCall === 1) {
            return new Promise<TeamCollabUsageQueryOutput>((resolve) => {
              resolveSlowUsage = resolve;
            });
          }
          return Promise.resolve({
            ...macUsage,
            totals: { ...macUsage.totals, totalCostUsd: 88.88 },
          });
        },
      }),
    );
    const regEu = registerTeamCollabHost(
      makeHostEntry("linux-runner-eu", {
        fetchTriageSnapshot: async () => ({
          ...euSnap,
          items: euSnap.items.map((it) => ({ ...it, title: "NEW_EU_TRIAGE" })),
        }),
        fetchUsageLedger: async () => ({
          ...euUsage,
          totals: { ...euUsage.totals, totalCostUsd: 12.34 },
        }),
      }),
    );

    let tree!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        tree = TestRenderer.create(
          React.createElement(TeamUsageScreen, {
            theme: MOCK_THEME,
            layout: DESKTOP_LAYOUT,
            host: { id: "mac-studio-01", label: "mac-studio-01" },
            params: { tab: "triage" },
            navigation: NAV,
            onOpenSettings: () => {},
          }),
        );
        await flush();
      });

      // Switch host to linux-runner-eu before mac's slow request resolves
      await act(async () => {
        findByTestId(tree.root, "team-usage-host-trigger").props.onPress();
        await flush();
      });
      await act(async () => {
        findByTestId(tree.root, "team-usage-host-option-linux-runner-eu").props.onPress();
        await flush();
      });

      // Resolve stale initial promises from host-all/mac
      await act(async () => {
        resolveSlowTriage({
          ...macSnap,
          items: macSnap.items.map((it) => ({ ...it, title: "STALE_TRIAGE_SHOULD_DROP" })),
        });
        resolveSlowUsage({
          ...macUsage,
          totals: { ...macUsage.totals, totalCostUsd: 999.99 },
        });
        await flush();
      });

      expect(collectText(tree.root)).toContain("NEW_EU_TRIAGE");
      expect(collectText(tree.root)).not.toContain("STALE_TRIAGE_SHOULD_DROP");

      await act(async () => {
        findByTestId(tree.root, "team-usage-tab-ledger").props.onPress();
        await flush();
      });
      expect(collectText(tree.root)).toContain("$12.34");
      expect(collectText(tree.root)).not.toContain("$999.99");

      await act(async () => tree.unmount());
    } finally {
      regMac.dispose();
      regEu.dispose();
    }
  });

  it("shows usage error banner with retry button on load failure", async () => {
    const regMac = registerTeamCollabHost(
      makeHostEntry("mac-studio-01", {
        fetchUsageLedger: undefined,
      }),
    );
    rpcMocks.usage.mockRejectedValueOnce(new Error("SQLite locked"));

    let tree!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        tree = TestRenderer.create(
          React.createElement(TeamUsageScreen, {
            theme: MOCK_THEME,
            layout: DESKTOP_LAYOUT,
            host: { id: "mac-studio-01", label: "mac-studio-01" },
            params: { tab: "ledger" },
            navigation: NAV,
            onOpenSettings: () => {},
          }),
        );
        await flush();
      });

      const errBanner = findByTestId(tree.root, "usage-error-banner");
      expect(collectText(errBanner)).toContain("SQLite locked");
      expect(collectText(errBanner)).toContain("Retry");

      await act(async () => tree.unmount());
    } finally {
      regMac.dispose();
    }
  });

  it("renders single openAgentAction, single-line brief without duplicate badges, and horizontal mobile filter pills in TriageView", async () => {
    const snap = buildShowcaseTriageSnapshot("mac-studio-01");
    const handoffItem = snap.handoffs[0];
    const matchingItem =
      snap.items.find((it) => it.workspaceId === handoffItem?.workspaceId) ?? snap.items[0]!;
    const triageData = {
      items: [
        {
          ...matchingItem,
          hostId: "mac-studio-01",
          hostLabel: "mac-studio-01",
          basicMode: false,
        },
      ],
      handoffs: handoffItem
        ? [{ ...handoffItem, hostId: "mac-studio-01", hostLabel: "mac-studio-01" }]
        : [],
      cacheWarmth: [],
      budgetStatuses: [],
      counts: snap.counts,
      hostStatuses: [],
      degradedHosts: [],
      snapshotsByHost: new Map(),
    };

    // Desktop: single openAgentAction + single-line · brief
    let desktopTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      desktopTree = TestRenderer.create(
        React.createElement(TriageView, {
          data: triageData,
          loading: false,
          actingMemberId: null,
          showHostBadge: true,
          navigation: NAV,
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          onRefresh: () => {},
        }),
      );
      await flush();
    });
    const openAgentButtons = desktopTree.root.findAll(
      (n) =>
        typeof n.props?.onPress === "function" &&
        n.props?.accessibilityLabel === enMessages.triage.openAgentAction &&
        n.parent?.props?.accessibilityLabel !== enMessages.triage.openAgentAction,
    );
    expect(openAgentButtons).toHaveLength(1);
    if (handoffItem) {
      const briefLine = findByTestId(desktopTree.root, "triage-right-brief-line");
      expect(briefLine.props.numberOfLines).toBe(1);
      expect(collectText(briefLine)).toContain(" · ");
      const rightBrief = findByTestId(desktopTree.root, "triage-right-brief");
      expect(
        rightBrief.findAll(
          (n) =>
            typeof n.props?.onPress === "function" &&
            n.props?.accessibilityLabel === enMessages.handoff.openPanelAction,
        ),
      ).toHaveLength(0);
    }
    await act(async () => desktopTree.unmount());

    // Mobile: horizontal ScrollView without scroll indicator
    let mobileTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      mobileTree = TestRenderer.create(
        React.createElement(TriageView, {
          data: triageData,
          loading: false,
          actingMemberId: null,
          showHostBadge: true,
          navigation: NAV,
          theme: MOCK_THEME,
          layout: MOBILE_LAYOUT,
          onRefresh: () => {},
        }),
      );
      await flush();
    });
    const filterScroll = findByTestId(mobileTree.root, "triage-filter-scroll");
    expect(filterScroll.props.horizontal).toBe(true);
    expect(filterScroll.props.showsHorizontalScrollIndicator).toBe(false);
    await act(async () => mobileTree.unmount());
  });
});
