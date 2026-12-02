import React, { act, useEffect, useRef } from "react";
import { Text, View } from "react-native";
import TestRenderer from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  return {
    Icon: ({ name }: { name: string }) =>
      ReactMod.createElement(RnMod.View, { accessibilityLabel: `icon:${name}` }),
  };
});

import { useJumpToRow, type ScrollableNode } from "../client/sidebar-jump.js";
import {
  computeVirtualWindow,
  SidebarViewportStore,
  VirtualizedSectionRows,
} from "../client/sidebar-virtual.js";

describe("sidebar-virtual", () => {
  it("computes bounded virtual windows against viewport + overscan", () => {
    expect(
      computeVirtualWindow({
        itemCount: 0,
        sectionTopY: 0,
        scrollY: 0,
        viewportHeight: 600,
        rowHeight: 50,
      }),
    ).toEqual({ startIndex: 0, endIndex: 0 });

    // Window [0..1200] covers rows 0..24
    expect(
      computeVirtualWindow({
        itemCount: 100,
        sectionTopY: 0,
        scrollY: 0,
        viewportHeight: 600,
        rowHeight: 50,
        overscanPx: 600,
      }),
    ).toEqual({ startIndex: 0, endIndex: 24 });

    // Scroll to 3000 -> visible window [2400..4200] covers rows 48..84
    expect(
      computeVirtualWindow({
        itemCount: 100,
        sectionTopY: 0,
        scrollY: 3000,
        viewportHeight: 600,
        rowHeight: 50,
        overscanPx: 600,
      }),
    ).toEqual({ startIndex: 48, endIndex: 84 });

    // Completely above viewport
    expect(
      computeVirtualWindow({
        itemCount: 10,
        sectionTopY: 0,
        scrollY: 2000,
        viewportHeight: 600,
        rowHeight: 50,
        overscanPx: 300,
      }),
    ).toEqual({ startIndex: 0, endIndex: 0 });
  });

  it("quantizes scroll updates and sums parent layout offsets in SidebarViewportStore", () => {
    const store = new SidebarViewportStore();
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    store.setScrollY(20);
    expect(notifications).toBe(0);

    store.setScrollY(70);
    expect(notifications).toBe(1);

    store.setEstimatedSection("rows:sec-1", 120, 30, 50);
    expect(store.getEffectiveSectionTop("rows:sec-1")).toBe(120);
    expect(store.getRowEstimatedContentY("rows:sec-1", "sec-1", 3, 50)).toBe(270);

    store.setLayoutNode("body:g1", null, 200, 1000);
    store.setLayoutNode("projwrap:p1", "body:g1", 80, 400);
    store.setLayoutNode("rows:p1", "projwrap:p1", 34, 360);
    expect(store.getEffectiveSectionTop("rows:p1")).toBe(314);
    expect(store.getRowEstimatedContentY("rows:p1", "p1", 2, 50)).toBe(414);

    store.setMeasuredRowHeight("p1", 60);
    expect(store.getRowEstimatedContentY("rows:p1", "p1", 2, 50)).toBe(434);

    // Changing row style invalidates measured row heights; changing groupBy prunes layout nodes
    store.syncDisplayConfig("compact", "owner");
    store.syncDisplayConfig("standard", "owner");
    expect(store.hasMeasuredRowHeight("p1")).toBe(false);
    expect(store.getRowEstimatedContentY("rows:p1", "p1", 2, 50)).toBe(414);

    store.syncDisplayConfig("standard", "project");
    expect(store.getEffectiveSectionTop("rows:p1")).toBeNull();

    // Clamping scrollY shrinks offset when content height collapses
    store.setViewportHeight(400);
    store.setScrollY(2000);
    expect(store.getScrollY()).toBe(2000);
    store.clampScrollY(500);
    expect(store.getScrollY()).toBe(100);

    unsubscribe();
  });

  it("virtualizes large row lists while keeping pinned keys mounted and updating on scroll", async () => {
    const store = new SidebarViewportStore();
    store.setViewportHeight(400);
    const items = Array.from({ length: 120 }, (_, i) => ({ id: `row-${i}` }));
    let row5MountCount = 0;

    function TrackedRow({ id }: { id: string }) {
      useEffect(() => {
        if (id === "row-5") {
          row5MountCount += 1;
        }
      }, [id]);
      return React.createElement(Text, { testID: id }, id);
    }

    function Harness({
      enabled = true,
      pinnedKey,
    }: {
      enabled?: boolean;
      pinnedKey: string | null;
    }) {
      return React.createElement(VirtualizedSectionRows<{ id: string }>, {
        enabled,
        viewportStore: store,
        sectionId: "sec-main",
        layoutNodeId: "rows:sec-main",
        estimatedTopY: 0,
        estimatedRowHeight: 50,
        items,
        getKey: (it) => it.id,
        pinnedKey,
        renderRow: (it) => React.createElement(TrackedRow, { key: it.id, id: it.id }),
      });
    }

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(Harness, { pinnedKey: null }));
      });
      const mountedAtTop = renderer!.root.findAllByType(Text).map((n) => n.props.testID);
      expect(mountedAtTop.length).toBeLessThan(35);
      expect(mountedAtTop[0]).toBe("row-0");
      expect(mountedAtTop).not.toContain("row-90");
      expect(row5MountCount).toBe(1);

      // Pin row-5 BEFORE scrolling past it and ensure scrolling past row-5 keeps the fiber mounted (no remount)
      await act(async () => {
        renderer!.update(React.createElement(Harness, { pinnedKey: "row-5" }));
      });
      await act(async () => {
        store.setScrollY(3000);
      });
      const mountedMid = renderer!.root.findAllByType(Text).map((n) => n.props.testID);
      expect(mountedMid).not.toContain("row-0");
      expect(mountedMid).toContain("row-5");
      expect(mountedMid).toContain("row-60");
      expect(mountedMid).not.toContain("row-115");
      expect(row5MountCount).toBe(1);

      // Toggling enabled true -> false -> true preserves hooks and keeps row-5 mounted
      await act(async () => {
        renderer!.update(React.createElement(Harness, { enabled: false, pinnedKey: "row-5" }));
      });
      expect(renderer!.root.findAllByType(Text)).toHaveLength(120);
      expect(row5MountCount).toBe(1);

      await act(async () => {
        renderer!.update(React.createElement(Harness, { enabled: true, pinnedKey: "row-5" }));
      });
      const reenabledMid = renderer!.root.findAllByType(Text).map((n) => n.props.testID);
      expect(reenabledMid).toContain("row-5");
      expect(reenabledMid).toContain("row-60");
      expect(row5MountCount).toBe(1);
    } finally {
      await act(async () => {
        renderer?.unmount();
      });
    }
  });

  it("useJumpToRow falls back to estimated offset when virtualized target row ref is null", async () => {
    vi.useFakeTimers();
    const scrollTo = vi.fn();
    let tracker!: ReturnType<typeof useJumpToRow>;

    function JumpHarness() {
      const scrollRef = useRef<ScrollableNode | null>({
        scrollTo,
        measureInWindow: (cb) => cb(0, 0, 320, 400),
      });
      tracker = useJumpToRow(scrollRef, true, "ws_far", {
        getEstimatedOffsetY: () => 2500,
        getViewportHeight: () => 400,
        rowHeight: 50,
      });
      return React.createElement(View);
    }

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(JumpHarness));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(tracker.offscreen).toBe("below");

      await act(async () => {
        tracker.jump();
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(scrollTo).toHaveBeenCalledWith({
        y: 2325,
        animated: true,
      });
    } finally {
      await act(async () => {
        renderer?.unmount();
      });
      vi.useRealTimers();
    }
  });
});
