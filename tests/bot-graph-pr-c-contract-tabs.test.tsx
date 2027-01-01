import React, { act } from "react";
import { StyleSheet, Text } from "react-native";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
import {
  BOT_GRAPH_DRAWER_MAX_WIDTH,
  BOT_GRAPH_DRAWER_MIN_WIDTH,
  BOT_GRAPH_DRAWER_WIDTH_STORAGE_KEY,
  BotGraphDetailDrawer,
  clampBotGraphDrawerWidth,
} from "../client/bot-graph-detail-drawer.js";
import { matchesThreadEdgeFilter } from "../client/bot-graph-drawer-threads-section.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { renderWebSafeExternalLink } from "../client/web.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { buildShowcaseBotTopology } from "../preview/showcase.js";
import {
  capturePlatformAndWindow,
  restorePlatformAndWindow,
  setPlatformOs,
} from "./helpers/rnw-test-utils.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const localeBox = vi.hoisted(() => ({ current: "zh-CN" as "en" | "zh-CN" }));
const scrollToSpy = vi.hoisted(() => vi.fn());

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
  useHosts: () => [{ serverId: "mac-studio-01", label: "Acme Studio", status: "online" }],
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
  const MockScrollView = ReactMod.forwardRef<
    { scrollTo: typeof scrollToSpy },
    Record<string, unknown> & { children?: React.ReactNode }
  >(({ children, ...rest }, ref) => {
    ReactMod.useImperativeHandle(ref, () => ({ scrollTo: scrollToSpy }), []);
    return ReactMod.createElement("MockScrollView", rest, children as React.ReactNode);
  });
  return {
    Icon: ({ name }: { name?: string }) =>
      ReactMod.createElement(RnMod.View, { testID: `icon-${name ?? "svg"}` }),
    Loading: () => ReactMod.createElement(RnMod.View, { testID: "loading" }),
    ScrollView: MockScrollView,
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

function findByTestId(root: ReactTestInstance, testID: string): ReactTestInstance {
  const match = root.findAll((n) => n.props?.testID === testID)[0];
  if (!match) {
    throw new Error(`Unable to find testID=${testID}`);
  }
  return match;
}

function collectText(node: ReactTestInstance): string[] {
  const out: string[] = [];
  if (node.type === Text) {
    const raw = node.children
      .map((c) => (typeof c === "string" ? c : collectText(c).join(" ")))
      .join(" ")
      .trim();
    if (raw) out.push(raw);
    return out;
  }
  for (const child of node.children) {
    if (typeof child === "string") {
      if (child.trim()) out.push(child.trim());
    } else {
      out.push(...collectText(child));
    }
  }
  return out;
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("PR-C: edge filter linkage, 4-tab drawer, desktop resize, and enriched thread cards", () => {
  const savedEnv = capturePlatformAndWindow();
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");

  afterEach(() => {
    restorePlatformAndWindow(savedEnv);
    resetTeamCollabHostRegistry();
    scrollToSpy.mockClear();
    localeBox.current = "zh-CN";
    if (originalLocalStorage) {
      Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
    if (originalDocument) {
      Object.defineProperty(globalThis, "document", originalDocument);
    } else {
      delete (globalThis as { document?: unknown }).document;
    }
  });

  it("matchesThreadEdgeFilter matches strictly by edgeKey/originBotId/originMemberId and never leaks unrelated threads", () => {
    const cooToOps = {
      edgeKey: "bot:acme-coo->bot:acme-ops:a",
      fromNodeKey: "bot:acme-coo",
      toNodeKey: "bot:acme-ops",
      fromLabel: "COO",
      toLabel: "OPS",
    };
    expect(
      matchesThreadEdgeFilter(
        {
          threadId: "t1",
          botId: "acme-ops",
          agentId: "ag1",
          title: "Match by edgeKey",
          kind: "delegation",
          lifecycleState: "active",
          runtimeStatus: "running",
          isPrimary: false,
          needsReply: false,
          waitingSince: null,
          waitingDurationMs: null,
          lastActivityAt: "2026-12-31T08:00:00.000Z",
          edgeKey: "bot:acme-coo->bot:acme-ops:a",
        },
        cooToOps,
      ),
    ).toBe(true);
    expect(
      matchesThreadEdgeFilter(
        {
          threadId: "t2",
          botId: "acme-ops",
          agentId: "ag2",
          title: "Match by originBotId",
          kind: "delegation",
          lifecycleState: "active",
          runtimeStatus: "idle",
          isPrimary: false,
          needsReply: false,
          waitingSince: null,
          waitingDurationMs: null,
          lastActivityAt: "2026-12-31T08:00:00.000Z",
          originBotId: "acme-coo",
        },
        cooToOps,
      ),
    ).toBe(true);
    expect(
      matchesThreadEdgeFilter(
        {
          threadId: "t3",
          botId: "acme-ops",
          agentId: "ag3",
          title: "Unrelated member thread",
          kind: "human",
          lifecycleState: "active",
          runtimeStatus: "idle",
          isPrimary: true,
          needsReply: false,
          waitingSince: null,
          waitingDurationMs: null,
          lastActivityAt: "2026-12-31T08:00:00.000Z",
          originMemberId: "other-member",
          edgeKey: "member:other-member->bot:acme-ops:a",
        },
        cooToOps,
      ),
    ).toBe(false);
  });

  it("links clicking edge A -> B and SVG hit path to source filter bar, strict filtering, zero-match empty state, and clear/view-all", async () => {
    setPlatformOs("web");
    const liveTopo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const triggersTopo = buildShowcaseBotTopology("mac-studio-01", {
      density: "cc_v3",
      mode: "triggers",
    });

    const reg = registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      getBotTopology: async (input) => (input?.mode === "triggers" ? triggersTopo : liveTopo),
    });

    try {
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={DARK_THEME}
            host={{ id: "mac-studio-01", label: "Acme Studio" } as never}
            layout={{ compact: false, platform: "web" } as never}
            params={{ hostId: "mac-studio-01", actorMemberId: "acme-owner" }}
            navigation={{} as never}
          />,
        );
        await flush();
      });

      // Click SVG hit paths exist for all rendered edges (verifies path clickability, not just capsules)
      const hitPaths = tree.root.findAll(
        (n) =>
          n.type === "path" &&
          typeof n.props?.onClick === "function" &&
          n.props?.stroke === "transparent",
      );
      expect(hitPaths.length).toBeGreaterThanOrEqual(3);

      // Click COO -> CTO edge capsule explicitly
      const cooToCtoCap = findByTestId(tree.root, "bot-live-edge-cap-bot:acme-coo->bot:acme-cto:a");
      await act(async () => {
        (cooToCtoCap.props as { onPress: () => void }).onPress();
        await flush();
      });

      const filterBar = findByTestId(tree.root, "bot-graph-drawer-edge-filter-bar");
      const filterText = collectText(filterBar).join(" ");
      expect(filterText).toContain("来源：COO → CTO");
      expect(filterText).toContain("清除");
      expect(filterText).toContain("查看 CTO 全部线程");

      const matchedSection = findByTestId(tree.root, "bot-graph-drawer-edge-matched-threads");
      const matchedText = collectText(matchedSection).join(" ");
      expect(matchedText).toContain("Approve token contrast audit");
      expect(matchedText).not.toContain("Blueprint import token decision");

      // Valid PR URL renders safe <a target="_blank" rel="noopener noreferrer"> via unified BotGraphDrawerThreadsSection
      const prAnchor = matchedSection.find(
        (n) =>
          n.type === "a" && n.props?.["data-testid"] === "bot-graph-drawer-thread-pr-thr-cc-cto-1",
      );
      expect(prAnchor.props.href).toBe("https://github.com/acme-corp/atlas-shell/pull/204");
      expect(prAnchor.props.target).toBe("_blank");
      expect(prAnchor.props.rel).toBe("noopener noreferrer");

      // P2-2: count/scope subtitle clarifies source-edge filtered thread count
      expect(
        collectText(findByTestId(filterBar, "bot-graph-drawer-edge-filter-count-note")).join(" "),
      ).toContain("按来源边过滤");

      // LOW-1: renderWebSafeExternalLink drops unsafe URLs directly
      expect(
        renderWebSafeExternalLink({
          href: "javascript:alert(1)",
          children: React.createElement(Text, null, "bad"),
        }),
      ).toBeNull();

      // Click "查看 CTO 全部线程" -> switches to CTO bot drawer on Threads tab with full unfiltered list
      await act(async () => {
        (
          findByTestId(tree.root, "bot-graph-drawer-edge-filter-view-all").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(
        tree.root.findAll((n) => n.props?.testID === "bot-graph-drawer-edge-filter-bar"),
      ).toHaveLength(0);
      expect(findByTestId(tree.root, "bot-graph-drawer-tabs")).toBeDefined();
      expect(findByTestId(tree.root, "bot-graph-drawer-panel-threads")).toBeDefined();

      // Clicking node agent-count badge (non-blocked CTO) jumps straight to Workspaces tab
      await act(async () => {
        (
          findByTestId(tree.root, "bot-badge-out-acme-cto").props as { onPress: () => void }
        ).onPress();
        await flush();
      });
      expect(findByTestId(tree.root, "bot-graph-workspaces-drawer-acme-cto")).toBeDefined();

      // MEDIUM-1: manually switch to Threads, then click same CTO badge again -> jumps back to Workspaces
      await act(async () => {
        (
          findByTestId(tree.root, "bot-graph-drawer-tab-threads").props as { onPress: () => void }
        ).onPress();
        await flush();
      });
      expect(findByTestId(tree.root, "bot-graph-drawer-panel-threads")).toBeDefined();
      await act(async () => {
        (
          findByTestId(tree.root, "bot-badge-out-acme-cto").props as { onPress: () => void }
        ).onPress();
        await flush();
      });
      expect(findByTestId(tree.root, "bot-graph-workspaces-drawer-acme-cto")).toBeDefined();

      // Clicking OPS running-agent badge jumps to Workspaces tab; blocked edge preserves PR-B bot_blocked drawer
      await act(async () => {
        (
          findByTestId(tree.root, "bot-badge-out-acme-ops").props as { onPress: () => void }
        ).onPress();
        await flush();
      });
      expect(findByTestId(tree.root, "bot-graph-workspaces-drawer-acme-ops")).toBeDefined();

      await act(async () => {
        (
          findByTestId(tree.root, "bot-live-edge-cap-bot:acme-coo->bot:acme-ops:a").props as {
            onPress: () => void;
          }
        ).onPress();
        await flush();
      });
      expect(findByTestId(tree.root, "bot-graph-blocked-drawer-acme-ops")).toBeDefined();

      // Edge zero-match empty state check using synthetic non-matching edge
      let emptyTree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        emptyTree = TestRenderer.create(
          <BotGraphDetailDrawer
            selection={{
              kind: "edge",
              edge: {
                edgeKey: "bot:acme-cmo->bot:acme-ops:a",
                kind: "delegation",
                layer: "active",
                fromNodeKey: "bot:acme-cmo",
                toNodeKey: "bot:acme-ops",
                count: 1,
                severity: "normal",
                rootTaskIds: [],
                items: [],
              },
            }}
            hostId="mac-studio-01"
            actorMemberId="acme-owner"
            topology={liveTopo}
            flow={null}
            wideDesktop
            theme={DARK_THEME}
            layout={{ compact: false, platform: "web" }}
            onClose={() => {}}
            onOpenTaskFlow={() => {}}
            onLocateInTopology={() => {}}
            onPermissionCompleted={() => {}}
          />,
        );
        await flush();
      });
      expect(
        collectText(findByTestId(emptyTree.root, "bot-graph-drawer-edge-filter-empty")).join(" "),
      ).toContain("该连线暂无关联线程");

      await act(async () => {
        emptyTree.unmount();
        tree.unmount();
      });
    } finally {
      reg.dispose();
    }
  });

  it("renders 4 drawer tabs with accurate badges (orange dot, red dot, running count, no stats badge), bottom trigger jump, and 30d stats fallback reasons", async () => {
    setPlatformOs("web");
    const liveTopo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const triggersTopo = buildShowcaseBotTopology("mac-studio-01", {
      density: "cc_v3",
      mode: "triggers",
    });
    const opsBot = liveTopo.bots.find((b) => b.botId === "acme-ops")!;
    expect(liveTopo.triggers.filter((tr) => tr.botId === "acme-ops")).toHaveLength(8);

    // Inject a malicious javascript: PR URL to ensure thread card drops it safely
    const modifiedOps = {
      ...opsBot,
      threadSummaries: opsBot.threadSummaries.map((thr, idx) => {
        if (idx === 0) {
          return {
            ...thr,
            lastReplySnippet: "Deploy check Bearer supersecret999\nline 2",
            relatedPrUrl: "https://github.com/acme-corp/platform-hub/pull/412",
          };
        }
        if (idx === 1) {
          return {
            ...thr,
            relatedPrUrl: "javascript:alert(1)",
          };
        }
        return thr;
      }),
    };

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: modifiedOps }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={liveTopo}
          fallbackTriggerRunSummary={triggersTopo.triggerRunSummary ?? null}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ compact: false, platform: "web" }}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });

    // Default tab is Threads with orange dot
    expect(findByTestId(tree.root, "bot-graph-drawer-panel-threads")).toBeDefined();
    expect(findByTestId(tree.root, "bot-graph-drawer-tab-threads-dot")).toBeDefined();

    // Schedules tab badge = 8 with red failure dot
    expect(
      collectText(findByTestId(tree.root, "bot-graph-drawer-tab-schedules-badge")).join(""),
    ).toBe("8");
    expect(findByTestId(tree.root, "bot-graph-drawer-tab-schedules-dot")).toBeDefined();

    // Workspaces tab badge = 2 running agents (ws-cc-05)
    expect(
      collectText(findByTestId(tree.root, "bot-graph-drawer-tab-workspaces-badge")).join(""),
    ).toBe("2");

    // Stats tab has NO badge
    expect(
      tree.root.findAll((n) => n.props?.testID === "bot-graph-drawer-tab-stats-badge"),
    ).toHaveLength(0);

    // Thread card renders waitingOn, redacted snippet, and valid PR link while dropping javascript:
    const firstThr = modifiedOps.threadSummaries[0]!;
    const secondThr = modifiedOps.threadSummaries[1]!;
    const snippetText = collectText(
      findByTestId(tree.root, `bot-graph-drawer-thread-snippet-${firstThr.threadId}`),
    ).join(" ");
    expect(snippetText).toContain("Bearer [REDACTED]");
    expect(snippetText).not.toContain("supersecret999");
    expect(
      tree.root.findAll(
        (n) => n.props?.["data-testid"] === `bot-graph-drawer-thread-pr-${firstThr.threadId}`,
      ),
    ).toHaveLength(1);
    expect(
      tree.root.findAll(
        (n) => n.props?.["data-testid"] === `bot-graph-drawer-thread-pr-${secondThr.threadId}`,
      ),
    ).toHaveLength(0);
    expect(
      findByTestId(tree.root, `bot-graph-drawer-thread-waiting-on-${firstThr.threadId}`),
    ).toBeDefined();

    // Bottom trigger strip jumps straight to Schedules tab
    await act(async () => {
      (
        findByTestId(tree.root, "bot-graph-drawer-trigger-strip").props as { onPress: () => void }
      ).onPress();
      await flush();
    });
    expect(findByTestId(tree.root, "bot-graph-schedules-drawer-acme-ops")).toBeDefined();
    expect(
      collectText(findByTestId(tree.root, "bot-graph-schedules-drawer-acme-ops")).join(" "),
    ).toContain("近期有异常");

    // Switch to Workspaces tab
    await act(async () => {
      (
        findByTestId(tree.root, "bot-graph-drawer-tab-workspaces").props as { onPress: () => void }
      ).onPress();
      await flush();
    });
    expect(findByTestId(tree.root, "bot-graph-workspaces-drawer-acme-ops")).toBeDefined();

    // Switch to Stats tab and verify 30d global/assistant scope labels, dot separators, & readable fallback reasons
    await act(async () => {
      (
        findByTestId(tree.root, "bot-graph-drawer-tab-stats").props as { onPress: () => void }
      ).onPress();
      await flush();
    });
    const statsText = collectText(findByTestId(tree.root, "bot-graph-stats-drawer-acme-ops")).join(
      " ",
    );
    expect(statsText).toContain("近 30 天全局统计");
    expect(statsText).toContain("本助手子任务");
    expect(statsText).toContain("全局触发执行与回退");
    expect(statsText).toContain("限流退避重试");
    expect(statsText).toContain("提供方超时重试");
    const triggerMetricsText = collectText(
      findByTestId(tree.root, "bot-graph-stats-trigger-metrics-acme-ops"),
    ).join(" ");
    expect(triggerMetricsText.split("·").length).toBe(3);

    await act(async () => tree.unmount());
  });

  it("clamps desktop drawer width 380-560px, persists via localStorage with error tolerance, supports keyboard & pointer drag, and leaves mobile untouched", async () => {
    setPlatformOs("web");
    expect(clampBotGraphDrawerWidth(200)).toBe(BOT_GRAPH_DRAWER_MIN_WIDTH);
    expect(clampBotGraphDrawerWidth(900)).toBe(BOT_GRAPH_DRAWER_MAX_WIDTH);
    expect(clampBotGraphDrawerWidth(Number.NaN)).toBe(BOT_GRAPH_DRAWER_MIN_WIDTH);
    expect(clampBotGraphDrawerWidth(520, 500)).toBe(420);

    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
    });
    store.set(BOT_GRAPH_DRAWER_WIDTH_STORAGE_KEY, "460");

    const bodyStyle = { userSelect: "auto" };
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { body: { style: bodyStyle } },
    });

    const listeners = new Map<string, Set<(ev: { clientX?: number }) => void>>();
    const globalEvents = globalThis as unknown as {
      addEventListener?: (type: string, fn: (ev: { clientX?: number }) => void) => void;
      removeEventListener?: (type: string, fn: (ev: { clientX?: number }) => void) => void;
    };
    const origAdd = globalEvents.addEventListener;
    const origRemove = globalEvents.removeEventListener;
    globalEvents.addEventListener = (type: string, fn: (ev: { clientX?: number }) => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    };
    globalEvents.removeEventListener = (type: string, fn: (ev: { clientX?: number }) => void) => {
      listeners.get(type)?.delete(fn);
    };

    try {
      const liveTopo = buildShowcaseBotTopology("mac-studio-01", {
        density: "cc_v3",
        mode: "live",
      });
      const opsBot = liveTopo.bots.find((b) => b.botId === "acme-ops")!;
      const widthChanges: number[] = [];

      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphDetailDrawer
            selection={{ kind: "bot", bot: opsBot }}
            hostId="mac-studio-01"
            actorMemberId="acme-owner"
            topology={liveTopo}
            flow={null}
            wideDesktop
            viewportWidth={1440}
            onDrawerWidthChange={(w) => widthChanges.push(w)}
            theme={DARK_THEME}
            layout={{ compact: false, platform: "web" }}
            onClose={() => {}}
            onOpenTaskFlow={() => {}}
            onLocateInTopology={() => {}}
            onPermissionCompleted={() => {}}
          />,
        );
        await flush();
      });

      // Restored persisted width 460
      expect(
        (
          StyleSheet.flatten(findByTestId(tree.root, "bot-graph-detail-drawer").props.style) as {
            width?: number;
          }
        ).width,
      ).toBe(460);

      // Keyboard ArrowLeft expands by 16px -> 476 and persists
      const handle = findByTestId(tree.root, "bot-graph-drawer-resize-handle");
      await act(async () => {
        (
          handle.props as { onKeyDown: (ev: { key: string; preventDefault: () => void }) => void }
        ).onKeyDown({
          key: "ArrowLeft",
          preventDefault: () => {},
        });
        await flush();
      });
      expect(store.get(BOT_GRAPH_DRAWER_WIDTH_STORAGE_KEY)).toBe("476");

      // Pointer drag left by 200px clamps cleanly at 560 and toggles userSelect
      await act(async () => {
        (handle.props as { onPointerDown: (ev: { clientX: number }) => void }).onPointerDown({
          clientX: 900,
        });
      });
      expect(bodyStyle.userSelect).toBe("none");
      await act(async () => {
        listeners.get("pointermove")?.forEach((fn) => fn({ clientX: 700 }));
        listeners.get("pointerup")?.forEach((fn) => fn({}));
        await flush();
      });
      expect(bodyStyle.userSelect).toBe("auto");
      expect(store.get(BOT_GRAPH_DRAWER_WIDTH_STORAGE_KEY)).toBe("560");
      expect(widthChanges[widthChanges.length - 1]).toBe(560);

      // HIGH-2: window blur cleans up active drag listeners and restores userSelect
      await act(async () => {
        (handle.props as { onPointerDown: (ev: { clientX: number }) => void }).onPointerDown({
          clientX: 900,
        });
      });
      expect(bodyStyle.userSelect).toBe("none");
      expect(listeners.get("blur")?.size ?? 0).toBe(1);
      await act(async () => {
        listeners.get("blur")?.forEach((fn) => fn({}));
        await flush();
      });
      expect(bodyStyle.userSelect).toBe("auto");
      expect(listeners.get("pointermove")?.size ?? 0).toBe(0);
      expect(listeners.get("blur")?.size ?? 0).toBe(0);

      // LOW-2: aria-valuemax reflects viewport-clamped effectiveMax (viewportWidth=500 -> 420)
      await act(async () => {
        tree.update(
          <BotGraphDetailDrawer
            selection={{ kind: "bot", bot: opsBot }}
            hostId="mac-studio-01"
            actorMemberId="acme-owner"
            topology={liveTopo}
            flow={null}
            wideDesktop
            viewportWidth={500}
            theme={DARK_THEME}
            layout={{ compact: false, platform: "web" }}
            onClose={() => {}}
            onOpenTaskFlow={() => {}}
            onLocateInTopology={() => {}}
            onPermissionCompleted={() => {}}
          />,
        );
        await flush();
      });
      const clampedHandle = findByTestId(tree.root, "bot-graph-drawer-resize-handle");
      expect(clampedHandle.props["aria-valuemax"]).toBe(420);

      // HIGH-2: switching wideDesktop -> false during active drag restores userSelect & removes listeners
      await act(async () => {
        (clampedHandle.props as { onPointerDown: (ev: { clientX: number }) => void }).onPointerDown(
          { clientX: 400 },
        );
      });
      expect(bodyStyle.userSelect).toBe("none");
      await act(async () => {
        tree.update(
          <BotGraphDetailDrawer
            selection={{ kind: "bot", bot: opsBot }}
            hostId="mac-studio-01"
            actorMemberId="acme-owner"
            topology={liveTopo}
            flow={null}
            wideDesktop={false}
            viewportWidth={500}
            theme={DARK_THEME}
            layout={{ compact: true, platform: "web" }}
            onClose={() => {}}
            onOpenTaskFlow={() => {}}
            onLocateInTopology={() => {}}
            onPermissionCompleted={() => {}}
          />,
        );
        await flush();
      });
      expect(bodyStyle.userSelect).toBe("auto");
      expect(listeners.get("pointermove")?.size ?? 0).toBe(0);

      // Restore wideDesktop for remaining localStorage throwing check
      await act(async () => {
        tree.update(
          <BotGraphDetailDrawer
            selection={{ kind: "bot", bot: opsBot }}
            hostId="mac-studio-01"
            actorMemberId="acme-owner"
            topology={liveTopo}
            flow={null}
            wideDesktop
            viewportWidth={1440}
            theme={DARK_THEME}
            layout={{ compact: false, platform: "web" }}
            onClose={() => {}}
            onOpenTaskFlow={() => {}}
            onLocateInTopology={() => {}}
            onPermissionCompleted={() => {}}
          />,
        );
        await flush();
      });
      const handleAgain = findByTestId(tree.root, "bot-graph-drawer-resize-handle");

      // Throwing localStorage must not crash
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: {
          getItem: () => {
            throw new Error("blocked");
          },
          setItem: () => {
            throw new Error("quota");
          },
        },
      });
      await act(async () => {
        (
          handleAgain.props as {
            onKeyDown: (ev: { key: string; preventDefault: () => void }) => void;
          }
        ).onKeyDown({
          key: "Home",
          preventDefault: () => {},
        });
        await flush();
      });
      expect(
        (
          StyleSheet.flatten(findByTestId(tree.root, "bot-graph-detail-drawer").props.style) as {
            width?: number;
          }
        ).width,
      ).toBe(380);

      // Mobile modal has NO resize handle
      await act(async () => {
        tree.update(
          <BotGraphDetailDrawer
            selection={{ kind: "bot", bot: opsBot }}
            hostId="mac-studio-01"
            actorMemberId="acme-owner"
            topology={liveTopo}
            flow={null}
            wideDesktop={false}
            theme={DARK_THEME}
            layout={{ compact: true, platform: "ios" }}
            onClose={() => {}}
            onOpenTaskFlow={() => {}}
            onLocateInTopology={() => {}}
            onPermissionCompleted={() => {}}
          />,
        );
        await flush();
      });
      expect(
        tree.root.findAll((n) => n.props?.testID === "bot-graph-drawer-resize-handle"),
      ).toHaveLength(0);

      await act(async () => tree.unmount());
    } finally {
      globalEvents.addEventListener = origAdd;
      globalEvents.removeEventListener = origRemove;
    }
  });
});
