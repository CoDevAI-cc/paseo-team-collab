import React, { act } from "react";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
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

    // Explicit verb-state toggle labels
    expect(enBg.includeHiddenToggle).toBe("Show inactive");
    expect(enBg.hideHiddenToggle).toBe("Hide inactive");
    expect(zhBg.includeHiddenToggle).toBe("显示停用");
    expect(zhBg.hideHiddenToggle).toBe("隐藏停用");

    // Disambiguate live Agent runtime state (待命/Standby) from task queue count (待办/open task)
    expect(zhBg.liveStatusIdle).toBe("待命");
    expect(zhBg.runtimeStatusIdle).toBe("待命");
    expect(zhBg.liveOutSummaryActiveTasksOne).toBe("{{count}} 项待办");
    expect(zhBg.liveOutSummaryActiveTasks).toBe("{{count}} 项待办");
    expect(enBg.liveStatusIdle).toBe("Standby");
    expect(enBg.runtimeStatusIdle).toBe("Standby");
    expect(enBg.liveOutSummaryActiveTasksOne).toBe("{{count}} open task");
    expect(enBg.liveOutSummaryActiveTasks).toBe("{{count}} open tasks");

    // Blocker count disambiguation & full-width ZH colon
    expect(enBg.mobileStatusBlockedCountOne).toBe("{{count}} blocker");
    expect(enBg.mobileStatusBlockedCount).toBe("{{count}} blockers");
    expect(zhBg.mobileStatusBlockedCount).toBe("{{count}} 处阻塞");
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
});
