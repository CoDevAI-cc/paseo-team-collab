import React, { act } from "react";
import TestRenderer from "react-test-renderer";
import { StyleSheet } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import { EMPTY_SIDEBAR_FACET_FILTERS } from "../shared/faceted-filters.js";
import type { SavedSidebarView } from "../shared/contracts.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function lookupLocaleMessage(key: string): string {
  const parts = key.split(".");
  let cursor: unknown = enMessages;
  for (const part of parts) {
    if (cursor && typeof cursor === "object" && part in (cursor as Record<string, unknown>)) {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  return typeof cursor === "string" ? cursor : key;
}

const stableT = (key: string) => lookupLocaleMessage(key);
const stableToast = { show: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() };

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (config: unknown) => config,
  getPaseoClient: () => null,
  openExternalUrl: vi.fn(async () => {}),
  useTranslation: () => ({ t: stableT, locale: "en" }),
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  return {
    Icon: ({ name }: { name: string }) =>
      ReactMod.createElement(RnMod.View, { accessibilityLabel: `icon:${name}` }),
    ScrollView: ({ children, ...rest }: { children?: React.ReactNode }) =>
      ReactMod.createElement("MockScrollView", rest, children),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    useToast: () => stableToast,
  };
});

import { SavedViewsQuickBar, SidebarFilterSheet } from "../client/sidebar-filter-sheet.js";

const TEST_THEME = {
  colors: {
    surface0: "#0f1115",
    surface1: "#161922",
    surface2: "#1f2430",
    surface3: "#2a3140",
    foreground: "#f2f4f8",
    foregroundMuted: "#9aa4b2",
    border: "#2e3545",
    accent: "#22c55e",
    accentForeground: "#0f1115",
    primary: "#3b82f6",
    primaryForeground: "#0f1115",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
    statusInfo: "#38bdf8",
  },
} as unknown as PluginTheme;

const SAMPLE_SAVED_VIEWS: SavedSidebarView[] = [
  {
    id: "sv_1",
    name: "My Active PRs",
    query: "",
    quickFilter: "all",
    facets: EMPTY_SIDEBAR_FACET_FILTERS,
    groupBy: "none",
    updatedAt: "2026-12-20T00:00:00.000Z",
    deletedAt: null,
  },
  {
    id: "sv_2",
    name: "Needs Review",
    query: "",
    quickFilter: "all",
    facets: EMPTY_SIDEBAR_FACET_FILTERS,
    groupBy: "none",
    updatedAt: "2026-12-20T00:00:00.000Z",
    deletedAt: null,
  },
];

describe("SidebarFilterSheet and SavedViewsQuickBar (Area 5a)", () => {
  it("renders SavedViewsQuickBar as a single-row horizontal ScrollView without scrollbar indicator", () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        React.createElement(SavedViewsQuickBar, {
          savedViews: SAMPLE_SAVED_VIEWS,
          activeSavedViewId: null,
          facetFilters: EMPTY_SIDEBAR_FACET_FILTERS,
          isCompactOrTouch: true,
          mono: "monospace",
          theme: TEST_THEME,
          onSelectSavedView: () => {},
          onClearSavedView: () => {},
          onRemoveFacetChip: () => {},
        }),
      );
    });
    const scrollNode = renderer.root.findAll(
      (n) =>
        n.props?.testID === "sidebar-saved-views-quick-bar" &&
        n.parent?.props?.testID !== "sidebar-saved-views-quick-bar",
    );
    expect(scrollNode).toHaveLength(1);
    expect(scrollNode[0]!.props.horizontal).toBe(true);
    expect(scrollNode[0]!.props.showsHorizontalScrollIndicator).toBe(false);
    expect(StyleSheet.flatten(scrollNode[0]!.props.contentContainerStyle)?.flexWrap).toBe("nowrap");
    act(() => renderer.unmount());
  });

  it("sets desktop width 480 and showsVerticalScrollIndicator=true on SidebarFilterSheet", () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        React.createElement(SidebarFilterSheet, {
          items: [],
          searchQuery: "",
          actingMemberId: "alice",
          quickFilter: "all",
          quickFilterCounts: {
            all: 0,
            mine: 0,
            unclaimed: 0,
            attention: 0,
            bot: 0,
          },
          facetFilters: EMPTY_SIDEBAR_FACET_FILTERS,
          groupBy: "none",
          savedViews: SAMPLE_SAVED_VIEWS,
          activeSavedViewId: null,
          labelColorsByHost: new Map(),
          compactLayout: false,
          isCompactOrTouch: false,
          mono: "monospace",
          theme: TEST_THEME,
          onSelectQuickFilter: () => {},
          onChangeFacetFilters: () => {},
          onApplySavedView: () => {},
          onSelectSavedViewId: () => {},
          onClearAll: () => {},
          onClose: () => {},
        }),
      );
    });
    const sheet = renderer.root.findAll(
      (n) =>
        n.props?.testID === "sidebar-filter-sheet" &&
        n.parent?.props?.testID !== "sidebar-filter-sheet",
    );
    expect(sheet).toHaveLength(1);
    expect(StyleSheet.flatten(sheet[0]!.props.style)?.width).toBe(480);

    const scroll = renderer.root.findAll(
      (n) =>
        n.props?.testID === "sidebar-filter-sheet-scroll" &&
        n.parent?.props?.testID !== "sidebar-filter-sheet-scroll",
    );
    expect(scroll).toHaveLength(1);
    expect(scroll[0]!.props.showsVerticalScrollIndicator).toBe(true);
    act(() => renderer.unmount());
  });
});
