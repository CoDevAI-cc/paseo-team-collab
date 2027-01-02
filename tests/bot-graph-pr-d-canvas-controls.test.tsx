import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { StyleSheet, Text } from "react-native";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
import {
  LIVE_ANOMALY_WAITING_THRESHOLD_MS,
  LIVE_CANVAS_ZOOM_MAX,
  LIVE_CANVAS_ZOOM_MIN,
  LIVE_EDGE_CAP_HEIGHT,
  LIVE_EDGE_CAP_MIN_WIDTH,
  LIVE_NODE_HIST_BADGE_MAX_WIDTH,
  LIVE_NODE_PORT_BADGE_INSET_X,
  LIVE_NODE_PORT_BADGE_OVERHANG_Y,
  buildEdgePreviewDetail,
  clampCanvasPan,
  clampCanvasZoom,
  computeCanvasSpacerSize,
  computeEdgePreviewPosition,
  computeLiveAnomalyFocus,
  computeLiveBottomPortBadgeMaxWidths,
  computeLiveGraphLayout,
  computeLiveGraphMinWidth,
  computeLivePortBadgeMaxWidth,
  computeZoomAroundPoint,
  filterLiveWorkspaces,
  formatClockHms,
  formatCompactModelLabel,
  formatLiveElapsedDuration,
} from "../client/bot-graph-live-model.js";
import { blendOpaqueColor } from "../client/appearance.js";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { BotGraphDetailDrawer } from "../client/bot-graph-detail-drawer.js";
import { BotGraphLiveView } from "../client/bot-graph-live-view.js";
import { BOT_GRAPH_AUTO_REFRESH_INTERVAL_MS, BotGraphScreen } from "../client/bot-graph-screen.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import {
  GraphEdgeSvgOverlay,
  isInteractiveDomElement,
  resetSidebarPreferencesForTests,
} from "../client/web.js";
import { buildShowcaseBotTopology } from "../preview/showcase.js";
import type { BotGraphTopologyPayload } from "../shared/contracts.js";
import {
  capturePlatformAndWindow,
  restorePlatformAndWindow,
  setPlatformOs,
} from "./helpers/rnw-test-utils.js";

const localeBox = vi.hoisted(() => ({ current: "zh-CN" as "en" | "zh-CN" }));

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
    save: async () => true,
    reload: async () => {},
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
    ScrollView: ({ children, ...rest }: Record<string, unknown> & { children?: React.ReactNode }) =>
      ReactMod.createElement("MockScrollView", rest, children as React.ReactNode),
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

const LIGHT_THEME: PluginTheme = {
  colors: {
    surface0: "#f8fafc",
    surface1: "#ffffff",
    surface2: "#f1f5f9",
    border: "#cbd5e1",
    foreground: "#0f172a",
    foregroundMuted: "#475569",
    accent: "#2563eb",
    accentForeground: "#ffffff",
    statusSuccess: "#059669",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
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

function parseQuadPath(d: string) {
  const m = /^M\s+([-\d.]+)\s+([-\d.]+)\s+Q\s+([-\d.]+)\s+([-\d.]+),\s*([-\d.]+)\s+([-\d.]+)$/.exec(
    d.trim(),
  );
  if (!m) return null;
  return {
    p0x: Number(m[1]),
    p0y: Number(m[2]),
    cx: Number(m[3]),
    cy: Number(m[4]),
    p2x: Number(m[5]),
    p2y: Number(m[6]),
  };
}

function installMockDocument() {
  const listeners = new Map<string, Set<() => void>>();
  let visibilityState: "visible" | "hidden" = "visible";
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const mockDoc = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
  };
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: mockDoc,
  });
  return {
    setVisibility(next: "visible" | "hidden") {
      visibilityState = next;
      listeners.get("visibilitychange")?.forEach((fn) => fn());
    },
    restore() {
      if (prevDesc) {
        Object.defineProperty(globalThis, "document", prevDesc);
      } else {
        delete (globalThis as { document?: unknown }).document;
      }
    },
  };
}

function makeMinimalHostEntry(
  hostId: string,
  getBotTopology: (input?: Record<string, unknown>) => Promise<BotGraphTopologyPayload>,
): Parameters<typeof registerTeamCollabHost>[0] {
  return {
    hostId,
    assignWorkspace: async (ws) => ({
      workspaceId: ws,
      owner: null,
      gitConfigured: false,
      isWorktree: false,
    }),
    fetchSnapshot: async () => {
      throw new Error("unused");
    },
    openUsageScreen: () => {},
    openSettingsScreen: () => {},
    getBotTopology: getBotTopology as never,
  };
}

function makeAllNormalTopology(): BotGraphTopologyPayload {
  const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
  return {
    ...base,
    needsReplyBotCount: 0,
    needsReplyThreadCount: 0,
    triggers: [],
    triggerRunSummary: undefined,
    tasks: (base.tasks ?? []).map((t) => ({ ...t, status: "done", driftState: "none" })),
    threads: (base.threads ?? []).map((t) => ({
      ...t,
      needsReply: false,
      runtimeStatus: "idle",
      waitingSince: null,
      waitingDurationMs: null,
    })),
    rootTaskChoices: base.rootTaskChoices.map((c) => ({
      ...c,
      status: "done",
      activeTasks: 0,
      blockedTasks: 0,
      driftAlertTasks: 0,
      pendingConfirmTasks: 0,
      subtreePendingRollupTasks: 0,
    })),
    bots: base.bots.map((b) => ({
      ...b,
      status: "idle",
      driftAlertTaskCount: 0,
      pendingConfirmTaskCount: 0,
      waitingPermissionCount: 0,
      blockedByCalleeCount: 0,
      delegationWaitingCount: 0,
      needsReplyThreadCount: 0,
      threadSummaries: [],
      extraThreads: [],
      outgoingSummary: b.outgoingSummary
        ? { ...b.outgoingSummary, blockedCount: 0 }
        : b.outgoingSummary,
    })),
    workspaceGroups: base.workspaceGroups.map((ws) => ({
      ...ws,
      outgoingSummary: ws.outgoingSummary
        ? { ...ws.outgoingSummary, blockedCount: 0 }
        : ws.outgoingSummary,
      activeAgents: ws.activeAgents.map((ag) => ({
        ...ag,
        runtimeStatus: "idle",
        pendingPermissions: [],
      })),
    })),
    edges: base.edges.map((e) => ({ ...e, severity: "normal", items: [] })),
    hiddenSummary: { omittedTriggers: 0, omittedEmptyWorkspaces: 0, omittedIdleBots: 0 },
  };
}

async function flushMicrotasks() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  });
}

