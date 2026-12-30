import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer from "react-test-renderer";
import { Pressable, StyleSheet } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import enLocale from "../client/locales/en.json";
import * as previewHost from "../preview/host.js";

const toastMocks = vi.hoisted(() => ({
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

const modalCaptureBox = vi.hoisted(() => ({
  calls: [] as Array<{ open?: boolean; title?: string; hasContentWrapper: boolean }>,
}));

type PreviewHostModule = typeof import("../preview/host.js");
const hostModuleBox = vi.hoisted(() => ({ current: null as PreviewHostModule | null }));
hostModuleBox.current = previewHost;

const hostsOverrideBox = vi.hoisted(() => ({
  current: null as ReadonlyArray<{ serverId: string; label: string }> | null,
}));

vi.mock("@getpaseo/plugin/client", async () => {
  const utils = await import("./helpers/rnw-test-utils.js");
  const base = utils.createBotUiClientMock({ hostModuleBox, hostsOverrideBox });
  return {
    ...base,
    useTranslation: () => ({
      t: (key: string, params?: Record<string, string | number>) => {
        const parts = key.split(".");
        let cursor: unknown = enLocale;
        parts.forEach((part) => {
          cursor =
            cursor && typeof cursor === "object"
              ? (cursor as Record<string, unknown>)[part]
              : undefined;
        });
        let text = typeof cursor === "string" ? cursor : key;
        if (params) {
          Object.entries(params).forEach(([k, v]) => {
            text = text.replaceAll(`{{${k}}}`, String(v));
          });
        }
        return text;
      },
      locale: "en",
    }),
  };
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  const ModalContent = ({ children }: { children?: React.ReactNode }) =>
    ReactMod.createElement(RnMod.View, { testID: "modal-content" }, children);
  return {
    Icon: ({ name }: { name?: string }) =>
      ReactMod.createElement(RnMod.View, { accessibilityLabel: `icon:${name ?? "unknown"}` }),
    Loading: () => ReactMod.createElement(RnMod.View, { testID: "loading" }),
    Modal: Object.assign(
      ({
        open,
        title,
        children,
      }: {
        open?: boolean;
        title?: string;
        children?: React.ReactNode;
      }) => {
        const arr = ReactMod.Children.toArray(children);
        const hasContentWrapper = arr.some(
          (child) => ReactMod.isValidElement(child) && child.type === ModalContent,
        );
        modalCaptureBox.calls.push({ open, title, hasContentWrapper });
        return open ? ReactMod.createElement(RnMod.View, { testID: "mock-modal" }, children) : null;
      },
      { Content: ModalContent },
    ),
    ScrollView: ({ children, ...rest }: { children?: React.ReactNode }) =>
      ReactMod.createElement(RnMod.View, rest, children),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    useToast: () => toastMocks,
    AgentChat: ({ agentId }: { agentId: string }) =>
      ReactMod.createElement(RnMod.View, { testID: `agent-chat:${agentId}` }),
  };
});

import {
  formatNavHistoryEntryLabel,
  isRawServerId,
  NavHistoryControls,
  resolveNavHistoryHostLabel,
} from "../client/nav-history-controls.js";
import type { NavHistoryEntry } from "../client/sidebar-history.js";
import {
  capturePlatformAndWindow,
  collectNativeViolations,
  collectTextContent,
  restorePlatformAndWindow,
  setPlatformOs,
  TEST_BOT_THEME,
} from "./helpers/rnw-test-utils.js";

const PLATFORM_WINDOW_SNAPSHOT = capturePlatformAndWindow();

const SAMPLE_ENTRIES: NavHistoryEntry[] = [
  {
    kind: "bot-thread",
    key: "bot:srv_unknown999:bot-coo:thr-0",
    hostId: "srv_unknown999",
    botId: "bot-coo",
    botName: "COO",
    threadId: "thr-0",
    title: "Unknown host check",
  },
  {
    kind: "bot-thread",
    key: "bot:srv_ezdev1:bot-ops:thr-1",
    hostId: "srv_ezdev1",
    botId: "bot-ops",
    botName: "Ops Sentinel",
    threadId: "thr-1",
    title: "Queue stall alert",
  },
  {
    kind: "bot-thread",
    key: "bot:srv_xZ0OKidilshH:bot-coo:thr-2",
    hostId: "srv_xZ0OKidilshH",
    botId: "bot-coo",
    botName: "COO",
    threadId: "thr-2",
    title: "Verify nav history overlay",
    archived: true,
  },
  {
    kind: "bot-thread",
    key: "bot:srv_xZ0OKidilshH:bot-coo:thr-3",
    hostId: "srv_xZ0OKidilshH",
    botId: "bot-coo",
    botName: "COO",
    threadId: "thr-3",
    title: "Active planning thread",
    archived: false,
  },
];

describe("NavHistoryControls overlay, host labels & prefix dedup", () => {
  afterEach(() => {
    hostsOverrideBox.current = null;
    modalCaptureBox.calls = [];
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
    vi.restoreAllMocks();
  });

  it("maps hostId to readable label, omits same host, and never leaks raw srv_* IDs", () => {
    expect(isRawServerId("srv_xZ0OKidilshH")).toBe(true);
    expect(isRawServerId("mac-studio-01")).toBe(false);
    expect(isRawServerId("m4")).toBe(false);

    const hostLabels = new Map<string, string>([
      ["srv_xZ0OKidilshH", "m4"],
      ["srv_ezdev1", "ez-dev1"],
      ["srv_mapped_raw", "srv_still_raw"],
      ["linux-runner-eu", "linux-runner-eu"],
    ]);

    expect(
      resolveNavHistoryHostLabel("srv_xZ0OKidilshH", {
        currentHostId: "srv_xZ0OKidilshH",
        hostLabels,
      }),
    ).toBeNull();
    expect(
      resolveNavHistoryHostLabel("srv_ezdev1", {
        currentHostId: "srv_xZ0OKidilshH",
        hostLabels,
      }),
    ).toBe("ez-dev1");
    expect(
      resolveNavHistoryHostLabel("srv_unknown999", {
        currentHostId: "srv_xZ0OKidilshH",
        hostLabels,
      }),
    ).toBeNull();
    expect(
      resolveNavHistoryHostLabel("srv_mapped_raw", {
        currentHostId: "srv_xZ0OKidilshH",
        hostLabels,
      }),
    ).toBeNull();
    expect(
      resolveNavHistoryHostLabel("linux-runner-eu", {
        currentHostId: "mac-studio-01",
        hostLabels,
      }),
    ).toBe("linux-runner-eu");
    expect(
      resolveNavHistoryHostLabel("unmapped-host-id", {
        currentHostId: "mac-studio-01",
        hostLabels,
      }),
    ).toBeNull();
  });

  it("strips duplicate current Bot prefix and embedded prefixes, and falls back for bare internal IDs", () => {
    const t = ((key: string) => {
      const map: Record<string, string> = {
        "sidebarView.navArchivedSuffix": " (archived)",
        "sidebarView.navFallbackBotThread": "Bot thread",
        "sidebarView.navFallbackAgent": "Agent session",
        "sidebarView.navFallbackWorkspace": "Workspace",
        "sidebarView.navFallbackScreen": "Page",
      };
      return map[key] ?? key;
    }) as Parameters<typeof formatNavHistoryEntryLabel>[1];

    expect(
      formatNavHistoryEntryLabel(SAMPLE_ENTRIES[3], t, {
        currentBotId: "bot-coo",
        currentHostId: "srv_xZ0OKidilshH",
      }),
    ).toBe("Active planning thread");
    expect(
      formatNavHistoryEntryLabel(SAMPLE_ENTRIES[2], t, {
        currentBotId: "bot-coo",
        currentHostId: "srv_xZ0OKidilshH",
      }),
    ).toBe("Verify nav history overlay (archived)");
    expect(
      formatNavHistoryEntryLabel(SAMPLE_ENTRIES[2], t, {
        includeArchivedSuffix: false,
        currentBotId: "bot-coo",
        currentHostId: "srv_xZ0OKidilshH",
      }),
    ).toBe("Verify nav history overlay");
    expect(
      formatNavHistoryEntryLabel(SAMPLE_ENTRIES[1], t, {
        currentBotId: "bot-coo",
        currentHostId: "srv_xZ0OKidilshH",
      }),
    ).toBe("Ops Sentinel · Queue stall alert");
    expect(
      formatNavHistoryEntryLabel(SAMPLE_ENTRIES[0], t, {
        currentBotId: "bot-coo",
        currentHostId: "srv_xZ0OKidilshH",
      }),
    ).toBe("COO · Unknown host check");

    // Embedded "<BotName> · #3" and "<BotName>: Webhook" titles
    const embeddedHash: NavHistoryEntry = {
      kind: "bot-thread",
      key: "bot:srv_xZ0OKidilshH:bot-coo:thr-hash",
      hostId: "srv_xZ0OKidilshH",
      botId: "bot-coo",
      botName: "COO",
      threadId: "thr-hash",
      title: "COO · #3",
    };
    const embeddedColon: NavHistoryEntry = {
      kind: "bot-thread",
      key: "bot:srv_xZ0OKidilshH:bot-coo:thr-colon",
      hostId: "srv_xZ0OKidilshH",
      botId: "bot-coo",
      botName: "COO",
      threadId: "thr-colon",
      title: "COO: Webhook",
    };
    expect(
      formatNavHistoryEntryLabel(embeddedHash, t, {
        currentBotId: "bot-coo",
        currentHostId: "srv_xZ0OKidilshH",
      }),
    ).toBe("#3");
    expect(
      formatNavHistoryEntryLabel(embeddedHash, t, {
        currentBotId: "bot-other",
        currentHostId: "srv_xZ0OKidilshH",
      }),
    ).toBe("COO · #3");
    expect(
      formatNavHistoryEntryLabel(embeddedColon, t, {
        currentBotId: "bot-coo",
        currentHostId: "srv_xZ0OKidilshH",
      }),
    ).toBe("Webhook");
    expect(
      formatNavHistoryEntryLabel(embeddedColon, t, {
        currentBotId: "bot-other",
        currentHostId: "srv_xZ0OKidilshH",
      }),
    ).toBe("COO · Webhook");

    // Bare ID fallbacks never leak internal identifiers or entry.key
    expect(
      formatNavHistoryEntryLabel(
        {
          kind: "bot-thread",
          key: "bot:srv_x:bot_1:thr_abc",
          hostId: "srv_x",
          botId: "bot_1",
          threadId: "thr_abc",
        },
        t,
      ),
    ).toBe("Bot thread");
    expect(
      formatNavHistoryEntryLabel(
        {
          kind: "bot-thread",
          key: "bot:srv_x:bot_1:thr_abc",
          hostId: "srv_x",
          botId: "bot_1",
          botName: "COO",
          threadId: "thr_abc",
          title: "thr_abc",
        },
        t,
      ),
    ).toBe("COO");
    expect(
      formatNavHistoryEntryLabel(
        { kind: "agent", key: "agent:srv_x:ag_999", hostId: "srv_x", agentId: "ag_999" },
        t,
      ),
    ).toBe("Agent session");
    expect(
      formatNavHistoryEntryLabel(
        {
          kind: "workspace",
          key: "ws:srv_x:wks_123",
          hostId: "srv_x",
          workspaceId: "wks_123",
        },
        t,
      ),
    ).toBe("Workspace");
    expect(
      formatNavHistoryEntryLabel(
        {
          kind: "workspace",
          key: "ws:srv_x:550e8400-e29b-41d4-a716-446655440000",
          hostId: "srv_x",
          workspaceId: "550e8400-e29b-41d4-a716-446655440000",
        },
        t,
      ),
    ).toBe("Workspace");
    expect(
      formatNavHistoryEntryLabel(
        { kind: "screen", key: "screen:srv_x:custom-id", screenId: "custom-id" },
        t,
      ),
    ).toBe("Page");
  });

  it("renders floating absolute overlay on web, sets DOM titles, dismisses on Escape/pointerdown, and cleans up listeners", async () => {
    setPlatformOs("web");
    hostsOverrideBox.current = [
      { serverId: "srv_xZ0OKidilshH", label: "m4" },
      { serverId: "srv_ezdev1", label: "ez-dev1" },
    ];
    const listeners = new Map<string, Array<(e: unknown) => void>>();
    const mockBtnNode = {
      setAttribute: vi.fn(),
      removeAttribute: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      contains: () => false,
    };
    const removeSpy = vi.fn((type: string, fn: (e: unknown) => void) => {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    });
    (globalThis as { window?: unknown }).window = {
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener: removeSpy,
    };

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <NavHistoryControls
          canGoBack
          canGoForward={false}
          backEntry={SAMPLE_ENTRIES[2]}
          forwardEntry={null}
          entries={SAMPLE_ENTRIES}
          currentIndex={3}
          currentHostId="srv_xZ0OKidilshH"
          currentHostLabel="m4"
          currentBotId="bot-coo"
          theme={TEST_BOT_THEME}
          showSourcePill
          showHistoryMenu
          testIDPrefix="bot-workbench-nav"
          onBack={() => {}}
          onForward={() => {}}
          onGoTo={() => {}}
        />,
        {
          createNodeMock: () => mockBtnNode,
        },
      );
    });

    try {
      // Web DOM title attribute is wired through setWebElementTitle.
      expect(mockBtnNode.setAttribute).toHaveBeenCalledWith(
        "title",
        expect.stringContaining("Verify nav history overlay"),
      );

      // Source pill strips duplicate "COO · " prefix.
      const sourcePill = renderer.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-nav-source-pill",
      );
      const sourcePillText = collectTextContent(sourcePill).join("");
      expect(sourcePillText).toContain("Back to Verify nav history overlay");
      expect(sourcePillText).not.toContain("COO · ");

      // Toggle floating popover open.
      const menuBtn = renderer.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-nav-menu-btn",
      );
      const controlsRootClosed = renderer.root.find(
        (n) => n.props?.testID === "bot-workbench-nav-controls",
      );
      const closedRootStyle = StyleSheet.flatten(controlsRootClosed.props.style as never) as Record<
        string,
        unknown
      >;
      expect(closedRootStyle.zIndex).toBeUndefined();

      await act(async () => {
        menuBtn.props.onPress();
      });

      const controlsRootOpen = renderer.root.find(
        (n) => n.props?.testID === "bot-workbench-nav-controls",
      );
      const openRootStyle = StyleSheet.flatten(controlsRootOpen.props.style as never) as Record<
        string,
        unknown
      >;
      expect(Number(openRootStyle.zIndex)).toBeGreaterThanOrEqual(40);

      const popover = renderer.root.find(
        (n) => n.props?.testID === "bot-workbench-nav-menu-popover",
      );
      const popoverStyle = StyleSheet.flatten(popover.props.style as never) as Record<
        string,
        unknown
      >;
      expect(popoverStyle.position).toBe("absolute");
      expect(Number(popoverStyle.top)).toBeGreaterThanOrEqual(44);
      expect(typeof popoverStyle.zIndex).toBe("number");
      expect(Number(popoverStyle.zIndex)).toBeGreaterThanOrEqual(40);

      // Web path must NOT mount inline unwrapped <Modal>.
      expect(modalCaptureBox.calls).toHaveLength(0);

      // Popover text: no raw srv_* IDs, same host omitted, cross-host shows readable label.
      const popoverText = collectTextContent(popover).join(" ");
      expect(popoverText).not.toContain("srv_xZ0OKidilshH");
      expect(popoverText).not.toContain("srv_ezdev1");
      expect(popoverText).not.toContain("srv_unknown999");
      expect(popoverText).toContain("ez-dev1");
      expect(popoverText).toContain("Ops Sentinel · Queue stall alert");
      expect(popoverText).toContain("Current");
      expect(renderer.root.findAll((n) => n.props?.testID === "nav-history-host-3")).toHaveLength(
        0,
      );
      expect(renderer.root.findAll((n) => n.props?.testID === "nav-history-host-2")).toHaveLength(
        0,
      );
      expect(renderer.root.findAll((n) => n.props?.testID === "nav-history-host-0")).toHaveLength(
        0,
      );
      expect(
        collectTextContent(
          renderer.root.find((n) => n.props?.testID === "nav-history-host-1"),
        ).join(""),
      ).toBe("ez-dev1");

      // Outside pointerdown dismisses popover and cleans up listeners.
      expect((listeners.get("pointerdown") ?? []).length).toBeGreaterThan(0);
      await act(async () => {
        (listeners.get("pointerdown") ?? []).forEach((fn) => fn({ target: {} }));
      });
      expect(
        renderer.root.findAll((n) => n.props?.testID === "bot-workbench-nav-menu-popover"),
      ).toHaveLength(0);
      expect(listeners.get("pointerdown") ?? []).toHaveLength(0);
      expect(listeners.get("keydown") ?? []).toHaveLength(0);

      // Re-open and dismiss with Escape.
      await act(async () => {
        menuBtn.props.onPress();
      });
      expect(
        renderer.root.findAll((n) => n.props?.testID === "bot-workbench-nav-menu-popover"),
      ).toHaveLength(1);
      await act(async () => {
        (listeners.get("keydown") ?? []).forEach((fn) =>
          fn({ key: "Escape", preventDefault: () => {}, stopPropagation: () => {} }),
        );
      });
      expect(
        renderer.root.findAll((n) => n.props?.testID === "bot-workbench-nav-menu-popover"),
      ).toHaveLength(0);
      expect(listeners.get("pointerdown") ?? []).toHaveLength(0);
      expect(listeners.get("keydown") ?? []).toHaveLength(0);

      // Re-open and unmount -> listeners detach cleanly.
      await act(async () => {
        menuBtn.props.onPress();
      });
      expect((listeners.get("pointerdown") ?? []).length).toBeGreaterThan(0);
    } finally {
      await act(async () => {
        renderer.unmount();
      });
    }
    expect(listeners.get("pointerdown") ?? []).toHaveLength(0);
    expect(listeners.get("keydown") ?? []).toHaveLength(0);
    expect(removeSpy).toHaveBeenCalledWith("pointerdown", expect.any(Function), true);
    expect(removeSpy).toHaveBeenCalledWith("keydown", expect.any(Function), true);
  });

  it("wraps native history menu inside Modal.Content and keeps native-safe styles on iOS", async () => {
    setPlatformOs("ios");
    hostsOverrideBox.current = [{ serverId: "srv_xZ0OKidilshH", label: "m4" }];

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <NavHistoryControls
          canGoBack
          canGoForward={false}
          backEntry={SAMPLE_ENTRIES[2]}
          forwardEntry={null}
          entries={SAMPLE_ENTRIES}
          currentIndex={3}
          currentHostId="srv_xZ0OKidilshH"
          currentHostLabel="m4"
          currentBotId="bot-coo"
          theme={TEST_BOT_THEME}
          compactSourcePill
          showSourcePill
          showHistoryMenu
          testIDPrefix="bot-workbench-nav"
          onBack={() => {}}
          onForward={() => {}}
          onGoTo={() => {}}
        />,
      );
    });

    try {
      const sourcePill = renderer.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-nav-source-pill",
      );
      expect(collectTextContent(sourcePill).join("")).toBe("Back");

      const menuBtn = renderer.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-nav-menu-btn",
      );
      await act(async () => {
        menuBtn.props.onPress();
      });

      const lastModal = modalCaptureBox.calls[modalCaptureBox.calls.length - 1];
      expect(lastModal?.open).toBe(true);
      expect(lastModal?.hasContentWrapper).toBe(true);
      expect(collectNativeViolations(renderer.root)).toEqual([]);
    } finally {
      await act(async () => {
        renderer.unmount();
      });
    }
  });

  it("in compact mode shows back/forward arrows only when actionable and returns null when neither", async () => {
    setPlatformOs("ios");

    const mountCompact = async (canGoBack: boolean, canGoForward: boolean) => {
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <NavHistoryControls
            canGoBack={canGoBack}
            canGoForward={canGoForward}
            backEntry={canGoBack ? SAMPLE_ENTRIES[2] : null}
            forwardEntry={canGoForward ? SAMPLE_ENTRIES[3] : null}
            theme={TEST_BOT_THEME}
            compact
            testIDPrefix="compact-nav"
            onBack={() => {}}
            onForward={() => {}}
          />,
        );
      });
      return renderer;
    };

    const hasId = (r: TestRenderer.ReactTestRenderer, id: string) =>
      r.root.findAll((n) => n.props?.testID === id).length > 0;

    const rNone = await mountCompact(false, false);
    expect(hasId(rNone, "compact-nav-controls")).toBe(false);
    await act(async () => rNone.unmount());

    const rBackOnly = await mountCompact(true, false);
    expect(hasId(rBackOnly, "compact-nav-back-btn")).toBe(true);
    expect(hasId(rBackOnly, "compact-nav-forward-btn")).toBe(false);
    expect(collectNativeViolations(rBackOnly.root)).toEqual([]);
    await act(async () => rBackOnly.unmount());

    const rFwdOnly = await mountCompact(false, true);
    expect(hasId(rFwdOnly, "compact-nav-back-btn")).toBe(false);
    expect(hasId(rFwdOnly, "compact-nav-forward-btn")).toBe(true);
    expect(collectNativeViolations(rFwdOnly.root)).toEqual([]);
    await act(async () => rFwdOnly.unmount());

    const rBoth = await mountCompact(true, true);
    expect(hasId(rBoth, "compact-nav-back-btn")).toBe(true);
    expect(hasId(rBoth, "compact-nav-forward-btn")).toBe(true);
    expect(collectNativeViolations(rBoth.root)).toEqual([]);
    await act(async () => rBoth.unmount());
  });
});
