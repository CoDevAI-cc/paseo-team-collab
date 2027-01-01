import fs from "node:fs";
import path from "node:path";
import React from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer, { act } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as previewHost from "../preview/host.js";

const toastMocks = vi.hoisted(() => ({
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));
const hostModuleBox = vi.hoisted(() => ({ current: null as typeof previewHost | null }));
hostModuleBox.current = previewHost;

vi.mock("@getpaseo/plugin/client", async () => {
  const utils = await import("./helpers/rnw-test-utils.js");
  return utils.createBotUiClientMock({ hostModuleBox });
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  const utils = await import("./helpers/rnw-test-utils.js");
  return {
    ...utils.createBotUiComponentsMock(ReactMod, RnMod, toastMocks),
    copyText: vi.fn(),
  };
});

vi.mock("../client/messages.js", () => ({
  TEAM_BOT_GRAPH_SCREEN_ID: "team-collab-bot-graph",
  useTeamCollabTranslation: () => ({
    locale: "zh-CN",
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
  translateCount: (
    t: (key: string, params?: Record<string, unknown>) => string,
    count: number,
    oneKey: string,
    manyKey: string,
  ) => t(count === 1 ? oneKey : manyKey, { count }),
}));

import { BotDigitalOfficeView } from "../client/bot-digital-office-view.js";
import { filterLiveWorkspaces, isSilentIdleBot } from "../client/bot-graph-live-model.js";
import { BotGraphScreen, buildTabCacheKey } from "../client/bot-graph-screen.js";
import { inferOrgArchetype } from "../shared/contracts.js";
import { registerTeamCollabHost } from "../client/host-registry.js";
import enLocale from "../client/locales/en.json" with { type: "json" };
import zhLocale from "../client/locales/zh-CN.json" with { type: "json" };
import { resetSidebarPreferencesForTests } from "../client/web.js";
import { buildShowcaseOfficeScenario, type ShowcaseOfficeScenario } from "../preview/showcase.js";
import { collectTextContent, findByTestIdUnique, setPlatformOs } from "./helpers/rnw-test-utils.js";

const TEST_THEME = previewHost.theme;
const LIGHT_THEME = {
  ...previewHost.theme,
  colors: {
    ...previewHost.theme.colors,
    surface0: "#f8fafc",
    surface1: "#ffffff",
    surface2: "#e2e8f0",
    foreground: "#0f172a",
    foregroundMuted: "#475569",
    border: "#cbd5e1",
  },
};

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
  }
}

describe("PR 3-2 BotDigitalOfficeView & integration", () => {
  beforeEach(() => {
    setPlatformOs("web");
    resetSidebarPreferencesForTests();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("renders 2.5D isometric SVG on Web desktop for all 6 sanitized scenarios", () => {
    const scenarios: ShowcaseOfficeScenario[] = [
      "single",
      "flat",
      "hub_spoke",
      "hybrid",
      "overflow",
      "presence",
    ];
    scenarios.forEach((scenario) => {
      const topology = buildShowcaseOfficeScenario("mac-studio-01", scenario);
      let tree!: TestRenderer.ReactTestRenderer;
      act(() => {
        tree = TestRenderer.create(
          <BotDigitalOfficeView
            topology={topology}
            selectedKey={null}
            containerWidth={1280}
            theme={scenario === "hub_spoke" ? LIGHT_THEME : TEST_THEME}
            onSelect={vi.fn()}
          />,
        );
      });
      const svgNodes = tree.root.findAll(
        (n) => n.type === "svg" && n.props?.["data-testid"] === "office-iso-svg",
      );
      expect(svgNodes, `scenario=${scenario}`).toHaveLength(1);
      expect(tree.root.findAll((n) => n.props?.testID === "office-fallback-list")).toHaveLength(0);
      expect(svgNodes[0]!.props.viewBox).toMatch(/^-?\d+(\.\d+)? -?\d+(\.\d+)? \d+/);
      act(() => tree.unmount());
    });
  });

  it("renders overflow desks (+N subagents, +M duty lounge) and pantry in overflow scenario", () => {
    const topology = buildShowcaseOfficeScenario("mac-studio-01", "overflow");
    const onSelect = vi.fn();
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={topology}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={onSelect}
        />,
      );
    });

    const subOverflow = tree.root.findAll(
      (n) =>
        typeof n.props?.["data-testid"] === "string" &&
        n.props["data-testid"].startsWith("office-slot-subagent_overflow-"),
    );
    const botOverflow = tree.root.findAll(
      (n) =>
        typeof n.props?.["data-testid"] === "string" &&
        n.props["data-testid"].startsWith("office-slot-duty_lounge_overflow-"),
    );
    expect(subOverflow.length).toBeGreaterThanOrEqual(1);
    expect(botOverflow.length).toBeGreaterThanOrEqual(1);
    expect(
      tree.root.findAll((n) => n.props?.["data-testid"] === "office-room-room:pantry"),
    ).toHaveLength(1);

    // Clicking a visible bot desk selects it for the detail drawer
    const desk = tree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-bot-desk-office-ov-1",
    )[0]!;
    act(() => {
      (desk.props as { onClick: () => void }).onClick();
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]![0]).toMatchObject({
      kind: "bot",
      bot: { botId: "office-ov-1" },
    });

    act(() => tree.unmount());
  });

  it("falls back to list cards on non-web platforms and narrow viewports (<= 390px)", () => {
    const topology = buildShowcaseOfficeScenario("mac-studio-01", "presence");

    // 1. Web at exact 390px narrow breakpoint
    let narrowTree!: TestRenderer.ReactTestRenderer;
    act(() => {
      narrowTree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={topology}
          selectedKey={null}
          containerWidth={390}
          theme={TEST_THEME}
          onSelect={vi.fn()}
        />,
      );
    });
    expect(findByTestIdUnique(narrowTree.root, "office-fallback-list")).toBeDefined();
    expect(narrowTree.root.findAll((n) => n.type === "svg")).toHaveLength(0);
    act(() => narrowTree.unmount());

    // 2. Native platform (ios) even on wide screen
    setPlatformOs("ios");
    let nativeTree!: TestRenderer.ReactTestRenderer;
    act(() => {
      nativeTree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={topology}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={vi.fn()}
        />,
      );
    });
    expect(findByTestIdUnique(nativeTree.root, "office-fallback-list")).toBeDefined();
    expect(nativeTree.root.findAll((n) => n.type === "svg")).toHaveLength(0);
    act(() => nativeTree.unmount());
  });

  it("keeps roomPresence strictly non-interactive and leaks zero extra fields in SVG and fallback modes", () => {
    const base = buildShowcaseOfficeScenario("mac-studio-01", "presence");
    const secretSentinel = "SUPER_SECRET_TASK_TITLE_999";
    const poisonedTopology = {
      ...base,
      roomPresence: [
        {
          roomKey: "member:lin",
          memberDisplayName: "Lin Zhao",
          activeCount: 4,
          blockedCount: 1,
          hasPendingReply: true,
          taskTitle: secretSentinel,
          secretToken: "tok_leaked_xyz",
        } as never,
      ],
    };
    const onSelect = vi.fn();

    // Desktop SVG mode
    let webTree!: TestRenderer.ReactTestRenderer;
    act(() => {
      webTree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={poisonedTopology}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={onSelect}
        />,
      );
    });
    const frostedSvg = webTree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-private-room-member:lin",
    )[0]!;
    expect(frostedSvg.props["aria-disabled"]).toBe("true");
    expect(frostedSvg.props.onClick).toBeUndefined();
    expect(frostedSvg.props.onPress).toBeUndefined();
    expect(frostedSvg.props.style?.pointerEvents).toBe("none");
    const webAllText = collectTextContent(webTree.root).join(" ");
    // 2F frosted room is strictly aggregate-only and never leaks member names or secret fields
    expect(webAllText).not.toContain(secretSentinel);
    expect(webAllText).not.toContain("tok_leaked_xyz");
    expect(webAllText).not.toContain("Lin Zhao");
    act(() => webTree.unmount());

    // Narrow / fallback card mode
    let cardTree!: TestRenderer.ReactTestRenderer;
    act(() => {
      cardTree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={poisonedTopology}
          selectedKey={null}
          containerWidth={390}
          theme={TEST_THEME}
          onSelect={onSelect}
        />,
      );
    });
    const frostedCard = findByTestIdUnique(cardTree.root, "office-private-card-member:lin");
    expect(frostedCard.props["aria-disabled"]).toBe(true);
    expect(frostedCard.props.accessibilityState?.disabled).toBe(true);
    expect(frostedCard.props.onPress).toBeUndefined();
    expect(frostedCard.props.onClick).toBeUndefined();
    const cardAllText = collectTextContent(cardTree.root).join(" ");
    expect(cardAllText).not.toContain(secretSentinel);
    expect(cardAllText).not.toContain("tok_leaked_xyz");
    expect(cardAllText).toContain("Lin Zhao");
    expect(onSelect).not.toHaveBeenCalled();
    act(() => cardTree.unmount());
  });

  it("hides empty/single-host groupBy dimensions and safely falls back when selected dim disappears", () => {
    const singleHost = buildShowcaseOfficeScenario("mac-studio-01", "flat");
    const multiHost = buildShowcaseOfficeScenario("mac-studio-01", "hub_spoke");

    // Multi-host shows host dimension
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={multiHost}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          initialGroupBy="host"
          onSelect={vi.fn()}
        />,
      );
    });
    expect(findByTestIdUnique(tree.root, "office-groupby-host")).toBeDefined();
    expect(
      (
        findByTestIdUnique(tree.root, "office-groupby-host").props as {
          accessibilityState?: { selected?: boolean };
        }
      ).accessibilityState?.selected,
    ).toBe(true);

    // Switching topology to single-host hides host option and falls back safely
    act(() => {
      tree.update(
        <BotDigitalOfficeView
          topology={singleHost}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          initialGroupBy="host"
          onSelect={vi.fn()}
        />,
      );
    });
    expect(tree.root.findAll((n) => n.props?.testID === "office-groupby-host")).toHaveLength(0);
    expect(findByTestIdUnique(tree.root, "office-groupby-team")).toBeDefined();
    act(() => tree.unmount());
  });

  it("sends viewerHostId in getBotTopology RPC calls from BotGraphScreen and opens drawer on desk click", async () => {
    const presencePayload = buildShowcaseOfficeScenario("host-alpha", "presence");
    const getBotTopology = vi.fn(async (_input?: unknown) => presencePayload);
    const reg = registerTeamCollabHost({
      hostId: "host-alpha",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology,
    });
    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "host-alpha", label: "Acme Alpha" } as never}
            layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
            params={{ hostId: "host-alpha", actorMemberId: "alice", viewMode: "office" }}
          />,
        );
        await flush();
      });

      expect(getBotTopology).toHaveBeenCalled();
      expect(getBotTopology.mock.calls[0]![0]).toMatchObject({
        viewerHostId: "host-alpha",
        mode: "live",
      });

      const desk = tree.root.findAll(
        (n) => n.props?.["data-testid"] === "office-bot-desk-office-pres-lead",
      )[0]!;
      await act(async () => {
        (desk.props as { onClick: () => void }).onClick();
        await flush();
      });
      expect(findByTestIdUnique(tree.root, "bot-graph-detail-drawer")).toBeDefined();

      await act(async () => tree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("passes zero-hardcoding and forbidden-dependency static scan on client/bot-digital-office-view.tsx", () => {
    const filePath = path.resolve(process.cwd(), "client/bot-digital-office-view.tsx");
    const source = fs.readFileSync(filePath, "utf8");

    expect(source).not.toMatch(/react-native-svg/i);
    expect(source).not.toMatch(/from\s+["']three["']/i);
    expect(source).not.toMatch(/<canvas/i);
    expect(source).not.toMatch(/15\s*[x×*]\s*14/);
    expect(source).not.toMatch(/\bOX\s*=\s*548\b/);
    expect(source).not.toMatch(/\b(ez-dev1|ez-dev2|jerry|lark-c8a5d3)\b/i);
    expect(source).toContain("computeOfficeLayout");
    expect(source).toContain('Platform.OS !== "web"');
  });

  it("maintains symmetric en/zh-CN office i18n keys with clean terminology", () => {
    const enBg = enLocale.botGraph as Record<string, string>;
    const zhBg = zhLocale.botGraph as Record<string, string>;
    const enOfficeKeys = Object.keys(enBg)
      .filter((k) => k.startsWith("office"))
      .sort();
    const zhOfficeKeys = Object.keys(zhBg)
      .filter((k) => k.startsWith("office"))
      .sort();
    expect(enOfficeKeys).toEqual(zhOfficeKeys);

    const cjkRe = /[\u4e00-\u9fff]/;
    const forbiddenZhRe = /\b(Bot|Owner|Agent|P0|P1)\b/;
    const bareIdRe = /\b(wks|bot|srv)_[a-zA-Z0-9]{4,}\b/;

    enOfficeKeys.forEach((key) => {
      expect(cjkRe.test(enBg[key]!), `en botGraph.${key} must not contain CJK`).toBe(false);
      expect(bareIdRe.test(enBg[key]!), `en botGraph.${key} must not contain bare ID`).toBe(false);
      expect(forbiddenZhRe.test(zhBg[key]!), `zh botGraph.${key} has forbidden term`).toBe(false);
      expect(bareIdRe.test(zhBg[key]!), `zh botGraph.${key} must not contain bare ID`).toBe(false);
    });

    expect(zhBg.officeRoomPrivate).toBe("闭门办公");
    expect(enBg.officeRoomPrivate).toBe("Private Room");
    expect(zhBg.officeGroupByTeam).toBe("按团队");
    expect(zhBg.officeGroupByMember).toBe("按成员");
    expect(zhBg.officeGroupByHost).toBe("按主机");
    expect(enBg.officeRoomMembersCountOne).toBe("1 assistant");
    expect(enBg.officeRoomSubagentsCountOne).toBe("1 subagent");
    expect(enBg.officeSummaryRoomsOne).toBe("1 room");
    expect(enBg.officeSummarySubagentsCountOne).toBe("1 subagent");
    expect(enBg.officeBadgeApprovalShortOne).toBe("{{count}} approval");
    expect(enBg.officeBadgeApprovalShort).toBe("{{count}} approvals");
    expect(zhBg.officeBadgeApprovalShortOne).toBe("{{count}} 待审批");
    expect(zhBg.officeBadgeApprovalShort).toBe("{{count}} 待审批");
    expect(enBg).not.toHaveProperty("officeGroupByLabel");
    expect(enBg.officeRoomDutyLounge).toBe("Duty Lounge");
    expect(zhBg.officeRoomDutyLounge).toBe("值班休息室");
    expect(enBg.officeRoomDutyLoungeFoldedOne).toBe("1 assistant folded");
    expect(enBg.officeRoomDutyLoungeFolded).toBe("{{count}} assistants folded");
    expect(enBg.officeRoomPantry).toBe("Shared Pantry · Idle");
    expect(zhBg.officeRoomPantry).toBe("公共茶水间 · 空闲");
    expect(enBg.officeRoomPrivateSubtitle).toBe("Busy status only; details hidden");
    expect(zhBg.officeFallbackHint).toContain("精简列表视图");
    expect(zhBg.officeFallbackHint).not.toContain("非网页列表视图");
    expect(enBg).not.toHaveProperty("officeSummaryIdle");
  });

  it("matches Flow Graph inferOrgArchetype across scenarios, aligns threadSummaries, deduplicates lounge pill, marks paused pantry bots, and sets pointerEvents none on non-interactive badges", () => {
    const expectedArchetypes: Array<[ShowcaseOfficeScenario, string]> = [
      ["single", "botGraph.archetypeSingle"],
      ["flat", "botGraph.archetypeFlat"],
      ["hub_spoke", "botGraph.archetypeHubSpoke"],
      ["hybrid", "botGraph.archetypeHybrid"],
      ["presence", "botGraph.archetypeHubSpoke"],
    ];

    expectedArchetypes.forEach(([scenario, expectedKey]) => {
      const topo = buildShowcaseOfficeScenario("mac-studio-01", scenario);
      const liveWs = filterLiveWorkspaces(topo.workspaceGroups).visible;
      const liveBots = topo.bots.filter((b) => !b.hidden && !isSilentIdleBot(b, liveWs));
      const inferred = inferOrgArchetype({ bots: liveBots, edges: topo.edges }).archetype;

      let tree!: TestRenderer.ReactTestRenderer;
      act(() => {
        tree = TestRenderer.create(
          <BotDigitalOfficeView
            topology={topo}
            selectedKey={null}
            containerWidth={1280}
            theme={TEST_THEME}
            onSelect={vi.fn()}
          />,
        );
      });
      const pillText = collectTextContent(
        findByTestIdUnique(tree.root, "office-archetype-pill"),
      ).join(" ");
      expect(pillText, `scenario=${scenario} inferred=${inferred}`).toBe(expectedKey);
      act(() => tree.unmount());
    });

    // presence CTO thread consistency (no needs_input + 0 active threads contradiction)
    const presence = buildShowcaseOfficeScenario("mac-studio-01", "presence");
    const cto = presence.bots.find((b) => b.botId === "office-pres-eng")!;
    expect(cto.needsReplyThreadCount).toBe(1);
    expect(cto.threadSummaries.length).toBeGreaterThanOrEqual(1);
    expect(cto.activeThreadCount).toBe(cto.threadSummaries.length);
    expect(cto.threadSummaries.some((th) => th.needsReply)).toBe(true);

    // hub_spoke OPS pending permission consistency & amber approval badge + non-clickable outgoing pointerEvents: none
    const hub = buildShowcaseOfficeScenario("mac-studio-01", "hub_spoke");
    const ops = hub.bots.find((b) => b.botId === "office-ops")!;
    expect(ops.waitingPermissionCount).toBe(1);
    expect(ops.pendingPermissions).toHaveLength(1);
    expect(ops.threadSummaries.some((th) => th.runtimeStatus === "waiting_permission")).toBe(true);

    let hubTree!: TestRenderer.ReactTestRenderer;
    act(() => {
      hubTree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={hub}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={vi.fn()}
        />,
      );
    });
    const opsStatus = hubTree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-badge-status-office-ops",
    )[0]!;
    expect(collectTextContent(opsStatus).join(" ")).toContain(
      "botGraph.officeBadgeApprovalShortOne",
    );
    const nonClickSchedule = hubTree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-badge-schedule-office-coord",
    )[0]!;
    expect(nonClickSchedule.props.style?.pointerEvents).toBe("none");
    const nonClickOutgoing = hubTree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-badge-outgoing-office-eng",
    )[0]!;
    expect(nonClickOutgoing.props.style?.pointerEvents).toBe("none");
    act(() => hubTree.unmount());

    // subagent waiting_permission fallback renders approval badge with statusWarning
    const subagentApprovalTopology: typeof hub = {
      ...hub,
      workspaceGroups: [
        {
          nodeKey: "ws:ws-approval",
          workspaceId: "ws-approval",
          name: "Approval Workspace",
          projectName: "Acme",
          displayLabel: "Approval Workspace",
          branch: "main",
          ownerId: null,
          ownerName: null,
          activeAgents: [
            {
              nodeKey: "agent:ag-approval-sub",
              agentId: "ag-approval-sub",
              title: "Approval Subagent",
              ownerBotId: null,
              workspaceId: "ws-approval",
              runtimeStatus: "waiting_permission",
              isArchived: false,
              pendingPermissions: [],
              relatedTaskIds: [],
              lastActivityAt: null,
            },
          ],
          archivedAgents: [],
          archivedCount: 0,
        },
      ],
    };
    let subTree!: TestRenderer.ReactTestRenderer;
    act(() => {
      subTree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={subagentApprovalTopology}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={vi.fn()}
        />,
      );
    });
    const subStatus = subTree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-badge-status-ag-approval-sub",
    )[0]!;
    expect(collectTextContent(subStatus).join(" ")).toContain(
      "botGraph.officeBadgeApprovalShortOne",
    );
    const subRect = subStatus.findAll((n) => n.type === "rect")[0]!;
    expect(subRect.props.fill).toBe(TEST_THEME.colors.statusWarning);
    act(() => subTree.unmount());

    // overflow removes duplicate interior duty_lounge capsule
    const overflow = buildShowcaseOfficeScenario("mac-studio-01", "overflow");
    let ovTree!: TestRenderer.ReactTestRenderer;
    act(() => {
      ovTree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={overflow}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={vi.fn()}
        />,
      );
    });
    expect(
      ovTree.root.findAll(
        (n) =>
          typeof n.props?.["data-testid"] === "string" &&
          n.props["data-testid"].startsWith("office-overflow-pill-duty_lounge_overflow-"),
      ),
    ).toHaveLength(0);
    expect(
      ovTree.root.findAll((n) => n.props?.["data-testid"] === "office-room-sign-room:duty-lounge"),
    ).toHaveLength(1);
    act(() => ovTree.unmount());

    // hybrid paused bot in pantry displays paused pill
    const hybrid = buildShowcaseOfficeScenario("mac-studio-01", "hybrid");
    let hybTree!: TestRenderer.ReactTestRenderer;
    act(() => {
      hybTree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={hybrid}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={vi.fn()}
        />,
      );
    });
    expect(
      hybTree.root.findAll(
        (n) => n.props?.["data-testid"] === "office-badge-paused-office-hyb-archive",
      ),
    ).toHaveLength(1);
    act(() => hybTree.unmount());
  });

  it("never leaks remote hostId as viewerHostId across host switches, refresh, and tabs; isolates cache by viewerHostId", async () => {
    expect(buildTabCacheKey("host-beta", "host-alpha", "alice", "live", false)).not.toBe(
      buildTabCacheKey("host-beta", "host-gamma", "alice", "live", false),
    );
    expect(buildTabCacheKey("host-beta", null, "alice", "live", false)).not.toBe(
      buildTabCacheKey("host-beta", "host-alpha", "alice", "live", false),
    );

    const alphaCalls: Array<Record<string, unknown>> = [];
    const betaCalls: Array<Record<string, unknown>> = [];
    const alphaPayload = buildShowcaseOfficeScenario("host-alpha", "presence");
    const betaPayload = buildShowcaseOfficeScenario("host-beta", "hub_spoke");

    const regAlpha = registerTeamCollabHost({
      hostId: "host-alpha",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: vi.fn(async (input?: unknown) => {
        alphaCalls.push((input ?? {}) as Record<string, unknown>);
        return alphaPayload;
      }),
    });
    const regBeta = registerTeamCollabHost({
      hostId: "host-beta",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: vi.fn(async (input?: unknown) => {
        betaCalls.push((input ?? {}) as Record<string, unknown>);
        return betaPayload;
      }),
    });

    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={TEST_THEME}
            host={{ id: "host-alpha", label: "Alpha Local" } as never}
            layout={{ compact: false, platform: "web", width: 1440, height: 900 } as never}
            params={{ hostId: "host-alpha", actorMemberId: "alice", viewMode: "office" }}
          />,
        );
        await flush();
      });

      expect(alphaCalls.length).toBeGreaterThan(0);
      expect(alphaCalls[0]!.viewerHostId).toBe("host-alpha");

      // Switch to remote host-beta -> viewerHostId MUST remain local host-alpha
      await act(async () => {
        const pill = findByTestIdUnique(tree.root, "bot-graph-host-pill-host-beta");
        (pill.props as { onPress: () => void }).onPress();
        await flush();
      });
      expect(betaCalls.length).toBeGreaterThan(0);
      betaCalls.forEach((call) => {
        expect(call.viewerHostId).toBe("host-alpha");
        expect(call.viewerHostId).not.toBe("host-beta");
      });

      // Switch to triggers tab on host-beta -> viewerHostId MUST remain host-alpha
      await act(async () => {
        const tabs = tree.root.findAll((n) => typeof n.props?.onPress === "function");
        const trigBtn = tabs.find((n) =>
          collectTextContent(n).join(" ").includes("botGraph.tabTriggers"),
        );
        expect(trigBtn).toBeDefined();
        (trigBtn!.props as { onPress: () => void }).onPress();
        await flush();
      });
      expect(betaCalls.some((c) => c.mode === "triggers" && c.viewerHostId === "host-alpha")).toBe(
        true,
      );

      // Switch to history tab on host-beta -> viewerHostId MUST remain host-alpha
      await act(async () => {
        const tabs = tree.root.findAll((n) => typeof n.props?.onPress === "function");
        const histBtn = tabs.find((n) =>
          collectTextContent(n).join(" ").includes("botGraph.tabHistory"),
        );
        expect(histBtn).toBeDefined();
        (histBtn!.props as { onPress: () => void }).onPress();
        await flush();
      });
      expect(
        betaCalls.some((c) => c.mode === "history_30d" && c.viewerHostId === "host-alpha"),
      ).toBe(true);

      // Manual refresh -> viewerHostId MUST remain host-alpha
      const prevCount = betaCalls.length;
      await act(async () => {
        const refreshBtn = tree.root.findAll(
          (n) => n.props?.accessibilityLabel === "botGraph.refreshAction",
        )[0]!;
        (refreshBtn.props as { onPress: () => void }).onPress();
        await flush();
      });
      expect(betaCalls.length).toBeGreaterThan(prevCount);
      betaCalls.forEach((call) => {
        expect(call.viewerHostId).toBe("host-alpha");
      });

      await act(async () => tree.unmount());
    } finally {
      regAlpha.dispose();
      regBeta.dispose();
    }
  });

  it("supports keyboard activation, sibling non-bubbling badges, overflow selection, doorway states, and fallback tab selection", async () => {
    const hub = buildShowcaseOfficeScenario("mac-studio-01", "hub_spoke");
    const onSelect = vi.fn();
    const onOpenBotSchedules = vi.fn();
    const onOpenBotBlockedTasks = vi.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={hub}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={onSelect}
          onOpenBotSchedules={onOpenBotSchedules}
          onOpenBotBlockedTasks={onOpenBotBlockedTasks}
        />,
      );
    });

    // 1. Unified label overlay renders after geometry
    const overlay = tree.root.findAll((n) => n.props?.["data-testid"] === "office-label-overlay");
    expect(overlay).toHaveLength(1);

    // 2. Desk keyboard Enter / Space activation
    const desk = tree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-bot-desk-office-coord",
    )[0]!;
    const prevDef = vi.fn();
    act(() => {
      (
        desk.props as { onKeyDown: (ev: { key: string; preventDefault: () => void }) => void }
      ).onKeyDown({
        key: "Enter",
        preventDefault: prevDef,
      });
      (
        desk.props as { onKeyDown: (ev: { key: string; preventDefault: () => void }) => void }
      ).onKeyDown({
        key: " ",
        preventDefault: prevDef,
      });
    });
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(prevDef).toHaveBeenCalledTimes(2);

    // 3. Clickable schedule & blocked badges are siblings (NOT nested inside desk role="button")
    const schedBadge = tree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-badge-schedule-office-coord",
    )[0]!;
    expect(schedBadge.props.role).toBe("button");
    expect(
      desk.findAll((n) => n.props?.["data-testid"] === "office-badge-schedule-office-coord"),
    ).toHaveLength(0);
    onSelect.mockClear();
    const stopProp = vi.fn();
    act(() => {
      (schedBadge.props as { onClick: (ev: { stopPropagation: () => void }) => void }).onClick({
        stopPropagation: stopProp,
      });
      (
        schedBadge.props as { onKeyDown: (ev: { key: string; preventDefault: () => void }) => void }
      ).onKeyDown({
        key: "Enter",
        preventDefault: vi.fn(),
      });
    });
    expect(stopProp).toHaveBeenCalledTimes(1);
    expect(onOpenBotSchedules).toHaveBeenCalledTimes(2);
    expect(onSelect).not.toHaveBeenCalled();

    const blockedHub = {
      ...hub,
      bots: hub.bots.map((b) =>
        b.botId === "office-ops"
          ? { ...b, outgoingSummary: { workspaceCount: 0, agentCount: 0, blockedCount: 2 } }
          : b,
      ),
    };
    act(() => {
      tree.update(
        <BotDigitalOfficeView
          topology={blockedHub}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={onSelect}
          onOpenBotSchedules={onOpenBotSchedules}
          onOpenBotBlockedTasks={onOpenBotBlockedTasks}
        />,
      );
    });
    const blockedBadge = tree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-badge-outgoing-office-ops",
    )[0]!;
    expect(blockedBadge.props.role).toBe("button");
    const opsDesk = tree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-bot-desk-office-ops",
    )[0]!;
    expect(
      opsDesk.findAll((n) => n.props?.["data-testid"] === "office-badge-outgoing-office-ops"),
    ).toHaveLength(0);
    act(() => {
      (blockedBadge.props as { onClick: (ev: { stopPropagation: () => void }) => void }).onClick({
        stopPropagation: vi.fn(),
      });
      (
        blockedBadge.props as {
          onKeyDown: (ev: { key: string; preventDefault: () => void }) => void;
        }
      ).onKeyDown({
        key: " ",
        preventDefault: vi.fn(),
      });
    });
    expect(onOpenBotBlockedTasks).toHaveBeenCalledTimes(2);
    expect(onSelect).not.toHaveBeenCalled();

    // 4. Open doorway renders threshold strip
    const openDoors = tree.root.findAll(
      (n) =>
        typeof n.props?.["data-testid"] === "string" &&
        n.props["data-testid"].startsWith("office-door-open-"),
    );
    expect(openDoors.length).toBeGreaterThanOrEqual(1);
    act(() => tree.unmount());

    // 5. Closed frosted doorway renders closed door leaf for presence scenario
    const presence = buildShowcaseOfficeScenario("mac-studio-01", "presence");
    act(() => {
      tree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={presence}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={vi.fn()}
        />,
      );
    });
    const closedDoor = tree.root.findAll(
      (n) => n.props?.["data-testid"] === "office-door-closed-member:lin",
    );
    expect(closedDoor).toHaveLength(1);
    act(() => tree.unmount());

    // 6. Overflow desk click selects first folded item
    const overflow = buildShowcaseOfficeScenario("mac-studio-01", "overflow");
    const onOverflowSelect = vi.fn();
    act(() => {
      tree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={overflow}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          onSelect={onOverflowSelect}
        />,
      );
    });
    const overflowDesk = tree.root.findAll(
      (n) =>
        typeof n.props?.["data-testid"] === "string" &&
        n.props["data-testid"].startsWith("office-slot-duty_lounge_overflow-"),
    )[0]!;
    act(() => {
      (overflowDesk.props as { onClick: () => void }).onClick();
    });
    expect(onOverflowSelect).toHaveBeenCalledTimes(1);
    expect(onOverflowSelect.mock.calls[0]![0].kind).toBe("bot");
    act(() => tree.unmount());

    // 7. hiddenDimensions fallback sets accessibilityState.selected === true on effective tab (compact/fallback mode)
    const singleHost = buildShowcaseOfficeScenario("mac-studio-01", "flat");
    await act(async () => {
      tree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={singleHost}
          selectedKey={null}
          containerWidth={1280}
          theme={TEST_THEME}
          initialGroupBy="host"
          onSelect={vi.fn()}
        />,
      );
      await flush();
    });
    expect(
      (
        findByTestIdUnique(tree.root, "office-groupby-team").props as {
          accessibilityState?: { selected?: boolean };
        }
      ).accessibilityState?.selected,
    ).toBe(true);
    act(() => tree.unmount());
  });

  it("uses OfficeFallbackList at 412px or compact=true, aligns archetype via thread/task resolver, and disambiguates duplicate worker names", () => {
    const base = buildShowcaseOfficeScenario("mac-studio-01", "hub_spoke");

    // 412px narrow Web viewport must render fallback list (not isometric SVG)
    let narrow412!: TestRenderer.ReactTestRenderer;
    act(() => {
      narrow412 = TestRenderer.create(
        <BotDigitalOfficeView
          topology={base}
          selectedKey={null}
          containerWidth={412}
          theme={TEST_THEME}
          onSelect={vi.fn()}
        />,
      );
    });
    expect(narrow412.root.findAll((n) => n.props?.testID === "office-fallback-list")).toHaveLength(
      1,
    );
    expect(narrow412.root.findAll((n) => n.props?.testID === "office-iso-stage")).toHaveLength(0);
    act(() => narrow412.unmount());

    // compact=true forces fallback list even on wide containerWidth
    let compactWide!: TestRenderer.ReactTestRenderer;
    act(() => {
      compactWide = TestRenderer.create(
        <BotDigitalOfficeView
          topology={base}
          selectedKey={null}
          containerWidth={1280}
          compact
          theme={TEST_THEME}
          onSelect={vi.fn()}
        />,
      );
    });
    expect(
      compactWide.root.findAll((n) => n.props?.testID === "office-fallback-list"),
    ).toHaveLength(1);
    expect(compactWide.root.findAll((n) => n.props?.testID === "office-iso-stage")).toHaveLength(0);
    act(() => compactWide.unmount());

    // thread:/task: collaboration edges resolve identically to BotGraphLiveView archetype badge
    const flatBase = buildShowcaseOfficeScenario("mac-studio-01", "flat");
    const [b1, b2] = flatBase.bots.filter((b) => b.hidden !== true);
    if (b1 && b2) {
      const threadEdgeTopo = {
        ...flatBase,
        bots: [b1, b2],
        threads: [
          {
            nodeKey: "thread:thr-link-1",
            threadId: "thr-link-1",
            botId: b1.botId,
            agentId: "ag-link-1",
            title: "Delegate thread",
            kind: "human" as const,
            isPrimary: true,
            lifecycleState: "active" as const,
            runtimeStatus: "running" as const,
            needsReply: false,
            triggerSource: "member" as const,
            waitingSince: null,
            waitingDurationMs: null,
            lastActivityAt: "2027-01-01T00:00:00.000Z",
            taskCount: 1,
            outboundCount: 1,
            foldedTaskCount: 0,
            isExpanded: false,
            relatedRootTaskIds: [],
          },
        ],
        edges: [
          {
            edgeKey: "delegation:thread:thr-link-1->bot:" + b2.botId,
            fromNodeKey: "thread:thr-link-1",
            toNodeKey: b2.nodeKey,
            kind: "delegation" as const,
            window: "live" as const,
            count: 3,
            severity: "normal" as const,
            rootTaskIds: [],
            items: [],
          },
        ],
      };
      let archTree!: TestRenderer.ReactTestRenderer;
      act(() => {
        archTree = TestRenderer.create(
          <BotDigitalOfficeView
            topology={threadEdgeTopo}
            selectedKey={null}
            containerWidth={1280}
            theme={TEST_THEME}
            onSelect={vi.fn()}
          />,
        );
      });
      const badgeText = collectTextContent(
        archTree.root.find((n) => n.props?.testID === "office-archetype-pill"),
      ).join(" ");
      expect(badgeText).toContain("botGraph.archetypeHubSpoke");
      act(() => archTree.unmount());
    }

    // Duplicate worker names disambiguate with branch suffix
    const ws1 = base.workspaceGroups[0]!;
    const ws2 = base.workspaceGroups[1]!;
    const dupTopo = {
      ...base,
      workspaceGroups: [
        {
          ...ws1,
          branch: "feat/theme-vars",
          activeAgents: [
            {
              ...ws1.activeAgents[0]!,
              agentId: "ag-dup-1",
              workspaceId: ws1.workspaceId,
              ownerBotId: null,
              title: "atlas-shell worker",
              isArchived: false,
            },
          ],
        },
        {
          ...ws2,
          branch: "feat/task-panel",
          activeAgents: [
            {
              ...ws2.activeAgents[0]!,
              agentId: "ag-dup-2",
              workspaceId: ws2.workspaceId,
              ownerBotId: null,
              title: "atlas-shell worker",
              isArchived: false,
            },
            {
              ...ws2.activeAgents[0]!,
              agentId: "ag-dup-3",
              workspaceId: ws2.workspaceId,
              ownerBotId: null,
              title: "atlas-shell worker",
              isArchived: false,
            },
          ],
        },
      ],
    };
    let dupTree!: TestRenderer.ReactTestRenderer;
    act(() => {
      dupTree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={dupTopo}
          selectedKey={null}
          containerWidth={390}
          theme={TEST_THEME}
          onSelect={vi.fn()}
        />,
      );
    });
    const slot1 = collectTextContent(
      dupTree.root.find((n) => n.props?.testID === "office-fallback-slot-ag-dup-1"),
    ).join(" ");
    const slot2 = collectTextContent(
      dupTree.root.find((n) => n.props?.testID === "office-fallback-slot-ag-dup-2"),
    ).join(" ");
    const slot3 = collectTextContent(
      dupTree.root.find((n) => n.props?.testID === "office-fallback-slot-ag-dup-3"),
    ).join(" ");
    expect(slot1).toContain("atlas-shell worker · feat/theme-vars");
    expect(slot2).toContain("atlas-shell worker · feat/task-panel #1");
    expect(slot3).toContain("atlas-shell worker · feat/task-panel #2");
    act(() => dupTree.unmount());
  });
});