describe("PR-D: canvas anti-overlap, edge preview, zoom/pan, anomalies-only, auto-refresh, and active filter tags", () => {
  const savedEnv = capturePlatformAndWindow();

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    localeBox.current = "zh-CN";
    resetSidebarPreferencesForTests();
    resetTeamCollabHostRegistry();
    restorePlatformAndWindow(savedEnv);
  });

  it("keeps portBadges inset with non-overlapping widths and routes bypass curves and edgeCaps clear of node halos and Curator", () => {
    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const visibleWorkspaces = filterLiveWorkspaces(topo.workspaceGroups).visible;
    const visibleBots = topo.bots.filter((b) => b.hidden !== true);

    [760, 1024, 1440].forEach((width) => {
      const layout = computeLiveGraphLayout({
        topology: topo,
        visibleBots,
        visibleWorkspaces,
        show30dOverlay: false,
        width,
      });
      const allRects = [...layout.ownerRects, ...layout.botRects, ...layout.workspaceRects];

      // Paired port badges fit strictly inside card horizontal bounds with >= 6px inner gap.
      allRects.forEach((r) => {
        const pairedMax = computeLivePortBadgeMaxWidth(r.width, "paired");
        expect(pairedMax * 2 + LIVE_NODE_PORT_BADGE_INSET_X * 2 + 6).toBeLessThanOrEqual(r.width);
      });

      // Every edgeCap stays clear of every node rect (including top/bottom port badge overhang).
      const capHalfW = LIVE_EDGE_CAP_MIN_WIDTH / 2;
      const capHalfH = LIVE_EDGE_CAP_HEIGHT / 2;
      layout.edgePaths.forEach((ep) => {
        allRects.forEach((r) => {
          const hitsNode =
            ep.midX + capHalfW > r.x - 2 &&
            ep.midX - capHalfW < r.x + r.width + 2 &&
            ep.midY + capHalfH > r.y - LIVE_NODE_PORT_BADGE_OVERHANG_Y - 2 &&
            ep.midY - capHalfH < r.y + r.height + LIVE_NODE_PORT_BADGE_OVERHANG_Y + 2;
          expect(hitsNode, `edgeCap ${ep.edgeKey} overlaps ${r.nodeKey} at width=${width}`).toBe(
            false,
          );
        });
      });

      // Bypass arcs exit/enter from vertical side midpoints and clear every intermediate node (including Curator).
      const bypassEdges = layout.edgePaths.filter((ep) => ep.isBypass);
      expect(bypassEdges.length).toBeGreaterThanOrEqual(1);
      bypassEdges.forEach((ep) => {
        const fromRect = allRects.find((r) => r.nodeKey === ep.fromNodeKey)!;
        const toRect = allRects.find((r) => r.nodeKey === ep.toNodeKey)!;
        const parsed = parseQuadPath(ep.d);
        expect(parsed, `bypass ${ep.edgeKey} should be a quadratic bezier`).not.toBeNull();
        expect(parsed!.p0y).toBeCloseTo(fromRect.y + fromRect.height / 2, 0);
        expect(parsed!.p2y).toBeCloseTo(toRect.y + toRect.height / 2, 0);

        const middleRects = allRects.filter((r) =>
          fromRect.col < toRect.col
            ? r.col > fromRect.col && r.col < toRect.col
            : r.col < fromRect.col && r.col > toRect.col,
        );
        for (let step = 1; step <= 11; step += 1) {
          const t = step / 12;
          const mt = 1 - t;
          const px = mt * mt * parsed!.p0x + 2 * mt * t * parsed!.cx + t * t * parsed!.p2x;
          const py = mt * mt * parsed!.p0y + 2 * mt * t * parsed!.cy + t * t * parsed!.p2y;
          middleRects.forEach((mr) => {
            const hitsHalo =
              px >= mr.x - 4 &&
              px <= mr.x + mr.width + 4 &&
              py >= mr.y - LIVE_NODE_PORT_BADGE_OVERHANG_Y - 4 &&
              py <= mr.y + mr.height + LIVE_NODE_PORT_BADGE_OVERHANG_Y + 4;
            expect(
              hitsHalo,
              `bypass ${ep.edgeKey} crosses ${mr.nodeKey} halo at width=${width} t=${step}/12`,
            ).toBe(false);
          });
        }
      });
    });

    // Rendered badges use opaque backgrounds (never rgba bleed-through) on both Light & Dark themes.
    [DARK_THEME, LIGHT_THEME].forEach((theme) => {
      let tree!: TestRenderer.ReactTestRenderer;
      act(() => {
        tree = TestRenderer.create(
          <BotGraphLiveView
            topology={topo}
            show30dOverlay={false}
            showIdleBots={false}
            selectedKey="bot:acme-ops"
            containerWidth={1280}
            theme={theme}
            onToggle30dOverlay={() => {}}
            onToggleIdleBots={() => {}}
            onSelect={() => {}}
            onOpenBotSchedules={() => {}}
            onOpenRootTask={() => {}}
            onJumpToTriggers={() => {}}
            onJumpToArchivedWorkspaces={() => {}}
          />,
        );
      });
      const opsStatusStyle = StyleSheet.flatten(
        findByTestId(tree.root, "bot-badge-status-acme-ops").props.style,
      );
      const opsOutStyle = StyleSheet.flatten(
        findByTestId(tree.root, "bot-badge-out-acme-ops").props.style,
      );
      const ctoStatusStyle = StyleSheet.flatten(
        findByTestId(tree.root, "bot-badge-status-acme-cto").props.style,
      );
      expect(String(opsStatusStyle?.backgroundColor)).not.toMatch(/^rgba\(/);
      expect(String(opsOutStyle?.backgroundColor)).not.toMatch(/^rgba\(/);
      expect(String(ctoStatusStyle?.backgroundColor)).not.toMatch(/^rgba\(/);
      act(() => {
        tree.unmount();
      });
    });
  });

  it("shows edgeCap direction and Top-3 detail preview on hover and keyboard focus, and docks on narrow viewports", () => {
    setPlatformOs("web");
    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const visibleWorkspaces = filterLiveWorkspaces(topo.workspaceGroups).visible;
    const layout = computeLiveGraphLayout({
      topology: topo,
      visibleBots: topo.bots.filter((b) => b.hidden !== true),
      visibleWorkspaces,
      show30dOverlay: false,
      width: 1200,
    });
    const cooOpsEdge = layout.edgePaths.find(
      (ep) => ep.fromNodeKey === "bot:acme-coo" && ep.toNodeKey === "bot:acme-ops",
    )!;
    const previewData = buildEdgePreviewDetail({
      edgePath: cooOpsEdge,
      topology: topo,
      fromLabel: "COO",
      toLabel: "OPS",
      maxItems: 3,
    });
    expect(previewData.fromLabel).toBe("COO");
    expect(previewData.toLabel).toBe("OPS");
    expect(previewData.topItems.length).toBeGreaterThanOrEqual(2);
    expect(previewData.topItems[0]?.status).toBe("blocked");

    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(
        <BotGraphLiveView
          topology={topo}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1280}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
    });

    const cooOpsCap = findByTestId(tree.root, `bot-live-edge-cap-${cooOpsEdge.edgeKey}`);
    act(() => {
      cooOpsCap.props.onHoverIn?.();
    });
    const hoverText = collectText(findByTestId(tree.root, "bot-live-edge-preview")).join(" ");
    expect(hoverText).toContain("COO → OPS");
    expect(hoverText).toContain("Staging token rotation approval");

    act(() => {
      cooOpsCap.props.onHoverOut?.();
    });
    expect(tree.root.findAll((n) => n.props?.testID === "bot-live-edge-preview")).toHaveLength(0);

    // Keyboard focus triggers preview on COO -> CTO thread-backed edge
    const cooCtoCap = findByTestId(tree.root, "bot-live-edge-cap-bot:acme-coo->bot:acme-cto:a");
    act(() => {
      cooCtoCap.props.onFocus?.();
    });
    const focusText = collectText(findByTestId(tree.root, "bot-live-edge-preview")).join(" ");
    expect(focusText).toContain("COO → CTO");
    expect(focusText).toContain("Approve token contrast audit");

    act(() => {
      cooCtoCap.props.onBlur?.();
    });
    expect(tree.root.findAll((n) => n.props?.testID === "bot-live-edge-preview")).toHaveLength(0);

    // Narrow viewport docks preview cleanly inside panel
    act(() => {
      tree.update(
        <BotGraphLiveView
          topology={topo}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={500}
          theme={LIGHT_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
    });
    act(() => {
      findByTestId(tree.root, `bot-live-edge-cap-${cooOpsEdge.edgeKey}`).props.onFocus?.();
    });
    const dockedStyle = StyleSheet.flatten(
      findByTestId(tree.root, "bot-live-edge-preview").props.style,
    );
    expect(dockedStyle?.position).not.toBe("absolute");
    act(() => {
      tree.unmount();
    });
  });

  it("supports zoom in/out clamping, reset, Ctrl/Meta+wheel zoom without hijacking plain scroll, and drag-to-pan", () => {
    expect(clampCanvasZoom(0.1)).toBe(LIVE_CANVAS_ZOOM_MIN);
    expect(clampCanvasZoom(5.0)).toBe(LIVE_CANVAS_ZOOM_MAX);
    expect(clampCanvasZoom(1.154)).toBe(1.15);

    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(
        <BotGraphLiveView
          topology={topo}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1280}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
    });

    expect(collectText(findByTestId(tree.root, "bot-live-zoom-label")).join("")).toBe("100%");
    act(() => {
      findByTestId(tree.root, "bot-live-zoom-in-btn").props.onPress?.();
    });
    expect(collectText(findByTestId(tree.root, "bot-live-zoom-label")).join("")).toBe("115%");
    const zoomedTransform = StyleSheet.flatten(
      findByTestId(tree.root, "bot-live-canvas").props.style,
    )?.transform as Array<Record<string, number>>;
    expect(zoomedTransform.some((t) => t.scale === 1.15)).toBe(true);

    act(() => {
      for (let i = 0; i < 12; i += 1) {
        findByTestId(tree.root, "bot-live-zoom-out-btn").props.onPress?.();
      }
    });
    expect(collectText(findByTestId(tree.root, "bot-live-zoom-label")).join("")).toBe("50%");

    act(() => {
      findByTestId(tree.root, "bot-live-zoom-reset-btn").props.onPress?.();
    });
    expect(collectText(findByTestId(tree.root, "bot-live-zoom-label")).join("")).toBe("100%");
    act(() => {
      tree.unmount();
    });

    // Verify web wheel and drag-pan event handlers via mock DOM node ref
    setPlatformOs("web");
    const domListeners = new Map<string, (ev: unknown) => void>();
    const fakeViewportNode = {
      style: {} as Record<string, string>,
      addEventListener(type: string, fn: (ev: unknown) => void) {
        domListeners.set(type, fn);
      },
      removeEventListener(type: string) {
        domListeners.delete(type);
      },
    };
    act(() => {
      tree = TestRenderer.create(
        <BotGraphLiveView
          topology={topo}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1280}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
        {
          createNodeMock: (el) => {
            const props = el.props as { testID?: string; "data-testid"?: string };
            if (
              props?.testID === "bot-live-canvas-viewport" ||
              props?.["data-testid"] === "bot-live-canvas-viewport"
            ) {
              return fakeViewportNode;
            }
            return null;
          },
        },
      );
    });

    const plainWheelPrevent = vi.fn();
    act(() => {
      domListeners.get("wheel")?.({
        ctrlKey: false,
        metaKey: false,
        deltaY: -100,
        preventDefault: plainWheelPrevent,
      });
    });
    expect(plainWheelPrevent).not.toHaveBeenCalled();
    expect(collectText(findByTestId(tree.root, "bot-live-zoom-label")).join("")).toBe("100%");

    const ctrlWheelPrevent = vi.fn();
    act(() => {
      domListeners.get("wheel")?.({
        ctrlKey: true,
        metaKey: false,
        deltaY: -100,
        preventDefault: ctrlWheelPrevent,
      });
    });
    expect(ctrlWheelPrevent).toHaveBeenCalledTimes(1);
    expect(collectText(findByTestId(tree.root, "bot-live-zoom-label")).join("")).toBe("115%");
    const wheelTransform = StyleSheet.flatten(
      findByTestId(tree.root, "bot-live-canvas").props.style,
    )?.transform as Array<Record<string, number>> | undefined;
    const txAfterWheel = wheelTransform?.find((t) => "translateX" in t)?.translateX;
    const tyAfterWheel = wheelTransform?.find((t) => "translateY" in t)?.translateY;
    // HIGH-3 / P1-1: zooming never applies negative translateX/Y that clips column headers or left nodes.
    expect(txAfterWheel).toBeGreaterThanOrEqual(0);
    expect(tyAfterWheel).toBeGreaterThanOrEqual(0);

    // Drag on interactive button must NOT pan
    act(() => {
      domListeners.get("pointerdown")?.({
        button: 0,
        pointerId: 1,
        clientX: 100,
        clientY: 100,
        target: { tagName: "BUTTON" },
      });
      domListeners.get("pointermove")?.({ pointerId: 1, clientX: 160, clientY: 140 });
      domListeners.get("pointerup")?.({});
    });
    let panTransform = StyleSheet.flatten(findByTestId(tree.root, "bot-live-canvas").props.style)
      ?.transform as Array<Record<string, number>>;
    expect(panTransform.find((t) => "translateX" in t)?.translateX).toBe(txAfterWheel);

    // Drag on empty canvas pans cleanly and a SECOND consecutive drag accumulates instead of resetting
    const prevWin = (globalThis as { window?: unknown }).window;
    const winListeners = new Map<string, Set<() => void>>();
    const mockWin = {
      addEventListener(type: string, fn: () => void) {
        const set = winListeners.get(type) ?? new Set();
        set.add(fn);
        winListeners.set(type, set);
      },
      removeEventListener(type: string, fn: () => void) {
        winListeners.get(type)?.delete(fn);
      },
    };
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: mockWin,
    });
    act(() => {
      tree.unmount();
    });
    act(() => {
      tree = TestRenderer.create(
        <BotGraphLiveView
          topology={topo}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1280}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
        {
          createNodeMock: (el) => {
            const props = el.props as { testID?: string; "data-testid"?: string };
            if (
              props?.testID === "bot-live-canvas-viewport" ||
              props?.["data-testid"] === "bot-live-canvas-viewport"
            ) {
              return fakeViewportNode;
            }
            return null;
          },
        },
      );
    });
    act(() => {
      domListeners.get("pointerdown")?.({
        button: 0,
        pointerId: 2,
        clientX: 100,
        clientY: 100,
        target: { tagName: "DIV" },
      });
      domListeners.get("pointermove")?.({ pointerId: 2, clientX: 150, clientY: 130 });
      domListeners.get("pointerup")?.({});
    });
    panTransform = StyleSheet.flatten(findByTestId(tree.root, "bot-live-canvas").props.style)
      ?.transform as Array<Record<string, number>>;
    expect(panTransform.find((t) => "translateX" in t)?.translateX).toBe(50);
    expect(panTransform.find((t) => "translateY" in t)?.translateY).toBe(30);

    act(() => {
      domListeners.get("pointerdown")?.({
        button: 0,
        pointerId: 3,
        clientX: 200,
        clientY: 200,
        target: { tagName: "DIV" },
      });
      domListeners.get("pointermove")?.({ pointerId: 3, clientX: 240, clientY: 220 });
      domListeners.get("pointerup")?.({});
    });
    panTransform = StyleSheet.flatten(findByTestId(tree.root, "bot-live-canvas").props.style)
      ?.transform as Array<Record<string, number>>;
    expect(panTransform.find((t) => "translateX" in t)?.translateX).toBe(90);
    expect(panTransform.find((t) => "translateY" in t)?.translateY).toBe(50);

    // MED-1: window blur ends active drag so subsequent pointermove does not pan
    act(() => {
      domListeners.get("pointerdown")?.({
        button: 0,
        pointerId: 4,
        clientX: 100,
        clientY: 100,
        target: { tagName: "DIV" },
      });
      winListeners.get("blur")?.forEach((fn) => fn());
      domListeners.get("pointermove")?.({ pointerId: 4, clientX: 250, clientY: 250 });
    });
    panTransform = StyleSheet.flatten(findByTestId(tree.root, "bot-live-canvas").props.style)
      ?.transform as Array<Record<string, number>>;
    expect(panTransform.find((t) => "translateX" in t)?.translateX).toBe(90);
    expect(panTransform.find((t) => "translateY" in t)?.translateY).toBe(50);

    act(() => {
      findByTestId(tree.root, "bot-live-zoom-reset-btn").props.onPress?.();
    });
    panTransform = StyleSheet.flatten(findByTestId(tree.root, "bot-live-canvas").props.style)
      ?.transform as Array<Record<string, number>>;
    expect(panTransform.find((t) => "translateX" in t)?.translateX).toBe(0);
    expect(panTransform.find((t) => "scale" in t)?.scale).toBe(1);
    act(() => {
      tree.unmount();
    });
    expect(winListeners.get("blur")?.size ?? 0).toBe(0);
    expect(winListeners.get("pointerup")?.size ?? 0).toBe(0);
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: prevWin,
    });
  });

  it("enforces Round 2 regressions: edge preview arithmetic & full sort, SVG drag guard, spacer/origin, trigger-only non-dimming, 30d badge budget, and cap spacing", () => {
    // LOW-1: blendOpaqueColor non-hex fallback
    expect(blendOpaqueColor("var(--surface)", "#ff0000", 0.8)).toBe("#ff0000");
    expect(blendOpaqueColor("var(--surface)", "#ff0000", 0.2)).toBe("var(--surface)");

    // HIGH-3: GraphEdgeSvgOverlay marks clickable hit path & isInteractiveDomElement blocks pan drag
    setPlatformOs("web");
    const svgEl = GraphEdgeSvgOverlay({
      width: 200,
      height: 100,
      paths: [
        { edgeKey: "e1", d: "M 0 0 L 100 100", stroke: "#fff", strokeWidth: 2, onPress: () => {} },
      ],
    });
    expect(svgEl).not.toBeNull();
    const hitPath = (
      svgEl!.props as { children: React.ReactElement<{ "data-graph-interactive"?: string }>[] }
    ).children[0]!;
    expect(hitPath.props["data-graph-interactive"]).toBe("true");
    expect(
      isInteractiveDomElement({
        tagName: "path",
        getAttribute: (attr: string) => (attr === "data-graph-interactive" ? "true" : null),
      }),
    ).toBe(true);
    expect(
      isInteractiveDomElement({
        tagName: "g",
        closest: (sel: string) => (sel.includes('data-graph-interactive="true"') ? {} : null),
      }),
    ).toBe(true);

    // P1-1: 30d bottom badge budget allocates compact <=58px to 30d:N and leaves wide room for outText
    const bottom30d = computeLiveBottomPortBadgeMaxWidths(220, true);
    expect(bottom30d.histMaxWidth).toBeLessThanOrEqual(LIVE_NODE_HIST_BADGE_MAX_WIDTH);
    expect(bottom30d.outMaxWidth).toBeGreaterThanOrEqual(140);
    expect(
      bottom30d.histMaxWidth + bottom30d.outMaxWidth + LIVE_NODE_PORT_BADGE_INSET_X * 2 + 6,
    ).toBeLessThanOrEqual(220);

    // P1-3 & P1-4: every edgeCap pair near same x has >= 6px vertical gap, and every preview satisfies items+remaining===totalCount
    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const visibleWs = filterLiveWorkspaces(topo.workspaceGroups).visible;
    const layout = computeLiveGraphLayout({
      topology: topo,
      visibleBots: topo.bots.filter((b) => b.hidden !== true),
      visibleWorkspaces: visibleWs,
      show30dOverlay: true,
      width: 1200,
    });
    for (let i = 0; i < layout.edgePaths.length; i += 1) {
      for (let j = i + 1; j < layout.edgePaths.length; j += 1) {
        const a = layout.edgePaths[i]!;
        const b = layout.edgePaths[j]!;
        if (Math.abs(a.midX - b.midX) < LIVE_EDGE_CAP_MIN_WIDTH + 8) {
          const vertGap = Math.abs(a.midY - b.midY) - LIVE_EDGE_CAP_HEIGHT;
          expect(
            vertGap,
            `edgeCaps ${a.edgeKey} vs ${b.edgeKey} gap too tight: ${vertGap}`,
          ).toBeGreaterThanOrEqual(6);
        }
      }
      const ep = layout.edgePaths[i]!;
      const detail = buildEdgePreviewDetail({
        edgePath: ep,
        topology: topo,
        fromLabel: ep.fromNodeKey,
        toLabel: ep.toNodeKey,
        maxItems: 3,
      });
      expect(detail.remainingCount).toBeGreaterThanOrEqual(0);
      expect(detail.topItems.length + detail.remainingCount).toBe(detail.totalCount);
    }

    // LOW-2: buildEdgePreviewDetail collects ALL sources before sorting so blocked item after 3 idle items still ranks first
    const edgeForSort = {
      ...layout.edgePaths[0]!,
      fromNodeKey: "bot:acme-coo",
      toNodeKey: "bot:acme-cto",
      edgeKey: "bot:acme-coo->bot:acme-cto:a",
      count: 4,
      sourceEdges: [
        {
          edgeKey: "bot:acme-coo->bot:acme-cto:a",
          kind: "delegation" as const,
          layer: "active" as const,
          fromNodeKey: "bot:acme-coo",
          toNodeKey: "bot:acme-cto",
          count: 4,
          severity: "normal" as const,
          rootTaskIds: ["tsk_blocked_late"],
          items: [
            {
              kind: "task" as const,
              id: "i1",
              title: "Idle item 1",
              status: "done",
              rootTaskId: null,
              createdAt: topo.generatedAt,
            },
            {
              kind: "task" as const,
              id: "i2",
              title: "Idle item 2",
              status: "done",
              rootTaskId: null,
              createdAt: topo.generatedAt,
            },
            {
              kind: "task" as const,
              id: "i3",
              title: "Idle item 3",
              status: "done",
              rootTaskId: null,
              createdAt: topo.generatedAt,
            },
          ],
        },
      ],
    };
    const sortTopo: BotGraphTopologyPayload = {
      ...topo,
      rootTaskChoices: [
        {
          ...topo.rootTaskChoices[0]!,
          rootTaskId: "tsk_blocked_late",
          title: "Late blocked root task",
          status: "blocked",
        },
      ],
    };
    const sortedPreview = buildEdgePreviewDetail({
      edgePath: edgeForSort,
      topology: sortTopo,
      fromLabel: "COO",
      toLabel: "CTO",
      maxItems: 3,
    });
    expect(sortedPreview.topItems[0]?.title).toBe("Late blocked root task");
    expect(sortedPreview.topItems[0]?.status).toBe("blocked");

    // MED-3: trigger-only anomaly (summary failed>0, no anomalous canvas nodes) does NOT dim canvas nodes
    const triggerOnlyTopo: BotGraphTopologyPayload = {
      ...makeAllNormalTopology(),
      triggerRunSummary: {
        total: 10,
        succeeded: 8,
        failed: 2,
        unsettled: 0,
        fallbackCount: 0,
        topFallbackReasons: [],
      },
    };
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(
        <BotGraphLiveView
          topology={triggerOnlyTopo}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1280}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
    });
    act(() => {
      findByTestId(tree.root, "bot-live-anomalies-toggle").props.onPress?.();
    });
    expect(findByTestId(tree.root, "bot-live-anomaly-empty")).toBeTruthy();
    expect(collectText(findByTestId(tree.root, "bot-live-anomaly-empty")).join(" ")).toContain("2");
    const curatorNode = findByTestId(tree.root, "graph-node-bot:acme-curator");
    expect(StyleSheet.flatten(curatorNode.parent?.props.style)?.opacity).toBe(1);

    // MED-2: spacer scales to canvasLayout * canvasZoom
    const spacerWidthBefore = StyleSheet.flatten(
      findByTestId(tree.root, "bot-live-canvas-spacer").props.style,
    )?.width as number;
    act(() => {
      findByTestId(tree.root, "bot-live-zoom-in-btn").props.onPress?.();
    });
    const spacerStyle = StyleSheet.flatten(
      findByTestId(tree.root, "bot-live-canvas-spacer").props.style,
    );
    expect(spacerStyle?.width).toBeGreaterThan(spacerWidthBefore);
    expect(spacerStyle?.width).toBeGreaterThanOrEqual(990);
    // LOW-3: preview lives outside bot-live-canvas-spacer
    act(() => {
      findByTestId(
        tree.root,
        `bot-live-edge-cap-${layout.edgePaths[0]!.edgeKey}`,
      ).props.onHoverIn?.();
    });
    const spacer = findByTestId(tree.root, "bot-live-canvas-spacer");
    expect(spacer.findAll((n) => n.props?.testID === "bot-live-edge-preview")).toHaveLength(0);
    expect(findByTestId(tree.root, "bot-live-edge-preview")).toBeTruthy();
    act(() => {
      tree.unmount();
    });
  });

  it("enforces Round 3 geometry fit at 1440x900 and 1024x768 plus hidden-bot trigger anomaly counting", () => {
    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const visibleWs = filterLiveWorkspaces(topo.workspaceGroups).visible;
    const visibleBots = topo.bots.filter((b) => b.hidden !== true);

    // 1440x900 split (graphPanelWidth - 2 = 1002) and 1024x768 stacked (graphPanelWidth - 2 = 998)
    [1002, 998].forEach((availableWidth) => {
      const fitLayout = computeLiveGraphLayout({
        topology: topo,
        visibleBots,
        visibleWorkspaces: visibleWs,
        show30dOverlay: true,
        width: availableWidth,
      });
      expect(fitLayout.width).toBeLessThanOrEqual(availableWidth);
      const wsCol = fitLayout.columns.find((c) => c.role === "ws")!;
      const execCol = fitLayout.columns.find((c) => c.role === "exec")!;
      // Right margin >= 14px inside viewport
      expect(availableWidth - (wsCol.x + wsCol.width)).toBeGreaterThanOrEqual(14);
      // 30d bot badge budget stays generous (botW >= 215, outText >= 138px)
      expect(execCol.width).toBeGreaterThanOrEqual(215);
      const bottom30d = computeLiveBottomPortBadgeMaxWidths(execCol.width, true);
      expect(bottom30d.outMaxWidth).toBeGreaterThanOrEqual(138);
      // Col 3 -> Col 4 edgeCap clearance from OPS right edge >= 12px and vertical gap >= 6px
      const col34Caps = fitLayout.edgePaths.filter(
        (ep) =>
          ep.fromNodeKey === "bot:acme-ops" ||
          (ep.fromNodeKey.startsWith("bot:acme-cto") && ep.toNodeKey.startsWith("ws:")),
      );
      col34Caps.forEach((ep) => {
        const capLeft = ep.midX - LIVE_EDGE_CAP_MIN_WIDTH / 2;
        expect(capLeft - (execCol.x + execCol.width)).toBeGreaterThanOrEqual(12);
      });
      for (let i = 0; i < col34Caps.length; i += 1) {
        for (let j = i + 1; j < col34Caps.length; j += 1) {
          const a = col34Caps[i]!;
          const b = col34Caps[j]!;
          if (Math.abs(a.midX - b.midX) < LIVE_EDGE_CAP_MIN_WIDTH + 8) {
            expect(Math.abs(a.midY - b.midY) - LIVE_EDGE_CAP_HEIGHT).toBeGreaterThanOrEqual(6);
          }
        }
      }
    });

    // Neon R2 LOW-1: trigger failure on a hidden bot (not in visibleBotKeys) still counts in anomalyCount
    const clean = makeAllNormalTopology();
    const hiddenTriggerTopo: BotGraphTopologyPayload = {
      ...clean,
      triggers: [
        {
          nodeKey: "trig:schedule:acme-legacy-watch:t1",
          kind: "schedule",
          sourceKind: "schedule",
          triggerId: "t_hidden_fail",
          name: "Hidden bot check",
          label: "Hidden bot check",
          botId: "acme-legacy-watch",
          botName: "Legacy",
          schedule: "0 0 * * *",
          enabled: true,
          status: "warning",
          activeTaskCount: 0,
          recentRunCount: 1,
          runs: 1,
          lastRunAt: clean.generatedAt,
          lastRunStatus: "failed",
        },
      ],
    };
    const hiddenLayout = computeLiveGraphLayout({
      topology: hiddenTriggerTopo,
      visibleBots: hiddenTriggerTopo.bots.filter((b) => b.hidden !== true),
      visibleWorkspaces: filterLiveWorkspaces(hiddenTriggerTopo.workspaceGroups).visible,
      show30dOverlay: false,
      width: 1002,
    });
    const hiddenFocus = computeLiveAnomalyFocus({
      topology: hiddenTriggerTopo,
      layout: hiddenLayout,
      referenceIso: hiddenTriggerTopo.generatedAt,
    });
    expect(hiddenFocus.hasVisibleCanvasAnomaly).toBe(false);
    expect(hiddenFocus.anomalyTriggerCount).toBe(1);
    expect(hiddenFocus.anomalyCount).toBe(1);
    expect(hiddenFocus.hasAnyAnomaly).toBe(true);
  });

  it("identifies all 4 anomaly categories including >48h wait, dims normal nodes, and shows safe empty notice", () => {
    const clean = makeAllNormalTopology();
    const cleanWithWait = {
      ...clean,
      threads: [
        {
          nodeKey: "thread:t-47h",
          threadId: "t-47h",
          botId: "acme-cmo",
          agentId: "ag-cmo",
          title: "47h wait",
          kind: "human" as const,
          triggerSource: "member" as const,
          isPrimary: false,
          lifecycleState: "active" as const,
          runtimeStatus: "delegation_waiting" as const,
          needsReply: false,
          waitingSince: "2026-12-29T09:00:00.000Z",
          waitingDurationMs: LIVE_ANOMALY_WAITING_THRESHOLD_MS - 60_000,
          lastActivityAt: "2026-12-29T09:00:00.000Z",
          taskCount: 0,
          outboundCount: 0,
          foldedTaskCount: 0,
          isExpanded: false,
          relatedRootTaskIds: [],
        },
        {
          nodeKey: "thread:t-49h",
          threadId: "t-49h",
          botId: "acme-curator",
          agentId: "ag-cur",
          title: "49h wait",
          kind: "delegation" as const,
          triggerSource: "delegation" as const,
          isPrimary: false,
          lifecycleState: "active" as const,
          runtimeStatus: "delegation_waiting" as const,
          needsReply: false,
          waitingSince: "2026-12-29T07:00:00.000Z",
          waitingDurationMs: LIVE_ANOMALY_WAITING_THRESHOLD_MS + 60_000,
          lastActivityAt: "2026-12-29T07:00:00.000Z",
          taskCount: 0,
          outboundCount: 0,
          foldedTaskCount: 0,
          isExpanded: false,
          relatedRootTaskIds: [],
        },
      ],
      triggers: [
        {
          nodeKey: "trig:schedule:acme-cto:t1",
          kind: "schedule" as const,
          sourceKind: "schedule" as const,
          triggerId: "t1",
          name: "Nightly check",
          label: "Nightly check",
          botId: "acme-cto",
          botName: "CTO",
          schedule: "0 0 * * *",
          enabled: true,
          status: "warning" as const,
          activeTaskCount: 1,
          recentRunCount: 2,
          runs: 2,
          lastRunAt: clean.generatedAt,
          lastRunStatus: "failed" as const,
        },
      ],
    };
    const visibleWs = filterLiveWorkspaces(cleanWithWait.workspaceGroups).visible;
    const layout = computeLiveGraphLayout({
      topology: cleanWithWait,
      visibleBots: cleanWithWait.bots.filter((b) => b.hidden !== true),
      visibleWorkspaces: visibleWs,
      show30dOverlay: false,
      width: 1200,
    });
    const focus = computeLiveAnomalyFocus({
      topology: cleanWithWait,
      layout,
      referenceIso: cleanWithWait.generatedAt,
    });
    expect(focus.reasonsByNodeKey.get("bot:acme-cmo")).toBeUndefined();
    expect(focus.reasonsByNodeKey.get("bot:acme-curator")).toContain("waiting_over_48h");
    expect(focus.reasonsByNodeKey.get("bot:acme-cto")).toContain("trigger_anomaly");

    // Empty anomaly notice on clean topology
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(
        <BotGraphLiveView
          topology={clean}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1280}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
    });
    act(() => {
      findByTestId(tree.root, "bot-live-anomalies-toggle").props.onPress?.();
    });
    expect(findByTestId(tree.root, "bot-live-anomaly-empty")).toBeTruthy();
    act(() => {
      tree.unmount();
    });

    // Live cc_v3: curator (except >48h flag added to ops) stays dimmed while OPS/COO/CTO stay bright
    const liveTopo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    act(() => {
      tree = TestRenderer.create(
        <BotGraphLiveView
          topology={liveTopo}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1280}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
    });
    act(() => {
      findByTestId(tree.root, "bot-live-anomalies-toggle").props.onPress?.();
    });
    const findNodeWrapperOpacity = (testID: string): number | undefined => {
      let cursor: ReactTestInstance | null = findByTestId(tree.root, testID).parent;
      while (cursor) {
        const op = StyleSheet.flatten(cursor.props?.style)?.opacity;
        if (typeof op === "number") return op;
        cursor = cursor.parent;
      }
      return undefined;
    };
    expect(findNodeWrapperOpacity("graph-node-bot:acme-curator")).toBe(0.24);
    expect(findNodeWrapperOpacity("graph-node-bot:acme-ops")).toBe(1);
    expect(findNodeWrapperOpacity("graph-node-ws:ws-cc-05")).toBe(1);
    act(() => {
      tree.unmount();
    });
  });

  it("wires auto-refresh toggle (default off -> 30s), last updated HH:MM:SS, and single-source active filter tags in BotGraphScreen", async () => {
    setPlatformOs("web");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T08:05:09.000Z"));
    const mockDoc = installMockDocument();

    const baseTopo = buildShowcaseBotTopology("mac-studio-01", {
      density: "cc_v3",
      mode: "live",
    });
    const getBotTopology = vi.fn(async (input?: Record<string, unknown>) => {
      if (input?.mode === "triggers") {
        return buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "triggers" });
      }
      if (input?.mode === "history_30d") {
        return buildShowcaseBotTopology("mac-studio-01", {
          density: "cc_v3",
          mode: "history_30d",
          includeHistory30d: true,
        });
      }
      return {
        ...baseTopo,
        bots: baseTopo.bots.map((b) =>
          b.botId === "acme-curator" ? { ...b, activeTaskCount: 0, outgoingSummary: undefined } : b,
        ),
        workspaceGroups: baseTopo.workspaceGroups.filter((w) => w.workspaceId !== "ws-cc-09"),
      };
    });
    const reg = registerTeamCollabHost(makeMinimalHostEntry("mac-studio-01", getBotTopology));

    let tree!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        tree = TestRenderer.create(
          <BotGraphScreen
            theme={DARK_THEME}
            host={{ id: "mac-studio-01", label: "Acme Studio" } as never}
            layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
            params={{ hostId: "mac-studio-01" }}
          />,
        );
      });
      await flushMicrotasks();

      const expectedTime = formatClockHms(Date.now())!;
      expect(collectText(findByTestId(tree.root, "bot-live-last-updated")).join("")).toContain(
        expectedTime,
      );

      // Auto-refresh starts OFF
      const autoBtn = findByTestId(tree.root, "bot-live-auto-refresh-toggle");
      expect(autoBtn.props.accessibilityState?.selected).toBe(false);
      expect(collectText(autoBtn).join("")).toBe("自动刷新：关");

      // OFF for 60s triggers ZERO periodic live polls
      const callsBeforeOff = getBotTopology.mock.calls.filter(
        (c) => (c[0] as { mode?: string } | undefined)?.mode === "live",
      ).length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(
        getBotTopology.mock.calls.filter(
          (c) => (c[0] as { mode?: string } | undefined)?.mode === "live",
        ).length,
      ).toBe(callsBeforeOff);

      // Toggle ON -> 30s active and fires strictly 2 live refreshes in 60s
      const callsBefore = callsBeforeOff;
      await act(async () => {
        autoBtn.props.onPress?.();
      });
      expect(
        findByTestId(tree.root, "bot-live-auto-refresh-toggle").props.accessibilityState?.selected,
      ).toBe(true);
      expect(collectText(findByTestId(tree.root, "bot-live-auto-refresh-toggle")).join("")).toBe(
        "自动刷新：30 秒",
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(BOT_GRAPH_AUTO_REFRESH_INTERVAL_MS * 2);
      });
      await flushMicrotasks();
      const callsAfter = getBotTopology.mock.calls.filter(
        (c) => (c[0] as { mode?: string } | undefined)?.mode === "live",
      ).length;
      expect(callsAfter - callsBefore).toBe(2);

      // Hidden tab pauses 30s interval
      const callsBeforeHidden = callsAfter;
      act(() => {
        mockDoc.setVisibility("hidden");
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BOT_GRAPH_AUTO_REFRESH_INTERVAL_MS * 2);
      });
      expect(
        getBotTopology.mock.calls.filter(
          (c) => (c[0] as { mode?: string } | undefined)?.mode === "live",
        ).length,
      ).toBe(callsBeforeHidden);

      // Active filter tags stay single-source synced with top-right filter popover
      act(() => {
        mockDoc.setVisibility("visible");
      });
      await flushMicrotasks();
      await act(async () => {
        findByTestId(tree.root, "bot-graph-filter-btn").props.onPress?.();
      });
      await act(async () => {
        findByTestId(tree.root, "bot-graph-hidden-toggle").props.onPress?.();
        findByTestId(tree.root, "bot-graph-overlay-30d-toggle").props.onPress?.();
        findByTestId(tree.root, "bot-graph-idle-bots-toggle").props.onPress?.();
      });
      await flushMicrotasks();

      expect(findByTestId(tree.root, "bot-live-active-filters")).toBeTruthy();
      expect(findByTestId(tree.root, "bot-live-filter-tag-includeHidden")).toBeTruthy();
      expect(findByTestId(tree.root, "bot-live-filter-tag-show30dOverlay")).toBeTruthy();
      expect(findByTestId(tree.root, "bot-live-filter-tag-showIdleBots")).toBeTruthy();

      // Remove a single tag and verify popover reflects same single-source state
      await act(async () => {
        findByTestId(tree.root, "bot-live-filter-tag-remove-includeHidden").props.onPress?.();
      });
      await flushMicrotasks();
      expect(
        tree.root.findAll((n) => n.props?.testID === "bot-live-filter-tag-includeHidden"),
      ).toHaveLength(0);
      expect(
        findByTestId(tree.root, "bot-graph-hidden-toggle").props.accessibilityState?.selected,
      ).toBe(false);

      // Clear all remaining tags
      await act(async () => {
        findByTestId(tree.root, "bot-live-filter-clear-all").props.onPress?.();
      });
      await flushMicrotasks();
      expect(tree.root.findAll((n) => n.props?.testID === "bot-live-active-filters")).toHaveLength(
        0,
      );
      expect(
        findByTestId(tree.root, "bot-graph-overlay-30d-toggle").props.accessibilityState?.selected,
      ).toBe(false);
    } finally {
      await act(async () => {
        tree?.unmount();
      });
      mockDoc.restore();
      reg.dispose();
    }
  });

  it("PR-E1: fixes 1024px edge preview avoidance, LOW-2 transformOrigin/spacer/zoom-anchor/maxTopShift col sync, and local elapsed timer cleanup", async () => {
    // 1. Narrow desktop min-width contracts
    expect(computeLiveGraphMinWidth(4)).toBe(872);
    expect(computeLiveGraphMinWidth(3)).toBe(618);

    // 2. COO -> CTO edge preview at 1024x768 avoids overlapping adjacent nodes & accounts for scroll offset
    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const visibleWs = filterLiveWorkspaces(topo.workspaceGroups).visible;
    const visibleBots = topo.bots.filter((b) => b.hidden !== true);
    const layout1024 = computeLiveGraphLayout({
      topology: topo,
      visibleBots,
      visibleWorkspaces: visibleWs,
      show30dOverlay: false,
      width: 998,
    });
    const cooToCto = layout1024.edgePaths.find(
      (ep) => ep.fromNodeKey === "bot:acme-coo" && ep.toNodeKey === "bot:acme-cto",
    );
    expect(cooToCto).toBeDefined();
    const allNodes = [
      ...layout1024.ownerRects,
      ...layout1024.botRects,
      ...layout1024.workspaceRects,
    ];
    const previewHeight = 132;
    const placementNoScroll = computeEdgePreviewPosition({
      edgeMidX: cooToCto!.midX,
      edgeMidY: cooToCto!.midY,
      viewportWidth: 1000,
      viewportHeight: 620,
      scrollLeft: 0,
      scrollTop: 0,
      canvasZoom: 1,
      canvasPan: { x: 0, y: 0 },
      previewHeight,
      nodeRects: allNodes,
    });
    expect(placementNoScroll.width).toBeLessThanOrEqual(220);
    expect(placementNoScroll.left).toBeGreaterThanOrEqual(8);
    expect(placementNoScroll.left + placementNoScroll.width).toBeLessThanOrEqual(992);
    expect(placementNoScroll.top).toBeGreaterThanOrEqual(8);
    expect(placementNoScroll.top + previewHeight).toBeLessThanOrEqual(612);

    const calcOverlap = (p: { left: number; top: number; width: number }, scrollY: number) => {
      let area = 0;
      for (const n of allNodes) {
        const ox = Math.min(p.left + p.width, n.x + n.width) - Math.max(p.left, n.x);
        const oy =
          Math.min(p.top + previewHeight, n.y - scrollY + n.height) -
          Math.max(p.top, n.y - scrollY);
        if (ox > 0 && oy > 0) area += ox * oy;
      }
      return area;
    };
    const placementScrolled = computeEdgePreviewPosition({
      edgeMidX: cooToCto!.midX,
      edgeMidY: cooToCto!.midY,
      viewportWidth: 1000,
      viewportHeight: 620,
      scrollLeft: 0,
      scrollTop: 80,
      canvasZoom: 1,
      canvasPan: { x: 0, y: 0 },
      previewHeight,
      nodeRects: allNodes,
    });
    expect(calcOverlap(placementScrolled, 80)).toBeLessThanOrEqual(
      calcOverlap(placementNoScroll, 80),
    );

    // 3. LOW-2 / HIGH-3: zoom around pointer keeps world point stationary via scroll+non-negative pan
    const prevZoom = 1;
    const prevPan = { x: 20, y: 10 };
    const anchorX = 320;
    const anchorY = 240;
    const worldXBefore = (anchorX - prevPan.x) / prevZoom;
    const worldYBefore = (anchorY - prevPan.y) / prevZoom;
    const zoomed = computeZoomAroundPoint({
      prevZoom,
      nextZoom: 1.3,
      prevPan,
      anchorX,
      anchorY,
      scrollLeft: 0,
      scrollTop: 0,
      layoutWidth: 1000,
      layoutHeight: 700,
      viewportWidth: 960,
      viewportHeight: 600,
    });
    expect(zoomed.zoom).toBe(1.3);
    expect(zoomed.pan.x).toBeGreaterThanOrEqual(0);
    expect(zoomed.pan.y).toBeGreaterThanOrEqual(0);
    const worldXAfter = (anchorX + zoomed.scroll.x - zoomed.pan.x) / zoomed.zoom;
    const worldYAfter = (anchorY + zoomed.scroll.y - zoomed.pan.y) / zoomed.zoom;
    expect(Math.abs(worldXAfter - worldXBefore)).toBeLessThan(1.5);
    expect(Math.abs(worldYAfter - worldYBefore)).toBeLessThan(1.5);

    const clampedFar = clampCanvasPan({
      x: 99999,
      y: -99999,
      layoutWidth: 1000,
      layoutHeight: 700,
      zoom: 1,
      viewportWidth: 960,
      viewportHeight: 600,
    });
    expect(clampedFar.x).toBeLessThan(1000);
    expect(clampedFar.y).toBe(0);

    // MEDIUM-1: NaN / zoom <= 0 guards on math helpers
    expect(
      clampCanvasPan({
        x: Number.NaN,
        y: Number.NaN,
        layoutWidth: Number.NaN,
        layoutHeight: -5,
        zoom: 0,
        viewportWidth: Number.NaN,
        viewportHeight: Number.NaN,
      }),
    ).toEqual({ x: 0, y: 0 });
    expect(
      computeCanvasSpacerSize({
        layoutWidth: Number.NaN,
        layoutHeight: 400,
        zoom: -1,
        pan: { x: Number.NaN, y: 20 },
      }),
    ).toEqual({ width: 0, height: 220 });
    const centeredOffsetPlacement = computeEdgePreviewPosition({
      edgeMidX: 300,
      edgeMidY: 200,
      viewportWidth: 1200,
      viewportHeight: 700,
      scrollLeft: 0,
      scrollTop: 0,
      stageOffsetX: 120,
      stageOffsetY: 40,
      canvasZoom: -2,
      canvasPan: { x: Number.NaN, y: Number.NaN },
      previewHeight: Number.NaN,
      nodeRects: allNodes,
    });
    expect(Number.isFinite(centeredOffsetPlacement.left)).toBe(true);
    expect(Number.isFinite(centeredOffsetPlacement.top)).toBe(true);

    // Spacer expands with positive pan
    const spacerNoPan = computeCanvasSpacerSize({
      layoutWidth: 1000,
      layoutHeight: 700,
      zoom: 1.2,
      pan: { x: 0, y: 0 },
    });
    const spacerWithPan = computeCanvasSpacerSize({
      layoutWidth: 1000,
      layoutHeight: 700,
      zoom: 1.2,
      pan: { x: 100, y: 50 },
    });
    expect(spacerWithPan.width).toBe(spacerNoPan.width + 100);
    expect(spacerWithPan.height).toBe(spacerNoPan.height + 50);

    // 4. maxTopShift synchronizes column headers with node rects
    const bypassTopo = makeAllNormalTopology();
    // Create a bypass edge Owner -> Workspace to trigger top bypass arc & maxTopShift if needed
    const bypassWithEdge: BotGraphTopologyPayload = {
      ...bypassTopo,
      edges: [
        ...bypassTopo.edges,
        {
          edgeKey: "member:alice->ws:ws_1:a",
          kind: "bot_workspace",
          fromNodeKey: bypassTopo.members[0]!.nodeKey,
          toNodeKey: bypassTopo.workspaceGroups[0]!.nodeKey,
          count: 1,
          severity: "normal",
          rootTaskIds: [],
          items: [],
        },
      ],
    };
    const bypassLayout = computeLiveGraphLayout({
      topology: bypassWithEdge,
      visibleBots: bypassWithEdge.bots,
      visibleWorkspaces: bypassWithEdge.workspaceGroups,
      show30dOverlay: false,
      width: 998,
    });
    expect(bypassLayout.topShift).toBeGreaterThan(0);
    bypassLayout.columns.forEach((col) => {
      expect(col.y).toBe(12 + bypassLayout.topShift);
    });

    // 5. Duration & model formatters
    const baseMs = Date.parse("2027-01-01T12:00:00.000Z");
    expect(formatLiveElapsedDuration("2027-01-01T11:55:00.000Z", baseMs)).toBe("5m");
    expect(formatLiveElapsedDuration(null, baseMs)).toBeNull();
    expect(formatLiveElapsedDuration("invalid", baseMs)).toBeNull();
    expect(formatCompactModelLabel("antigravity", "org/gemini-helium", "high")).toBe(
      "gemini-helium · high",
    );
    expect(formatCompactModelLabel(null, null, null)).toBeNull();

    // 6. First-frame transformOrigin === "0 0" on web, graceful empty omission, and local timer cleanup
    const savedEnv = capturePlatformAndWindow();
    setPlatformOs("web");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-01T12:00:00.000Z"));
    let tree: TestRenderer.ReactTestRenderer | undefined;
    try {
      const legacyTopo = makeAllNormalTopology();
      // Remove all optional PR-E1 fields to verify zero empty placeholders
      legacyTopo.workspaceGroups = legacyTopo.workspaceGroups.map((ws) => ({
        ...ws,
        activeTaskTitle: undefined,
        callerBotId: undefined,
        requester: undefined,
        sourceThreadId: undefined,
        originServerId: undefined,
        provider: undefined,
        model: undefined,
        thinkingOptionId: undefined,
        hostStatus: undefined,
        relatedPrUrl: undefined,
        prState: undefined,
        isDirty: undefined,
        concurrency: undefined,
        activeAgents: ws.activeAgents.map((ag) => ({
          ...ag,
          runtimeStatus: "running",
        })),
        activeTurnStartedAt: "2027-01-01T11:58:00.000Z",
      }));
      act(() => {
        tree = TestRenderer.create(
          <BotGraphLiveView
            topology={legacyTopo}
            show30dOverlay={false}
            showIdleBots={false}
            selectedKey={null}
            containerWidth={1024}
            theme={DARK_THEME}
            isActive
            onToggle30dOverlay={vi.fn()}
            onToggleIdleBots={vi.fn()}
            onSelect={vi.fn()}
            onOpenBotSchedules={vi.fn()}
            onOpenRootTask={vi.fn()}
            onJumpToTriggers={vi.fn()}
            onJumpToArchivedWorkspaces={vi.fn()}
          />,
        );
      });
      const stageStyle = StyleSheet.flatten(
        findByTestId(tree!.root, "bot-live-canvas").props.style,
      ) as Record<string, unknown>;
      expect(stageStyle.transformOrigin).toBe("0 0");
      expect(vi.getTimerCount()).toBeGreaterThanOrEqual(1);

      const wsId = legacyTopo.workspaceGroups[0]!.workspaceId!;
      // No task title placeholder rendered when omitted
      expect(tree!.root.findAll((n) => n.props?.testID === `ws-task-title-${wsId}`)).toHaveLength(
        0,
      );
      // Elapsed ticks locally after 60s (2m -> 3m)
      const metaBefore = findByTestId(tree!.root, `ws-meta-line-${wsId}`);
      expect(metaBefore.props.children).toContain("2m");
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      const metaAfter = findByTestId(tree!.root, `ws-meta-line-${wsId}`);
      expect(metaAfter.props.children).toContain("3m");

      // isActive={false} cleans up the 30s local interval
      act(() => {
        tree!.update(
          <BotGraphLiveView
            topology={legacyTopo}
            show30dOverlay={false}
            showIdleBots={false}
            selectedKey={null}
            containerWidth={1024}
            theme={DARK_THEME}
            isActive={false}
            onToggle30dOverlay={vi.fn()}
            onToggleIdleBots={vi.fn()}
            onSelect={vi.fn()}
            onOpenBotSchedules={vi.fn()}
            onOpenRootTask={vi.fn()}
            onJumpToTriggers={vi.fn()}
            onJumpToArchivedWorkspaces={vi.fn()}
          />,
        );
      });
      expect(vi.getTimerCount()).toBe(0);

      // Re-activate then unmount cleans up interval
      act(() => {
        tree!.update(
          <BotGraphLiveView
            topology={legacyTopo}
            show30dOverlay={false}
            showIdleBots={false}
            selectedKey={null}
            containerWidth={1024}
            theme={DARK_THEME}
            isActive
            onToggle30dOverlay={vi.fn()}
            onToggleIdleBots={vi.fn()}
            onSelect={vi.fn()}
            onOpenBotSchedules={vi.fn()}
            onOpenRootTask={vi.fn()}
            onJumpToTriggers={vi.fn()}
            onJumpToArchivedWorkspaces={vi.fn()}
          />,
        );
      });
      expect(vi.getTimerCount()).toBeGreaterThanOrEqual(1);
      await act(async () => {
        tree?.unmount();
      });
      tree = undefined;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      if (tree) {
        await act(async () => {
          tree?.unmount();
        });
      }
      vi.useRealTimers();
      restorePlatformAndWindow(savedEnv);
    }
  });

  it("PR-E1 drawer: deduplicates identical origin/host, shows CTO workspace count badge, and catches openExternalUrl rejection", async () => {
    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const cto = topo.bots.find((b) => b.botId === "acme-cto")!;
    const ctoWorkspaces = topo.workspaceGroups.filter(
      (wg) =>
        wg.ownerId === `bot:${cto.botId}` ||
        wg.activeAgents.some((ag) => ag.ownerBotId === cto.botId),
    );
    expect(ctoWorkspaces.length).toBeGreaterThan(0);

    const openMock = vi.mocked(openExternalUrl);
    openMock.mockRejectedValueOnce(new Error("blocked external url"));

    let drawerTree: TestRenderer.ReactTestRenderer | undefined;
    try {
      act(() => {
        drawerTree = TestRenderer.create(
          <BotGraphDetailDrawer
            selection={{ kind: "bot", bot: cto, initialTab: "workspaces" }}
            hostId="mac-studio-01"
            actorMemberId="maya"
            topology={topo}
            flow={null}
            wideDesktop
            theme={DARK_THEME}
            layout={{ compact: false, platform: "web" }}
            onClose={vi.fn()}
            onOpenTaskFlow={vi.fn()}
            onLocateInTopology={vi.fn()}
            onPermissionCompleted={vi.fn()}
          />,
        );
      });
      // Tab badge reflects related workspace count (not runningAgentCount = 0)
      const wsTab = findByTestId(drawerTree!.root, "bot-graph-drawer-tab-workspaces");
      expect(collectText(wsTab).join(" ")).toContain(String(ctoWorkspaces.length));

      // Verify originServerId === hostId is deduplicated inside ws-cc-05 meta block
      const ws05 = topo.workspaceGroups.find((w) => w.workspaceId === "ws-cc-05")!;
      act(() => {
        drawerTree!.update(
          <BotGraphDetailDrawer
            selection={{ kind: "workspace", workspace: ws05 }}
            hostId="mac-studio-01"
            actorMemberId="maya"
            topology={topo}
            flow={null}
            wideDesktop
            theme={DARK_THEME}
            layout={{ compact: false, platform: "web" }}
            onClose={vi.fn()}
            onOpenTaskFlow={vi.fn()}
            onLocateInTopology={vi.fn()}
            onPermissionCompleted={vi.fn()}
          />,
        );
      });
      const metaText = collectText(
        findByTestId(drawerTree!.root, "bot-graph-ws-meta-ws-cc-05"),
      ).join(" ");
      expect(metaText).not.toContain("来源主机 build-node-01");
      expect(metaText).toContain("build-node-01 · 在线");

      // openExternalUrl rejection is swallowed safely (no unhandledRejection)
      const prBtn = findByTestId(drawerTree!.root, "bot-graph-ws-pr-link-ws-cc-05");
      await act(async () => {
        prBtn.props.onPress?.();
        await Promise.resolve();
      });
      expect(openMock).toHaveBeenCalledWith(ws05.relatedPrUrl);
    } finally {
      if (drawerTree) {
        await act(async () => {
          drawerTree?.unmount();
        });
      }
    }
  });

  it("keeps centered stage centered on 130% zoom with stageOffset, clamps scroll bounds, and resets scroll offsets on zoom reset", () => {
    // Stage fits at rest: layoutWidth=872 inside viewportWidth=1000 => stageOffsetX=64.
    const centeredAt130 = computeZoomAroundPoint({
      prevZoom: 1,
      nextZoom: 1.3,
      prevPan: { x: 0, y: 0 },
      anchorX: 500 - 64,
      anchorY: 300 - 40,
      scrollLeft: 0,
      scrollTop: 0,
      stageOffsetX: 64,
      stageOffsetY: 40,
      layoutWidth: 872,
      layoutHeight: 520,
      viewportWidth: 1000,
      viewportHeight: 600,
    });
    const expectedScrollX = Math.round(436 * 1.3 - 500);
    expect(centeredAt130.scroll.x).toBe(expectedScrollX);
    expect(centeredAt130.pan.x).toBe(0);
    // Left and right overflow should match within 1px instead of snapping toward right edge.
    const scaledW = Math.round(872 * 1.3);
    const leftOverflow = centeredAt130.scroll.x;
    const rightOverflow = scaledW - 1000 - centeredAt130.scroll.x;
    expect(Math.abs(leftOverflow - rightOverflow)).toBeLessThanOrEqual(1);

    // Zooming near right edge must never return scroll past max scrollable range.
    const rightEdge = computeZoomAroundPoint({
      prevZoom: 1,
      nextZoom: 1.3,
      prevPan: { x: 0, y: 0 },
      anchorX: 1200,
      anchorY: 500,
      scrollLeft: 0,
      scrollTop: 0,
      layoutWidth: 872,
      layoutHeight: 520,
      viewportWidth: 1000,
      viewportHeight: 600,
    });
    expect(rightEdge.scroll.x).toBeLessThanOrEqual(
      Math.max(0, Math.round(872 * 1.3 + rightEdge.pan.x - 1000)),
    );

    // Reset clears both scroll views back to (0, 0), and zoom-in commits scrollTo post-layout.
    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const scrollHCalls: Array<{ x?: number; animated?: boolean }> = [];
    const scrollVCalls: Array<{ y?: number; animated?: boolean }> = [];
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(
        <BotGraphLiveView
          topology={topo}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
        {
          createNodeMock: (el) => {
            if (el.type === "MockScrollView") {
              if ((el.props as { horizontal?: boolean })?.horizontal) {
                return {
                  scrollTo: (opts: { x?: number; animated?: boolean }) => scrollHCalls.push(opts),
                };
              }
              return {
                scrollTo: (opts: { y?: number; animated?: boolean }) => scrollVCalls.push(opts),
              };
            }
            return null;
          },
        },
      );
    });
    act(() => {
      findByTestId(tree.root, "bot-live-canvas-viewport").props.onLayout?.({
        nativeEvent: { layout: { width: 1000, height: 600 } },
      });
    });
    act(() => {
      findByTestId(tree.root, "bot-live-zoom-in-btn").props.onPress?.();
    });
    act(() => {
      findByTestId(tree.root, "bot-live-zoom-in-btn").props.onPress?.();
    });
    expect(collectText(findByTestId(tree.root, "bot-live-zoom-label")).join("")).toBe("130%");
    expect(scrollHCalls.length).toBeGreaterThanOrEqual(1);
    const lastZoomScrollX = scrollHCalls.at(-1)?.x ?? -1;
    expect(lastZoomScrollX).toBeGreaterThanOrEqual(0);

    scrollHCalls.length = 0;
    scrollVCalls.length = 0;
    act(() => {
      findByTestId(tree.root, "bot-live-zoom-reset-btn").props.onPress?.();
    });
    expect(collectText(findByTestId(tree.root, "bot-live-zoom-label")).join("")).toBe("100%");
    expect(scrollHCalls.at(-1)).toEqual({ x: 0, animated: false });
    expect(scrollVCalls.at(-1)).toEqual({ y: 0, animated: false });
    act(() => {
      tree.unmount();
    });
  });

  it("never leaks pendingScrollRef across mount, boundary zoom clicks, reset at 100%, or subsequent pan/refresh", () => {
    setPlatformOs("web");
    const domListeners = new Map<string, (ev: unknown) => void>();
    const fakeViewportNode = {
      style: {} as Record<string, string>,
      addEventListener(type: string, fn: (ev: unknown) => void) {
        domListeners.set(type, fn);
      },
      removeEventListener(type: string) {
        domListeners.delete(type);
      },
    };
    const scrollHCalls: Array<{ x?: number; animated?: boolean }> = [];
    const scrollVCalls: Array<{ y?: number; animated?: boolean }> = [];
    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });

    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(
        <BotGraphLiveView
          topology={topo}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
        {
          createNodeMock: (el) => {
            const props = el.props as { testID?: string; horizontal?: boolean };
            if (props?.testID === "bot-live-canvas-viewport") {
              return fakeViewportNode;
            }
            if (el.type === "MockScrollView") {
              if (props?.horizontal) {
                return {
                  scrollTo: (opts: { x?: number; animated?: boolean }) => scrollHCalls.push(opts),
                };
              }
              return {
                scrollTo: (opts: { y?: number; animated?: boolean }) => scrollVCalls.push(opts),
              };
            }
            return null;
          },
        },
      );
    });

    // 1. Fresh mount at default state (zoom=1, pan=0) must NOT emit any scrollTo(0, 0).
    expect(scrollHCalls).toHaveLength(0);
    expect(scrollVCalls).toHaveLength(0);

    // 2. Simulate manual scroll, then drag-pan and a same-host topology refresh (no snap back).
    const scrollViews = tree.root.findAll((n) => String(n.type) === "MockScrollView");
    const hScroll = scrollViews.find((n) => (n.props as { horizontal?: boolean }).horizontal)!;
    const vScroll = scrollViews.find(
      (n) =>
        !(n.props as { horizontal?: boolean }).horizontal &&
        typeof n.props?.onScroll === "function",
    )!;
    act(() => {
      hScroll.props.onScroll?.({ nativeEvent: { contentOffset: { x: 120, y: 0 } } });
      vScroll.props.onScroll?.({ nativeEvent: { contentOffset: { x: 0, y: 80 } } });
    });
    act(() => {
      domListeners.get("pointerdown")?.({
        button: 0,
        pointerId: 1,
        clientX: 100,
        clientY: 100,
        target: { tagName: "DIV" },
      });
      domListeners.get("pointermove")?.({ pointerId: 1, clientX: 140, clientY: 120 });
      domListeners.get("pointerup")?.({});
    });
    act(() => {
      tree.update(
        <BotGraphLiveView
          topology={{ ...topo, generatedAt: "2027-01-01T00:00:30.000Z" }}
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          onToggle30dOverlay={() => {}}
          onToggleIdleBots={() => {}}
          onSelect={() => {}}
          onOpenBotSchedules={() => {}}
          onOpenRootTask={() => {}}
          onJumpToTriggers={() => {}}
          onJumpToArchivedWorkspaces={() => {}}
        />,
      );
    });
    expect(scrollHCalls).toHaveLength(0);
    expect(scrollVCalls).toHaveLength(0);

    // 3. Reset at 100% consumes pendingScrollRef immediately via scrollCommitSeq; subsequent drag does not bounce back.
    act(() => {
      findByTestId(tree.root, "bot-live-zoom-reset-btn").props.onPress?.();
    });
    expect(scrollHCalls.at(-1)).toEqual({ x: 0, animated: false });
    expect(scrollVCalls.at(-1)).toEqual({ y: 0, animated: false });
    scrollHCalls.length = 0;
    scrollVCalls.length = 0;

    act(() => {
      hScroll.props.onScroll?.({ nativeEvent: { contentOffset: { x: 90, y: 0 } } });
      domListeners.get("pointerdown")?.({
        button: 0,
        pointerId: 2,
        clientX: 100,
        clientY: 100,
        target: { tagName: "DIV" },
      });
      domListeners.get("pointermove")?.({ pointerId: 2, clientX: 130, clientY: 115 });
      domListeners.get("pointerup")?.({});
    });
    expect(scrollHCalls).toHaveLength(0);
    expect(scrollVCalls).toHaveLength(0);

    // 4. Clicking zoom-out past min boundary (no-op) must not queue a stale scrollTo.
    act(() => {
      for (let i = 0; i < 12; i += 1) {
        findByTestId(tree.root, "bot-live-zoom-out-btn").props.onPress?.();
      }
    });
    expect(collectText(findByTestId(tree.root, "bot-live-zoom-label")).join("")).toBe("50%");
    scrollHCalls.length = 0;
    scrollVCalls.length = 0;
    act(() => {
      findByTestId(tree.root, "bot-live-zoom-out-btn").props.onPress?.();
    });
    act(() => {
      domListeners.get("pointerdown")?.({
        button: 0,
        pointerId: 3,
        clientX: 100,
        clientY: 100,
        target: { tagName: "DIV" },
      });
      domListeners.get("pointermove")?.({ pointerId: 3, clientX: 150, clientY: 130 });
      domListeners.get("pointerup")?.({});
    });
    expect(scrollHCalls).toHaveLength(0);
    expect(scrollVCalls).toHaveLength(0);

    act(() => {
      tree.unmount();
    });
  });
});
