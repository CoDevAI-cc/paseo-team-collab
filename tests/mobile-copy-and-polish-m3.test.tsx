import React, { act } from "react";
import { StyleSheet } from "react-native";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
import { BotCommandCenterDelegateModal } from "../client/bot-command-center-delegate-modal.js";
import { BotCommandCenterTaskPanel } from "../client/bot-command-center-task-panel.js";
import { buildCommandCenterPalette } from "../client/bot-command-center-theme.js";
import { BotDigitalOfficeView } from "../client/bot-digital-office-view.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { buildShowcaseBotTopology } from "../preview/showcase.js";
import {
  capturePlatformAndWindow,
  restorePlatformAndWindow,
  setPlatformOs,
} from "./helpers/rnw-test-utils.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const localeBox = vi.hoisted(() => ({ current: "en" as "en" | "zh-CN" }));

function lookupLocale(
  dict: Record<string, unknown>,
  key: string,
  params?: Record<string, string | number>,
): string {
  const parts = key.split(".");
  let cursor: unknown = dict;
  for (const part of parts) {
    if (cursor && typeof cursor === "object" && part in (cursor as Record<string, unknown>)) {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  let text = typeof cursor === "string" ? cursor : key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{{${k}}}`, String(v));
    }
  }
  return text;
}

vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: vi.fn(async () => {}),
  useHosts: () => [{ serverId: "mac-studio-01", label: "m4", status: "online" }],
  useSettings: () => ({
    status: "ready",
    values: { webBaseUrl: "https://paseo.example.com" },
    revision: "1",
  }),
  useTranslation: () => {
    const dict = localeBox.current === "zh-CN" ? zhCN : enMessages;
    return {
      locale: localeBox.current,
      t: (key: string, params?: Record<string, string | number>) =>
        lookupLocale(dict as Record<string, unknown>, key, params),
    };
  },
  defineTranslations: <T,>(cfg: T) => cfg,
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  return {
    Icon: ({ name }: { name?: string }) =>
      ReactMod.createElement(RnMod.View, { testID: `icon-${name ?? "svg"}` }),
    Loading: () => ReactMod.createElement(RnMod.View, { testID: "loading" }),
    ScrollView: ({ children, ...rest }: { children?: React.ReactNode }) =>
      ReactMod.createElement("MockScrollView", rest, children),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    Modal: Object.assign(
      ({ children, open }: { open?: boolean; children?: React.ReactNode }) =>
        open ? ReactMod.createElement(RnMod.View, { testID: "cc-mock-modal" }, children) : null,
      {
        Content: ({ children, ...rest }: { children?: React.ReactNode }) =>
          ReactMod.createElement(RnMod.View, rest, children),
      },
    ),
    copyText: () => {},
    useToast: () => ({ show: vi.fn() }),
  };
});

const DARK_THEME: PluginTheme = {
  colors: {
    surface0: "#0e1116",
    surface1: "#151a22",
    surface2: "#1d2430",
    border: "#2a3342",
    foreground: "#f1f5f9",
    foregroundMuted: "#94a3b8",
    accent: "#58a6ff",
    accentForeground: "#0b1220",
    statusSuccess: "#34d399",
    statusWarning: "#fbbf24",
    statusDanger: "#f87171",
  },
} as PluginTheme;

const SNAPSHOT = capturePlatformAndWindow();

function findByTestId(root: ReactTestInstance, testID: string): ReactTestInstance {
  const match = root.findAll((n) => n.props?.testID === testID)[0];
  if (!match) {
    throw new Error(`Unable to find testID=${testID}`);
  }
  return match;
}

function findAllByTestId(root: ReactTestInstance, testID: string): ReactTestInstance[] {
  return root.findAll((n) => n.props?.testID === testID);
}

function collectText(node: ReactTestInstance): string {
  return node
    .findAll((n) => typeof n.props?.children === "string" || typeof n.props?.children === "number")
    .map((n) => String(n.props.children))
    .join(" ");
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("PR-M3 mobile copy hygiene and polish", () => {
  afterEach(() => {
    localeBox.current = "en";
    resetTeamCollabHostRegistry();
    restorePlatformAndWindow(SNAPSHOT);
  });

  it("maintains symmetric botGraph locales, removes dead office placeholder keys, and fixes grammar/terminology", () => {
    const enBg = enMessages.botGraph as Record<string, string>;
    const zhBg = zhCN.botGraph as Record<string, string>;

    const enKeys = Object.keys(enBg).sort();
    const zhKeys = Object.keys(zhBg).sort();
    expect(enKeys).toEqual(zhKeys);

    for (const deadKey of [
      "officePlaceholderTitle",
      "officePlaceholderBadge",
      "officePlaceholderBody",
      "officeBackToIndicator",
    ]) {
      expect(enBg[deadKey]).toBeUndefined();
      expect(zhBg[deadKey]).toBeUndefined();
    }

    // No parenthesized plural hacks like thread(s) / bot(s) / item(s) in botGraph EN
    for (const [key, val] of Object.entries(enBg)) {
      expect(val.includes("(s)"), `en botGraph.${key} contains "(s)"`).toBe(false);
    }

    // Singular/plural reply counts & assistant terminology
    expect(enBg.p0ReplyCountOne).toBe("{{count}} thread needs your reply");
    expect(enBg.p0ReplyCount).toBe("{{count}} threads need your reply");
    expect(enBg.ccFlowLedgerTitleOne).toContain("assistant");
    expect(enBg.ccFlowLedgerTitleOne).not.toContain("bot");
    expect(enBg.ccFlowLedgerTitle).toContain("assistants");
    expect(enBg.ccFlowLedgerTitle).not.toContain("bots");

    // ZH filter consistency with main task summary
    expect(zhBg.taskPanelGlobalSummary).toContain("已结束");
    expect(zhBg.taskPanelFilterDone).toBe("已结束");

    // Explicit verb-state toggle labels
    expect(enBg.includeHiddenToggle).toBe("Show inactive");
    expect(enBg.hideHiddenToggle).toBe("Hide inactive");
    expect(zhBg.includeHiddenToggle).toBe("显示停用");
    expect(zhBg.hideHiddenToggle).toBe("隐藏停用");

    // Blocker count disambiguation & full-width ZH colon
    expect(enBg.mobileStatusBlockedCountOne).toBe("{{count}} blocker");
    expect(enBg.mobileStatusBlockedCount).toBe("{{count}} blockers");
    expect(zhBg.mobileStatusBlockedCount).toBe("{{count}} 处阻塞");
    expect(zhBg.ccMotionOn).toBe("动态：开");
    expect(zhBg.ccMotionOff).toBe("动态：关");
    for (const [key, val] of Object.entries(zhBg)) {
      expect(
        /[\u4e00-\u9fff]:\s*[\u4e00-\u9fff]/.test(val),
        `zh botGraph.${key} uses half-width colon: ${val}`,
      ).toBe(false);
    }
  });

  it("renders singular/plural reply counts, blockers summary, and verb-state inactive toggle in BotGraphScreen", async () => {
    setPlatformOs("web");
    localeBox.current = "en";
    const base = buildShowcaseBotTopology("mac-studio-01", {
      mode: "live",
      archetype: "hub_spoke",
      includeHidden: false,
    });
    const bots = base.bots.map((b, idx) => {
      if (idx === 0) {
        return {
          ...b,
          shortName: "COO",
          status: "needs_input" as const,
          waitingPermissionCount: 0,
          needsReplyThreadCount: 1,
          driftAlertTaskCount: 0,
          threadSummaries: [],
          extraThreads: [],
        };
      }
      if (idx === 1) {
        return {
          ...b,
          shortName: "CTO",
          status: "needs_input" as const,
          waitingPermissionCount: 0,
          needsReplyThreadCount: 2,
          driftAlertTaskCount: 0,
          threadSummaries: [],
          extraThreads: [],
        };
      }
      return {
        ...b,
        waitingPermissionCount: 0,
        needsReplyThreadCount: 0,
        driftAlertTaskCount: 0,
        threadSummaries: [],
        extraThreads: [],
      };
    });
    const blockedTask = (base.tasks ?? [])[0]!;
    const sampleThread = (base.threads ?? [])[0]!;
    const topology = {
      ...base,
      needsReplyBotCount: 2,
      needsReplyThreadCount: 3,
      bots,
      tasks: [
        { ...blockedTask, taskId: "tsk_b1", rootTaskId: "tsk_r1", status: "blocked" as const },
        { ...blockedTask, taskId: "tsk_b2", rootTaskId: "tsk_r1", status: "blocked" as const },
        { ...blockedTask, taskId: "tsk_b3", rootTaskId: "tsk_r2", status: "blocked" as const },
      ],
      threads: [
        {
          ...sampleThread,
          threadId: "thr_r1",
          botId: bots[0]!.botId,
          needsReply: true,
          runtimeStatus: "needs_input" as const,
        },
        {
          ...sampleThread,
          threadId: "thr_r2",
          botId: bots[1]!.botId,
          needsReply: true,
          runtimeStatus: "needs_input" as const,
        },
        {
          ...sampleThread,
          threadId: "thr_r3",
          botId: bots[1]!.botId,
          needsReply: true,
          runtimeStatus: "needs_input" as const,
        },
      ],
    };

    const reg = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => topology,
    });

    try {
      let desktopTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        desktopTree = TestRenderer.create(
          <BotGraphScreen
            theme={DARK_THEME}
            host={{ id: "mac-studio-01", label: "m4" } as never}
            layout={{ compact: false, platform: "web", width: 1280, height: 800 } as never}
            params={{ hostId: "mac-studio-01" }}
            navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
          />,
        );
        await flush();
        await flush();
      });

      const cooChip = findByTestId(desktopTree.root, `bot-graph-p0-item-${bots[0]!.botId}`);
      expect(collectText(cooChip)).toContain("1 thread needs your reply");
      const ctoChip = findByTestId(desktopTree.root, `bot-graph-p0-item-${bots[1]!.botId}`);
      expect(collectText(ctoChip)).toContain("2 threads need your reply");

      const strip = findByTestId(desktopTree.root, "bot-graph-p0-strip");
      expect(collectText(strip)).toContain("3 blockers (main tasks: 2)");
      expect(collectText(strip)).toContain("3 reply threads across 2 assistants");

      // Open desktop filter popover to verify verb-state toggle label & icon switch
      const filterBtn = findByTestId(desktopTree.root, "bot-graph-filter-btn");
      await act(async () => {
        filterBtn.props.onPress();
        await flush();
      });
      const hiddenToggle = findByTestId(desktopTree.root, "bot-graph-hidden-toggle");
      expect(collectText(hiddenToggle)).toContain("Show inactive");
      expect(findAllByTestId(hiddenToggle, "icon-Eye")).toHaveLength(1);

      await act(async () => {
        hiddenToggle.props.onPress();
        await flush();
        await flush();
      });
      const hiddenToggleAfter = findByTestId(desktopTree.root, "bot-graph-hidden-toggle");
      expect(collectText(hiddenToggleAfter)).toContain("Hide inactive");
      expect(findAllByTestId(hiddenToggleAfter, "icon-EyeOff")).toHaveLength(1);

      await act(async () => desktopTree.unmount());

      // Compact mobile mode: blocker count uses "3 blockers", toast close hitSlop === 16
      let mobileTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        mobileTree = TestRenderer.create(
          <BotGraphScreen
            theme={DARK_THEME}
            host={{ id: "mac-studio-01", label: "m4" } as never}
            layout={{ compact: true, platform: "ios", width: 390, height: 844 } as never}
            params={{ hostId: "mac-studio-01" }}
            navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
          />,
        );
        await flush();
        await flush();
      });
      const statusText = collectText(
        findByTestId(mobileTree.root, "bot-graph-mobile-status-summary"),
      );
      expect(statusText).toContain("3 blockers");

      await act(async () => mobileTree.unmount());
    } finally {
      reg.dispose();
    }
  });

  it("renders Workspace horizontal scroll fade overlay only in compact delegate modal", async () => {
    const topology = buildShowcaseBotTopology("mac-studio-01", {
      mode: "live",
      archetype: "hub_spoke",
    });
    const palette = buildCommandCenterPalette(true);

    let compactTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      compactTree = TestRenderer.create(
        <BotCommandCenterDelegateModal
          open
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          bots={topology.bots}
          workspaces={topology.workspaceGroups}
          palette={palette}
          theme={DARK_THEME}
          compact
          onClose={() => {}}
          onDelegated={() => {}}
        />,
      );
      await flush();
    });
    const wsFade = findByTestId(compactTree.root, "cc-delegate-workspace-strip-fade");
    expect(wsFade.props.pointerEvents).toBe("none");
    expect(findByTestId(compactTree.root, "cc-delegate-icon-strip-fade").props.pointerEvents).toBe(
      "none",
    );
    await act(async () => compactTree.unmount());

    let desktopTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      desktopTree = TestRenderer.create(
        <BotCommandCenterDelegateModal
          open
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          bots={topology.bots}
          workspaces={topology.workspaceGroups}
          palette={palette}
          theme={DARK_THEME}
          compact={false}
          onClose={() => {}}
          onDelegated={() => {}}
        />,
      );
      await flush();
    });
    expect(findAllByTestId(desktopTree.root, "cc-delegate-workspace-strip-fade")).toHaveLength(0);
    await act(async () => desktopTree.unmount());
  });

  it("disambiguates duplicate worker names in Virtual Office fallback list with branch suffix", async () => {
    setPlatformOs("ios");
    const base = buildShowcaseBotTopology("mac-studio-01", {
      mode: "live",
      archetype: "hub_spoke",
    });
    const ws1 = base.workspaceGroups[0]!;
    const ws2 = base.workspaceGroups[1]!;
    const topology = {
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

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotDigitalOfficeView
          topology={topology}
          selectedKey={null}
          containerWidth={390}
          theme={DARK_THEME}
          onSelect={() => {}}
        />,
      );
      await flush();
    });

    const slot1 = collectText(findByTestId(tree.root, "office-fallback-slot-ag-dup-1"));
    const slot2 = collectText(findByTestId(tree.root, "office-fallback-slot-ag-dup-2"));
    const slot3 = collectText(findByTestId(tree.root, "office-fallback-slot-ag-dup-3"));

    expect(slot1).toContain("atlas-shell worker · feat/theme-vars");
    expect(slot2).toContain("atlas-shell worker · feat/task-panel #1");
    expect(slot3).toContain("atlas-shell worker · feat/task-panel #2");

    await act(async () => tree.unmount());
  });

  it("tightens compact task panel action buttons and keeps toast close hitSlop at 16", async () => {
    setPlatformOs("ios");
    localeBox.current = "en";
    const topology = buildShowcaseBotTopology("mac-studio-01", {
      mode: "live",
      archetype: "hub_spoke",
    });
    const palette = buildCommandCenterPalette(true);

    let panelTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      panelTree = TestRenderer.create(
        <BotCommandCenterTaskPanel
          topology={topology}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          palette={palette}
          theme={DARK_THEME}
          compact
          onOpenRootTask={() => {}}
          onOpenBlockedForRoot={() => {}}
          onTaskMutated={() => {}}
        />,
      );
      await flush();
    });
    const expandBtns = panelTree.root.findAll(
      (n) => typeof n.props?.testID === "string" && n.props.testID.startsWith("cc-task-expand-"),
    );
    expect(expandBtns.length).toBeGreaterThan(0);
    const expandStyle = StyleSheet.flatten(expandBtns[0]!.props.style) as {
      marginLeft?: string | number;
      paddingHorizontal?: number;
    };
    expect(expandStyle.marginLeft).toBe("auto");
    expect(expandStyle.paddingHorizontal).toBe(4);
    await act(async () => panelTree.unmount());

    // Toast hitSlop === 16 and compact positioning triggered by task action failure toast
    const taskAction = vi.fn(async () => {
      throw new Error("Simulated failure");
    });
    const reg = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async () => topology,
      taskAction: taskAction as never,
    });
    try {
      let screenTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        screenTree = TestRenderer.create(
          <BotGraphScreen
            theme={DARK_THEME}
            host={{ id: "mac-studio-01", label: "m4" } as never}
            layout={{ compact: true, platform: "ios", width: 390, height: 844 } as never}
            params={{ hostId: "mac-studio-01", actorMemberId: "acme-owner" }}
            navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as never}
          />,
        );
        await flush();
        await flush();
      });
      const acceptBtn = screenTree.root.findAll(
        (n) => typeof n.props?.testID === "string" && n.props.testID.startsWith("cc-task-accept-"),
      )[0];
      expect(acceptBtn).toBeDefined();
      await act(async () => {
        acceptBtn!.props.onPress();
        await flush();
        await flush();
      });
      const toastBanner = findByTestId(screenTree.root, "cc-toast-banner");
      const toastStyle = StyleSheet.flatten(toastBanner.props.style) as {
        left?: number;
        right?: number;
        bottom?: number;
      };
      expect(toastStyle.left).toBe(12);
      expect(toastStyle.right).toBe(12);
      expect(toastStyle.bottom).toBe(36);
      const toastClose = findByTestId(toastBanner, "cc-toast-close-btn");
      expect(toastClose.props.hitSlop).toBe(16);
      await act(async () => screenTree.unmount());
    } finally {
      reg.dispose();
    }
  });
});
