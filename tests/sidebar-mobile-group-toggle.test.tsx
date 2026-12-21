import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { AccessibilityInfo, Platform, Pressable, Switch } from "react-native";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer from "react-test-renderer";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import * as previewHost from "../preview/host.js";

function lookupLocaleMessage(key: string, params?: Record<string, string | number>): string {
  const parts = key.split(".");
  let cursor: unknown = enMessages;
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

const toastMocks = {
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
};

type PreviewHostModule = typeof import("../preview/host.js");
const hostModuleBox = vi.hoisted(() => ({ current: null as PreviewHostModule | null }));
hostModuleBox.current = previewHost;

const stableT = (key: string, params?: Record<string, string | number>) =>
  lookupLocaleMessage(key, params);
const stableTranslation = {
  t: stableT,
  locale: "en",
};

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: <T,>(config: T) => config,
  getPaseoClient: (hostId?: string) => hostModuleBox.current?.getPaseoClient(hostId) ?? null,
  openExternalUrl: async () => {},
  useAgents: (query?: unknown) =>
    hostModuleBox.current?.useAgents(query as Parameters<PreviewHostModule["useAgents"]>[0]) ?? [],
  useHosts: () => hostModuleBox.current?.useHosts() ?? [],
  useNewWorkspace: () => hostModuleBox.current!.useNewWorkspace(),
  useProject: (ref: unknown, selector: (proj: never) => unknown) =>
    hostModuleBox.current?.useProject(ref as never, selector as never) ?? null,
  useProjects: (query?: unknown) =>
    hostModuleBox.current?.useProjects(query as Parameters<PreviewHostModule["useProjects"]>[0]) ??
    [],
  useRpc: (contract: { name: string }) =>
    hostModuleBox.current?.useRpc(contract) ?? (async () => ({})),
  useSettings: (definition: Parameters<PreviewHostModule["useSettings"]>[0]) =>
    hostModuleBox.current!.useSettings(definition),
  useTranslation: () => stableTranslation,
  useWorkspace: (id: string, selector: (ws: never) => unknown) =>
    hostModuleBox.current!.useWorkspace(id, selector as never),
  useWorkspaces: (query?: unknown) =>
    hostModuleBox.current?.useWorkspaces(
      query as Parameters<PreviewHostModule["useWorkspaces"]>[0],
    ) ?? [],
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  return {
    Icon: ({ name, icon }: { name?: string; icon?: string | { svg?: string } }) =>
      ReactMod.createElement(RnMod.View, {
        accessibilityLabel: `icon:${typeof icon === "string" ? icon : (name ?? "svg")}`,
      }),
    Loading: () => ReactMod.createElement(RnMod.View, { testID: "loading" }),
    Modal: Object.assign(
      ({
        open,
        visible,
        icon,
        children,
      }: {
        open?: boolean;
        visible?: boolean;
        icon?: React.ReactNode;
        children?: React.ReactNode;
      }) =>
        (open ?? visible)
          ? ReactMod.createElement(RnMod.View, { testID: "mock-modal" }, icon ?? null, children)
          : null,
      {
        Content: ({
          children,
          style,
          contentContainerStyle,
        }: {
          children?: React.ReactNode;
          style?: unknown;
          contentContainerStyle?: unknown;
        }) =>
          ReactMod.createElement(
            RnMod.View,
            { style: [style as never, contentContainerStyle as never] },
            children,
          ),
      },
    ),
    ScrollView: ({ children, ...rest }: { children?: React.ReactNode }) =>
      ReactMod.createElement(RnMod.View, rest, children),
    SidebarRow: ({
      id,
      label,
      onPress,
      trailing,
    }: {
      id?: string;
      label?: string;
      onPress(): void;
      trailing?: React.ReactNode;
    }) =>
      ReactMod.createElement(
        RnMod.View,
        { testID: id, style: { flexDirection: "row", alignItems: "center" } },
        ReactMod.createElement(
          RnMod.Pressable,
          { onPress },
          label ? ReactMod.createElement(RnMod.Text, null, label) : null,
        ),
        trailing ?? null,
      ),
    Select: ({
      value,
      options,
      onValueChange,
    }: {
      value: string;
      options: Array<{ value: string; label: string }>;
      onValueChange: (val: string) => void;
    }) =>
      ReactMod.createElement(
        RnMod.Pressable,
        { onPress: () => onValueChange(options[0]?.value ?? value) },
        ReactMod.createElement(RnMod.Text, null, value),
      ),
    SettingsAction: ({
      label,
      actionLabel,
      onPress,
    }: {
      label: string;
      actionLabel?: string;
      onPress: () => void;
    }) =>
      ReactMod.createElement(
        RnMod.Pressable,
        { onPress },
        ReactMod.createElement(RnMod.Text, null, actionLabel ?? label),
      ),
    SettingsCard: ({ children }: { children?: React.ReactNode }) =>
      ReactMod.createElement(RnMod.View, null, children),
    SettingsRow: ({
      label,
      hint,
      children,
    }: {
      label: string;
      hint?: string;
      children?: React.ReactNode;
    }) =>
      ReactMod.createElement(
        RnMod.View,
        null,
        ReactMod.createElement(RnMod.Text, null, label),
        hint ? ReactMod.createElement(RnMod.Text, null, hint) : null,
        children ?? null,
      ),
    SettingsSection: ({ title, children }: { title: string; children?: React.ReactNode }) =>
      ReactMod.createElement(
        RnMod.View,
        null,
        ReactMod.createElement(RnMod.Text, null, title),
        children,
      ),
    SettingsSelect: ({
      label,
      value,
      onValueChange,
    }: {
      label: string;
      value: string;
      onValueChange: (val: string) => void;
    }) =>
      ReactMod.createElement(
        RnMod.Pressable,
        { onPress: () => onValueChange(value) },
        ReactMod.createElement(RnMod.Text, null, `${label}:${value}`),
      ),
    SettingsSwitch: ({
      label,
      value,
      onValueChange,
    }: {
      label: string;
      value: boolean;
      onValueChange: (val: boolean) => void;
    }) =>
      ReactMod.createElement(
        RnMod.View,
        { style: { flexDirection: "row", alignItems: "center" } },
        ReactMod.createElement(RnMod.Text, null, label),
        ReactMod.createElement(Switch, { value, onValueChange }),
      ),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    WorkspaceRowBadge: ({ label }: { label: string }) =>
      ReactMod.createElement(
        RnMod.View,
        { style: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 999 } },
        ReactMod.createElement(RnMod.Text, null, label),
      ),
    copyText: vi.fn(async () => {}),
    useToast: () => toastMocks,
  };
});

import { resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { TeamCollabSidebar } from "../client/sidebar-view.js";
import {
  getSidebarPreferences,
  resetSidebarPreferencesForTests,
  setDefaultMemberId,
  updateSidebarPreferences,
} from "../client/web.js";
import { SIDEBAR_BOT_MANUAL_KEY } from "../shared/sidebar-model.js";

const ORIGINAL_PLATFORM_OS = Platform.OS;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function setPlatformOs(os: typeof Platform.OS): void {
  Object.defineProperty(Platform, "OS", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: os,
  });
}

describe("iOS sidebar group toggle regression", () => {
  const roots: TestRenderer.ReactTestRenderer[] = [];

  afterEach(() => {
    while (roots.length > 0) {
      const r = roots.pop()!;
      act(() => {
        r.unmount();
      });
    }
    resetTeamCollabHostRegistry();
    previewHost.resetPreviewHostState();
    resetSidebarPreferencesForTests();
    setPlatformOs(ORIGINAL_PLATFORM_OS);
    vi.restoreAllMocks();
  });

  async function mountIosBotSidebar(): Promise<{
    renderer: TestRenderer.ReactTestRenderer;
    findGroupToggleButtons: () => Array<{
      label: string;
      expanded: boolean;
      onPress: () => void;
    }>;
  }> {
    setPlatformOs("ios");
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(false);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({
      remove: vi.fn(),
    } as unknown as ReturnType<typeof AccessibilityInfo.addEventListener>);

    resetTeamCollabHostRegistry();
    previewHost.initShowcaseHostRegistry();
    resetSidebarPreferencesForTests();
    setDefaultMemberId("alice");
    updateSidebarPreferences({
      groupBy: "bot",
      collapsedByDefault: false,
      collapsedGroups: [],
    });

    const layout = {
      compact: true,
      platform: "ios",
      width: 390,
      height: 844,
    } as unknown as PluginHostProps["layout"];

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <TeamCollabSidebar
          theme={previewHost.theme}
          layout={layout}
          active={{ workspace: null, agent: null }}
          navigation={{
            openWorkspace: () => {},
            openAgent: () => {},
            openTerminal: () => {},
            openProject: () => {},
          }}
          dismiss={() => {}}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    roots.push(renderer);

    const findGroupToggleButtons = () =>
      renderer.root
        .findAll(
          (n) =>
            n.type === Pressable &&
            typeof (n.props as { accessibilityState?: { expanded?: boolean } }).accessibilityState
              ?.expanded === "boolean" &&
            typeof (n.props as { accessibilityLabel?: string }).accessibilityLabel === "string",
        )
        .filter((n) => {
          const label = (n.props as { accessibilityLabel: string }).accessibilityLabel;
          return label === "Release Conductor" || label === enMessages.sidebarView.groupBotManual;
        })
        .map((n) => ({
          label: (n.props as { accessibilityLabel: string }).accessibilityLabel,
          expanded: Boolean(
            (n.props as { accessibilityState: { expanded: boolean } }).accessibilityState.expanded,
          ),
          onPress: (n.props as { onPress: () => void }).onPress,
        }));

    return { renderer, findGroupToggleButtons };
  }

  it("toggles only the first bot group when pressed on iOS", async () => {
    const { findGroupToggleButtons } = await mountIosBotSidebar();
    const initial = findGroupToggleButtons();
    expect(initial.map((b) => b.label)).toEqual([
      "Release Conductor",
      enMessages.sidebarView.groupBotManual,
    ]);
    expect(initial.map((b) => b.expanded)).toEqual([true, true]);

    await act(async () => {
      initial[0]!.onPress();
    });
    expect(getSidebarPreferences().collapsedGroups).toEqual(["bot:release-conductor"]);
    expect(getSidebarPreferences().collapsedGroups).not.toContain(`bot:${SIDEBAR_BOT_MANUAL_KEY}`);

    const afterCollapse = findGroupToggleButtons();
    expect(afterCollapse.map((b) => b.expanded)).toEqual([false, true]);

    await act(async () => {
      afterCollapse[0]!.onPress();
    });
    expect(getSidebarPreferences().collapsedGroups).toEqual([]);
    expect(findGroupToggleButtons().map((b) => b.expanded)).toEqual([true, true]);
  });

  it("toggles only the second bot group when pressed on iOS", async () => {
    const { findGroupToggleButtons } = await mountIosBotSidebar();
    const initial = findGroupToggleButtons();
    expect(initial.map((b) => b.label)).toEqual([
      "Release Conductor",
      enMessages.sidebarView.groupBotManual,
    ]);
    expect(initial.map((b) => b.expanded)).toEqual([true, true]);

    await act(async () => {
      initial[1]!.onPress();
    });
    expect(getSidebarPreferences().collapsedGroups).toEqual([`bot:${SIDEBAR_BOT_MANUAL_KEY}`]);
    expect(getSidebarPreferences().collapsedGroups).not.toContain("bot:release-conductor");

    const afterCollapse = findGroupToggleButtons();
    expect(afterCollapse.map((b) => b.expanded)).toEqual([true, false]);

    await act(async () => {
      afterCollapse[1]!.onPress();
    });
    expect(getSidebarPreferences().collapsedGroups).toEqual([]);
    expect(findGroupToggleButtons().map((b) => b.expanded)).toEqual([true, true]);
  });

  function expectNoForLoopOver(block: string, collectionExpr: string): void {
    const escaped = collectionExpr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect(block).not.toMatch(
      new RegExp(`for\\s*\\(\\s*(?:const|let|var)\\s+[^;)]+?\\s+of\\s+${escaped}\\b`),
    );
    expect(block).not.toMatch(
      new RegExp(
        `for\\s*\\(\\s*(?:let|var)\\s+[A-Za-z_$][\\w$]*\\s*=\\s*[^;]+;[^;]*${escaped}\\.(?:length|size)\\b`,
      ),
    );
  }

  it("uses per-iteration function scopes (forEach) for scrollEntries group loops so Hermes closures stay isolated", () => {
    const sourceText = readFileSync(path.join(repoRoot, "client/sidebar-view.tsx"), "utf8");
    const start = sourceText.indexOf("const scrollEntries = useMemo(");
    expect(start).toBeGreaterThan(-1);
    const nextMemo = sourceText.indexOf("const scrollHeaderIndices = useMemo(", start);
    expect(nextMemo).toBeGreaterThan(start);
    const lastEnd = sourceText.lastIndexOf(
      "rowPositionMapRef.current = nextRowPositions;",
      nextMemo,
    );
    expect(lastEnd).toBeGreaterThan(start);
    const block = sourceText.slice(start, lastEnd);

    expect(block).toContain("topGroups.forEach(");
    expect(block).toContain("ungroupedProjects.forEach(");
    expect(block).toContain("sections.forEach(");
    expectNoForLoopOver(block, "topGroups");
    expectNoForLoopOver(block, "ungroupedProjects");
    expectNoForLoopOver(block, "sections");
  });

  it("uses per-iteration function scopes (forEach) for linkedIssues and ports chips in sidebar-row.tsx", () => {
    const sourceText = readFileSync(path.join(repoRoot, "client/sidebar-row.tsx"), "utf8");
    const linkNodesAnchor = sourceText.indexOf("const linkNodes: React.ReactNode[] = [];");
    expect(linkNodesAnchor).toBeGreaterThan(-1);
    const start = sourceText.indexOf(
      "if (placements.linkedIssues === targetLine && visibleIssues.length > 0)",
      linkNodesAnchor,
    );
    expect(start).toBeGreaterThan(linkNodesAnchor);
    const end = sourceText.indexOf(
      "// Auto-collapse when no fields on this line produce content",
      start,
    );
    expect(end).toBeGreaterThan(start);
    const block = sourceText.slice(start, end);

    expect(block).toContain("visibleIssues.forEach(");
    expectNoForLoopOver(block, "visibleIssues");
    expect(block).toContain("visiblePorts.forEach(");
    expectNoForLoopOver(block, "visiblePorts");
  });

  it("uses per-iteration function scope (forEach) for member roster rows in settings-screen.tsx", () => {
    const sourceText = readFileSync(path.join(repoRoot, "client/settings-screen.tsx"), "utf8");
    const start = sourceText.indexOf('rosterRows.push(<SettingsRow key="empty-roster"');
    expect(start).toBeGreaterThan(-1);
    const end = sourceText.indexOf("return rosterRows;", start);
    expect(end).toBeGreaterThan(start);
    const block = sourceText.slice(start, end);

    expect(block).toContain("members.forEach(");
    expectNoForLoopOver(block, "members");
  });

  it("uses per-iteration function scope (forEach) for async notification filter probe in remote-workspaces.ts", () => {
    const sourceText = readFileSync(path.join(repoRoot, "client/remote-workspaces.ts"), "utf8");
    const start = sourceText.indexOf("const candidateHostIds = new Set<string>();");
    expect(start).toBeGreaterThan(-1);
    const end = sourceText.indexOf("return () => {", start);
    expect(end).toBeGreaterThan(start);
    const block = sourceText.slice(start, end);

    expect(block).toContain("candidateHostIds.forEach(");
    expectNoForLoopOver(block, "candidateHostIds");
  });

  it("uses per-iteration function scopes (forEach) for detail issue and port onPress callbacks in workspace-detail-model.ts", () => {
    const sourceText = readFileSync(
      path.join(repoRoot, "shared/workspace-detail-model.ts"),
      "utf8",
    );
    const start = sourceText.indexOf("// 3e. Links (PR delta + hidden/overflow issues)");
    expect(start).toBeGreaterThan(-1);
    const end = sourceText.indexOf("// 3g. Workspace note (full text when present)", start);
    expect(end).toBeGreaterThan(start);
    const block = sourceText.slice(start, end);

    expect(block).toContain("detailIssues.forEach(");
    expectNoForLoopOver(block, "detailIssues");
    expect(block).toContain("item.servicePorts.forEach(");
    expectNoForLoopOver(block, "item.servicePorts");
  });
});
