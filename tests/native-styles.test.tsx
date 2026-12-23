import React, { act } from "react";
import {
  AccessibilityInfo,
  Dimensions,
  Platform,
  Pressable,
  ScrollView as RNScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from "react-native";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginHostNavigationActions, PluginHostProps } from "@getpaseo/plugin/client";
import { ScrollView as UiScrollView } from "@getpaseo/plugin/client/ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import * as previewHost from "../preview/host.js";
import {
  buildShowcaseBotTaskFlow,
  buildShowcaseBotTopology,
  buildShowcaseCrossHostProbe,
  buildShowcaseTriageSnapshot,
  SHOWCASE_BOTS,
  SHOWCASE_BOT_TASKS,
  SHOWCASE_HANDOFF_DETAIL,
  SHOWCASE_HOST_MODEL_ROUTING_SETTINGS,
  SHOWCASE_HOSTS,
  SHOWCASE_MEMBERS,
  SHOWCASE_PROGRESS_REPORT_CARD_DATA,
  SHOWCASE_ROSTER_MEMBERS,
} from "../preview/showcase.js";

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
    AgentChat: undefined,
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

import {
  getDefaultMemberId,
  getSidebarPreferences,
  resetSidebarPreferencesForTests,
  setDefaultMemberId,
  updateSidebarPreferences,
} from "../client/web.js";
import { AgentCarryoverCard } from "../client/agent-carryover-card.js";
import { AuditView } from "../client/audit-view.js";
import { BotEditorModal } from "../client/bot-editor-modal.js";
import { BotGeneralSettingsPanel } from "../client/bot-general-settings-panel.js";
import { BotGraphDetailDrawer } from "../client/bot-graph-detail-drawer.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { BotTaskEditorModal } from "../client/bot-task-editor-modal.js";
import { BotTaskFlowView } from "../client/bot-task-flow-view.js";
import { BotTaskTimelineCard } from "../client/bot-task-timeline-card.js";
import { BotTasksPanel } from "../client/bot-tasks-panel.js";
import { BotTasksScreen } from "../client/bot-tasks-screen.js";
import { BotTopologyView } from "../client/bot-topology-view.js";
import { BotWorkbenchScreen } from "../client/bot-workbench-screen.js";
import { FlowBoardView } from "../client/flow-board-view.js";
import { HandoffPanel } from "../client/handoff-panel.js";
import { ModelRoutingSettingsSection } from "../client/model-routing-settings-section.js";
import { NamingSettingsSection } from "../client/naming-settings-section.js";
import {
  getTeamCollabHostEntry,
  getTeamCollabHosts,
  resetTeamCollabHostRegistry,
} from "../client/host-registry.js";
import {
  cloneDefaultHostNamingSettings,
  TEAM_COLLAB_BOT_TASK_TIMELINE_KIND,
  TEAM_COLLAB_BOT_TASK_TIMELINE_VERSION,
  TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND,
  TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION,
} from "../shared/contracts.js";
import { TurningChevron } from "../client/motion.js";
import { PrLinksScreen } from "../client/pr-links-screen.js";
import { ProgressReportCard } from "../client/progress-report-card.js";
import { ProgressReportModal } from "../client/progress-report-modal.js";
import { AppearanceEditorModal, GroupEditorModal } from "../client/group-editor.js";
import { GroupMenuModal } from "../client/group-menu.js";
import { useGroups } from "../client/groups.js";
import { MoveGroupModal, MoveProjectModal } from "../client/move-project.js";
import { ProjectMenuModal } from "../client/project-menu.js";
import { TeamCollabSettingsScreen } from "../client/settings-screen.js";
import {
  computeSidebarOverlayBounds,
  computeToolbarDropdownTop,
  TeamCollabSidebar,
} from "../client/sidebar-view.js";
import { TasksHeaderBadgeIconView, TasksHeaderPopover } from "../client/tasks-header-popover.js";
import { TriageView } from "../client/triage-view.js";
import { StatusSpinner } from "../client/ui-primitives.js";
import { TeamUsageScreen } from "../client/usage-screen.js";
import { WorkspaceOwnerBadge } from "../client/workspace-indicators.js";
import { setLiveWorkspaceOwner } from "../client/workspace-store.js";
import { EMPTY_GROUPS, groupsSettings } from "../shared/groups.js";

const ORIGINAL_PLATFORM_OS = Platform.OS;

const WEB_ONLY_STYLE_KEYS = [
  "cursor",
  "outline",
  "outlineStyle",
  "outlineWidth",
  "outlineColor",
  "userSelect",
  "boxShadow",
  "whiteSpace",
  "wordBreak",
  "overflowX",
  "overflowY",
  "transition",
] as const;

const DIMENSION_STYLE_KEYS = [
  "width",
  "minWidth",
  "maxWidth",
  "height",
  "minHeight",
  "maxHeight",
] as const;

const UNSAFE_CSS_VALUE_RE = /max-content|min-content|fit-content|calc\(|\bvh\b|\bvw\b/i;

function setPlatformOs(os: typeof Platform.OS): void {
  Object.defineProperty(Platform, "OS", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: os,
  });
}

function collectStyleViolations(
  flat: Record<string, unknown>,
  context: string,
  ignoredWebKeys: ReadonlySet<string> = new Set(),
): string[] {
  const issues: string[] = [];

  if ("zIndex" in flat && flat.zIndex !== undefined) {
    if (typeof flat.zIndex !== "number" || !Number.isFinite(flat.zIndex)) {
      issues.push(`${context}: non-numeric zIndex=${String(flat.zIndex)}`);
    }
  }

  if (flat.position === "sticky" || flat.position === "fixed") {
    issues.push(`${context}: unsupported position=${String(flat.position)}`);
  }

  for (const dimKey of DIMENSION_STYLE_KEYS) {
    const val = flat[dimKey];
    if (typeof val === "string" && UNSAFE_CSS_VALUE_RE.test(val)) {
      issues.push(`${context}: CSS-only ${dimKey}=${val}`);
    }
  }

  for (const webKey of WEB_ONLY_STYLE_KEYS) {
    if (ignoredWebKeys.has(webKey)) {
      continue;
    }
    if (webKey in flat && flat[webKey] !== undefined) {
      issues.push(`${context}: web-only style key "${webKey}"=${String(flat[webKey])}`);
    }
  }

  return issues;
}

function parentHasStyleKey(parent: ReactTestInstance | null, key: string): boolean {
  if (!parent) return false;
  const raw = (parent.props as { style?: unknown } | undefined)?.style;
  if (!raw || typeof raw === "function") return false;
  const flat = StyleSheet.flatten(raw as never) as Record<string, unknown> | undefined;
  return Boolean(flat && key in flat && flat[key] !== undefined);
}

function getIgnoredRnwInternalKeys(node: ReactTestInstance): ReadonlySet<string> {
  // React Native Web's Pressable, Switch, and ScrollView inject CSS keys onto their own
  // internal wrapper layers even when Platform.OS is mocked to ios/android. Ignore keys
  // synthesized by those RNW wrappers unless the outer plugin-authored component declared them.
  const ignored = new Set<string>();
  const p1 = node.parent;
  const p2 = p1?.parent ?? null;
  const p3 = p2?.parent ?? null;
  if (
    (p1?.type === Pressable && !parentHasStyleKey(p1, "cursor")) ||
    (p2?.type === Pressable && !parentHasStyleKey(p2, "cursor"))
  ) {
    ignored.add("cursor");
  }
  const findAncestorByType = (targetType: unknown): ReactTestInstance | null => {
    if (p1?.type === targetType) return p1;
    if (p2?.type === targetType) return p2;
    if (p3?.type === targetType) return p3;
    return null;
  };
  const switchAncestor = findAncestorByType(Switch);
  if (switchAncestor) {
    if (!parentHasStyleKey(switchAncestor, "cursor")) ignored.add("cursor");
    if (!parentHasStyleKey(switchAncestor, "userSelect")) ignored.add("userSelect");
    if (!parentHasStyleKey(switchAncestor, "boxShadow")) ignored.add("boxShadow");
  }
  const scrollAncestor = findAncestorByType(RNScrollView);
  if (scrollAncestor) {
    if (!parentHasStyleKey(scrollAncestor, "overflowX")) ignored.add("overflowX");
    if (!parentHasStyleKey(scrollAncestor, "overflowY")) ignored.add("overflowY");
  }
  return ignored;
}

function assertNativeSafeTree(root: ReactTestInstance, componentName: string): void {
  const nodes = root.findAll(() => true);
  expect(nodes.length, `${componentName} rendered zero elements`).toBeGreaterThan(0);

  const violations: string[] = [];

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    const props = node.props as { style?: unknown; contentContainerStyle?: unknown } | undefined;
    const ignoredWebKeys = getIgnoredRnwInternalKeys(node);
    const typeName =
      typeof node.type === "string"
        ? node.type
        : ((node.type as { displayName?: string; name?: string } | undefined)?.displayName ??
          (node.type as { name?: string } | undefined)?.name ??
          "Component");
    const ctx = `${componentName}#${i}(${typeName})`;

    for (const [stylePropName, rawStyle] of [
      ["style", props?.style],
      ["contentContainerStyle", props?.contentContainerStyle],
    ] as const) {
      if (rawStyle === undefined || rawStyle === null || rawStyle === false) {
        continue;
      }
      const propCtx = stylePropName === "style" ? ctx : `${ctx}.${stylePropName}`;

      if (typeof rawStyle === "function") {
        for (const pressed of [false, true]) {
          try {
            const evaluated = (rawStyle as (s: { pressed: boolean; hovered: boolean }) => unknown)({
              pressed,
              hovered: pressed,
            });
            const flat = StyleSheet.flatten(evaluated as never) as
              | Record<string, unknown>
              | undefined;
            if (flat && typeof flat === "object") {
              violations.push(
                ...collectStyleViolations(flat, `${propCtx}[pressed=${pressed}]`, ignoredWebKeys),
              );
            }
          } catch {
            // Ignore callbacks that require host-specific event state
          }
        }
        continue;
      }

      const flat = StyleSheet.flatten(rawStyle as never) as Record<string, unknown> | undefined;
      if (flat && typeof flat === "object") {
        violations.push(...collectStyleViolations(flat, propCtx, ignoredWebKeys));
      }
    }
  }

  expect(violations, `${componentName} native style violations`).toEqual([]);
}

function makeLayout(
  platform: "ios" | "android" | "web",
  compact = false,
): PluginHostProps["layout"] {
  return {
    compact,
    platform,
    width: compact ? 390 : 1024,
    height: 844,
  } as unknown as PluginHostProps["layout"];
}

const HOST_NAV: PluginHostNavigationActions = {
  openWorkspace: () => {},
  openAgent: () => {},
};

describe("native-safe styles across all client UI surfaces", () => {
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

  async function renderAndFlush(
    element: React.ReactElement,
  ): Promise<TestRenderer.ReactTestRenderer> {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(element);
      await Promise.resolve();
      await Promise.resolve();
    });
    roots.push(renderer);
    return renderer;
  }

  function setupNativePlatformHarness(platform: "ios" | "android") {
    setPlatformOs(platform);
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(false);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({
      remove: vi.fn(),
    } as unknown as ReturnType<typeof AccessibilityInfo.addEventListener>);

    resetTeamCollabHostRegistry();
    previewHost.initShowcaseHostRegistry();
    setLiveWorkspaceOwner("ws-apple-pay", {
      id: "alice",
      name: "Alice Chen",
      email: "alice@acme.example",
      kind: "member",
      assignedAt: new Date().toISOString(),
    });

    return {
      layout: makeLayout(platform),
      compactLayout: makeLayout(platform, true),
      host: { id: "mac-studio-01", label: "mac-studio-01" } as PluginHostProps["host"],
    };
  }

  it.each(["ios", "android"] as const)(
    "renders core and ops client components on %s without native-unsafe style properties",
    async (platform) => {
      const { layout, compactLayout, host } = setupNativePlatformHarness(platform);

      // 1. TeamCollabSidebar + stickyHeaderSlot checks
      const sidebarTree = await renderAndFlush(
        <TeamCollabSidebar
          theme={previewHost.theme}
          layout={compactLayout}
          active={{
            workspace: {
              kind: "workspace",
              hostId: "mac-studio-01",
              id: "ws-apple-pay",
              key: JSON.stringify(["mac-studio-01", "ws-apple-pay"]),
            },
            agent: null,
          }}
          navigation={{
            openWorkspace: () => {},
            openAgent: () => {},
            openTerminal: () => {},
            openProject: () => {},
          }}
          dismiss={() => {}}
        />,
      );
      assertNativeSafeTree(sidebarTree.root, `TeamCollabSidebar(${platform})`);

      const scrollNodes = sidebarTree.root.findAll(
        (node) =>
          typeof node.type !== "string" &&
          (node.props as { keyboardShouldPersistTaps?: unknown }).keyboardShouldPersistTaps ===
            "handled",
      );
      expect(scrollNodes.length).toBeGreaterThan(0);
      for (const scrollNode of scrollNodes) {
        expect((scrollNode.props as { stickyHeaderIndices?: unknown }).stickyHeaderIndices).toBe(
          undefined,
        );
      }

      // 2. FlowBoardView
      const flowBoardTree = await renderAndFlush(
        <FlowBoardView
          actingMemberId="alice"
          actingMemberTeams={["fe"]}
          showHostBadge
          navigation={HOST_NAV}
          theme={previewHost.theme}
          layout={layout}
          rosterMembersOverride={SHOWCASE_MEMBERS}
        />,
      );
      assertNativeSafeTree(flowBoardTree.root, `FlowBoardView(${platform})`);

      // 3. HandoffPanel
      const handoffTree = await renderAndFlush(
        <HandoffPanel
          workspaceId="ws-offline-sync"
          hostId="linux-runner-eu"
          theme={previewHost.theme}
          layout={layout}
          navigation={HOST_NAV}
          initialDetail={SHOWCASE_HANDOFF_DETAIL}
          rosterMembersOverride={SHOWCASE_MEMBERS}
          actingMemberIdOverride="alice"
          compatibleHostsOverride={[
            { hostId: "mac-studio-01", hostLabel: "mac-studio-01", supportsBinaryPayloads: true },
          ]}
          initialProbe={buildShowcaseCrossHostProbe("linux-runner-eu")}
        />,
      );
      assertNativeSafeTree(handoffTree.root, `HandoffPanel(${platform})`);

      // 4. TriageView
      const triageSnap = buildShowcaseTriageSnapshot("mac-studio-01");
      const triageTree = await renderAndFlush(
        <TriageView
          data={{
            items: triageSnap.items.map((item) => ({
              ...item,
              hostId: "mac-studio-01",
              hostLabel: "mac-studio-01",
              basicMode: false,
            })),
            handoffs: triageSnap.handoffs.map((h) => ({
              ...h,
              hostId: "mac-studio-01",
              hostLabel: "mac-studio-01",
            })),
            cacheWarmth: triageSnap.cacheWarmth.map((c) => ({
              ...c,
              hostId: "mac-studio-01",
              hostLabel: "mac-studio-01",
            })),
            budgetStatuses: triageSnap.budgetStatuses.map((b) => ({
              ...b,
              hostId: "mac-studio-01",
              hostLabel: "mac-studio-01",
            })),
            counts: triageSnap.counts,
            hostStatuses: [
              {
                hostId: "mac-studio-01",
                hostLabel: "mac-studio-01",
                mode: "full",
                monitorActive: true,
                revision: triageSnap.revision,
                error: null,
              },
            ],
            degradedHosts: [],
            snapshotsByHost: new Map([["mac-studio-01", triageSnap]]),
          }}
          loading={false}
          actingMemberId="alice"
          actingMemberTeams={["fe"]}
          showHostBadge
          navigation={HOST_NAV}
          theme={previewHost.theme}
          layout={layout}
          onRefresh={() => {}}
        />,
      );
      assertNativeSafeTree(triageTree.root, `TriageView(${platform})`);

      // 5. TeamUsageScreen
      const usageTree = await renderAndFlush(
        <TeamUsageScreen
          theme={previewHost.theme}
          layout={layout}
          host={host}
          params={{ tab: "ledger" }}
          navigation={HOST_NAV}
          onOpenSettings={() => {}}
        />,
      );
      assertNativeSafeTree(usageTree.root, `TeamUsageScreen(${platform})`);

      // 6. AuditView
      const teamHosts = getTeamCollabHosts();
      const hostLabels = new Map(SHOWCASE_HOSTS.map((h) => [h.serverId, h.label]));
      const auditTree = await renderAndFlush(
        <AuditView
          teamHosts={teamHosts}
          hostLabels={hostLabels}
          selectedHostId={null}
          currentHostId="mac-studio-01"
          showHostBadge
          memberOptions={SHOWCASE_ROSTER_MEMBERS.map((m) => ({
            value: m.id,
            label: m.name,
            isBot: m.id === "system-bot",
          }))}
          refreshTick={0}
          navigation={HOST_NAV}
          theme={previewHost.theme}
          layout={layout}
        />,
      );
      assertNativeSafeTree(auditTree.root, `AuditView(${platform})`);

      // 7. TeamCollabSettingsScreen
      const settingsTree = await renderAndFlush(
        <TeamCollabSettingsScreen
          theme={previewHost.theme}
          layout={layout}
          host={host}
          onOpenUsage={() => {}}
        />,
      );
      assertNativeSafeTree(settingsTree.root, `TeamCollabSettingsScreen(${platform})`);

      // 8. PrLinksScreen
      const prLinksTree = await renderAndFlush(
        <PrLinksScreen
          theme={previewHost.theme}
          layout={layout}
          host={host}
          params={{}}
          navigation={HOST_NAV}
        />,
      );
      assertNativeSafeTree(prLinksTree.root, `PrLinksScreen(${platform})`);

      // 9. AgentCarryoverCard
      const carryoverTree = await renderAndFlush(
        <AgentCarryoverCard
          theme={previewHost.theme}
          layout={layout}
          host={host}
          agentId="ag-new-1"
          timestamp={new Date()}
          item={{
            type: "plugin",
            kind: "team-collab-agent-carryover",
            version: 1,
            data: {
              kind: "team-collab-agent-carryover",
              version: 1,
              sourceHostId: "linux-runner-eu",
              sourceHostLabel: "linux-runner-eu",
              sourceWorkspaceId: "ws-offline-sync",
              sourceAgentId: "ag-1",
              sourceProvider: "claude",
              sourceModel: "claude-sonnet-4-5",
              effectiveProvider: "claude",
              effectiveModel: "claude-sonnet-4-5",
              providerFallbackReason: null,
              agentHarnessRole: "implementer",
              agentHarnessPhase: "execution",
              agentHarnessTier: "primary",
              handoffNote: "Verify native style safety on iOS & Android.",
              openAnnotationCount: 1,
              mirrorRelativePath: ".paseo/HANDOFF.md",
              recentTurns: [
                {
                  timestamp: new Date().toISOString(),
                  promptPreview: "Verify iOS/Android layout styles",
                  resultSummary: "Completed initial refactor.",
                  changedFiles: ["client/motion.tsx"],
                  stopKind: "completed",
                  toolCallCount: 2,
                  prUrl: null,
                },
              ],
              timelineTail: [],
              landedAt: new Date().toISOString(),
            },
          }}
        />,
      );
      assertNativeSafeTree(carryoverTree.root, `AgentCarryoverCard(${platform})`);

      // 10. WorkspaceOwnerBadge
      const ownerBadgeTree = await renderAndFlush(
        <WorkspaceOwnerBadge
          theme={previewHost.theme}
          layout={layout}
          host={host}
          workspaceId="ws-apple-pay"
        />,
      );
      assertNativeSafeTree(ownerBadgeTree.root, `WorkspaceOwnerBadge(${platform})`);

      // 11. StatusSpinner
      const spinnerTree = await renderAndFlush(
        <StatusSpinner
          size={12}
          color={previewHost.theme.colors.accent}
          accessibilityLabel="Running"
        />,
      );
      assertNativeSafeTree(spinnerTree.root, `StatusSpinner(${platform})`);

      // 12. TurningChevron
      const chevronTree = await renderAndFlush(
        <TurningChevron open size={13} color={previewHost.theme.colors.foregroundMuted} />,
      );
      assertNativeSafeTree(chevronTree.root, `TurningChevron(${platform})`);

      // 13. Project-grouped sidebar + group/project modals
      updateSidebarPreferences({ groupBy: "project" });
      const projectSidebarTree = await renderAndFlush(
        <TeamCollabSidebar
          theme={previewHost.theme}
          layout={compactLayout}
          active={{
            workspace: {
              kind: "workspace",
              hostId: "mac-studio-01",
              id: "ws-apple-pay",
              key: JSON.stringify(["mac-studio-01", "ws-apple-pay"]),
            },
            agent: null,
          }}
          navigation={{
            openWorkspace: () => {},
            openAgent: () => {},
            openTerminal: () => {},
            openProject: () => {},
          }}
          dismiss={() => {}}
        />,
      );
      assertNativeSafeTree(projectSidebarTree.root, `TeamCollabSidebar[project](${platform})`);
      updateSidebarPreferences({ groupBy: "owner" });

      const sampleGroup = {
        id: "g-core",
        name: "Core",
        color: "blue" as const,
        icon: { kind: "lucide" as const, name: "Server" },
        parentId: null,
      };
      const sampleProject = {
        key: JSON.stringify(["mac-studio-01", "storefront"]),
        title: "acme/storefront",
      };

      const groupEditorTree = await renderAndFlush(
        <GroupEditorModal
          open
          group={sampleGroup}
          compactLayout={compactLayout.compact}
          onClose={() => {}}
          theme={previewHost.theme}
        />,
      );
      assertNativeSafeTree(groupEditorTree.root, `GroupEditorModal(${platform})`);

      const appearanceEditorTree = await renderAndFlush(
        <AppearanceEditorModal
          open
          title="acme/storefront"
          value={{ color: "teal", icon: { kind: "emoji", value: "🛒" } }}
          ready
          saveError={null}
          compactLayout={compactLayout.compact}
          onSave={async () => true}
          onClose={() => {}}
          theme={previewHost.theme}
        />,
      );
      assertNativeSafeTree(appearanceEditorTree.root, `AppearanceEditorModal(${platform})`);

      const groupMenuTree = await renderAndFlush(
        <GroupMenuModal
          group={sampleGroup}
          parent={null}
          subgroupCount={1}
          projectCollapseIds={[`proj:${sampleProject.key}`]}
          collapsedGroups={new Set()}
          canMoveUp
          canMoveDown
          compactLayout={compactLayout.compact}
          onSetCollapsed={() => {}}
          onEdit={() => {}}
          onNewSubgroup={() => {}}
          onMove={() => {}}
          onClose={() => {}}
          theme={previewHost.theme}
        />,
      );
      assertNativeSafeTree(groupMenuTree.root, `GroupMenuModal(${platform})`);

      const moveProjectTree = await renderAndFlush(
        <MoveProjectModal
          project={sampleProject}
          onBack={() => {}}
          onClose={() => {}}
          onNewGroup={() => {}}
          theme={previewHost.theme}
        />,
      );
      assertNativeSafeTree(moveProjectTree.root, `MoveProjectModal(${platform})`);

      const moveGroupTree = await renderAndFlush(
        <MoveGroupModal
          group={{ ...sampleGroup, id: "g-sub", parentId: "g-parent" }}
          onBack={() => {}}
          onClose={() => {}}
          theme={previewHost.theme}
        />,
      );
      assertNativeSafeTree(moveGroupTree.root, `MoveGroupModal(${platform})`);

      const projectMenuTree = await renderAndFlush(
        <ProjectMenuModal
          project={{
            ...sampleProject,
            ref: {
              kind: "project",
              hostId: "mac-studio-01",
              id: "storefront",
              key: sampleProject.key,
            },
            workspaceCount: 2,
            canMoveUp: true,
            canMoveDown: true,
          }}
          onNewWorkspace={() => {}}
          onEdit={() => {}}
          onMove={() => {}}
          onMoveStep={() => {}}
          onBatchArchive={() => {}}
          onClose={() => {}}
          theme={previewHost.theme}
        />,
      );
      assertNativeSafeTree(projectMenuTree.root, `ProjectMenuModal(${platform})`);
    },
    15_000,
  );

  it.each(["ios", "android"] as const)(
    "renders bot workbench, editor, and graph components on %s without native-unsafe style properties",
    async (platform) => {
      const { layout, compactLayout, host } = setupNativePlatformHarness(platform);

      // 1. BotTaskTimelineCard + BotTasksPanel + BotTaskEditorModal
      const taskCardTree = await renderAndFlush(
        <BotTaskTimelineCard
          theme={previewHost.theme}
          layout={layout}
          host={host}
          agentId="ag-bot-conductor"
          timestamp={new Date()}
          item={{
            type: "plugin",
            kind: TEAM_COLLAB_BOT_TASK_TIMELINE_KIND,
            version: TEAM_COLLAB_BOT_TASK_TIMELINE_VERSION,
            data: {
              taskId: SHOWCASE_BOT_TASKS[0]!.taskId,
              rootTaskId: SHOWCASE_BOT_TASKS[0]!.rootTaskId,
              botId: SHOWCASE_BOT_TASKS[0]!.ownerBotId,
              title: SHOWCASE_BOT_TASKS[0]!.title,
              action: "status_changed",
              status: "in_progress",
              previousStatus: "pending",
              priority: "urgent",
              autoCreated: false,
              summarySnippet: SHOWCASE_BOT_TASKS[0]!.summary,
              blockedReason: null,
              deliverablesPreview: [
                {
                  kind: "pr",
                  label: "PR #418",
                  ref: "https://git.acme.example/acme/checkout/pull/418",
                },
              ],
              eventAt: new Date().toISOString(),
            },
          }}
        />,
      );
      assertNativeSafeTree(taskCardTree.root, `BotTaskTimelineCard(${platform})`);

      const previewMacHost = getTeamCollabHostEntry("mac-studio-01")!;
      const previewBot = SHOWCASE_BOTS[0]!.bot;
      const tasksPanelTree = await renderAndFlush(
        <BotTasksPanel
          theme={previewHost.theme}
          hostEntry={previewMacHost}
          bot={previewBot}
          actorMemberId="alice"
          canEdit
          sourceThreadId="thr-conductor-main"
        />,
      );
      assertNativeSafeTree(tasksPanelTree.root, `BotTasksPanel(${platform})`);
      const moreBtn = tasksPanelTree.root.findAll(
        (n) =>
          typeof n.props?.testID === "string" &&
          n.props.testID.startsWith("bot-task-more-btn-") &&
          typeof n.props?.onPress === "function",
      )[0];
      expect(moreBtn).toBeDefined();
      await act(async () => {
        moreBtn!.props.onPress();
      });
      assertNativeSafeTree(tasksPanelTree.root, `BotTasksPanel[more-menu](${platform})`);
      const expandBtn = tasksPanelTree.root.findAll(
        (n) =>
          typeof n.props?.testID === "string" &&
          n.props.testID.startsWith("bot-task-expand-btn-") &&
          typeof n.props?.onPress === "function",
      )[0];
      expect(expandBtn).toBeDefined();
      await act(async () => {
        expandBtn!.props.onPress();
      });
      assertNativeSafeTree(tasksPanelTree.root, `BotTasksPanel[expanded](${platform})`);
      const outboundBtn = tasksPanelTree.root.find(
        (n) => n.props?.testID === "bot-tasks-direction-outbound",
      );
      await act(async () => {
        outboundBtn.props.onPress();
      });
      assertNativeSafeTree(tasksPanelTree.root, `BotTasksPanel[outbound](${platform})`);

      const taskEditorTree = await renderAndFlush(
        <BotTaskEditorModal
          open
          onOpenChange={() => {}}
          theme={previewHost.theme}
          hostEntry={previewMacHost}
          bot={previewBot}
          actorMemberId="alice"
          editingTask={SHOWCASE_BOT_TASKS[0]!}
        />,
      );
      assertNativeSafeTree(taskEditorTree.root, `BotTaskEditorModal(${platform})`);
      const advToggle = taskEditorTree.root.find(
        (n) => n.props?.testID === "bot-task-editor-advanced-toggle",
      );
      await act(async () => {
        advToggle.props.onPress();
      });
      assertNativeSafeTree(taskEditorTree.root, `BotTaskEditorModal[advanced](${platform})`);

      const botEditorTree = await renderAndFlush(
        <BotEditorModal
          open
          onOpenChange={() => {}}
          theme={previewHost.theme}
          actorMemberId="alice"
          defaultHostId="mac-studio-01"
        />,
      );
      assertNativeSafeTree(botEditorTree.root, `BotEditorModal(${platform})`);

      const botGeneralSettingsTree = await renderAndFlush(
        <BotGeneralSettingsPanel
          theme={previewHost.theme}
          actorMemberId="alice"
          summary={SHOWCASE_BOTS[0]!}
          canEdit
        />,
      );
      assertNativeSafeTree(botGeneralSettingsTree.root, `BotGeneralSettingsPanel(${platform})`);

      updateSidebarPreferences({ botWorkbenchInspectorOpen: true });
      const workbenchTree = await renderAndFlush(
        <BotWorkbenchScreen
          theme={previewHost.theme}
          layout={layout}
          host={host}
          params={{
            hostId: "mac-studio-01",
            botId: SHOWCASE_BOTS[0]!.bot.id,
            actorMemberId: "alice",
            inspectorTab: "tasks",
          }}
          navigation={HOST_NAV}
        />,
      );
      assertNativeSafeTree(workbenchTree.root, `BotWorkbenchScreen(${platform})`);

      const compactWorkbenchTree = await renderAndFlush(
        <BotWorkbenchScreen
          theme={previewHost.theme}
          layout={compactLayout}
          host={host}
          params={{
            hostId: "mac-studio-01",
            botId: SHOWCASE_BOTS[0]!.bot.id,
            threadId: "thr-conductor-safari-smoke",
            actorMemberId: "alice",
          }}
          navigation={HOST_NAV}
        />,
      );
      assertNativeSafeTree(compactWorkbenchTree.root, `BotWorkbenchScreen.compact(${platform})`);

      await act(async () => {
        compactWorkbenchTree.root
          .find(
            (n) => n.type === Pressable && n.props?.testID === "bot-workbench-compact-avatar-btn",
          )
          .props.onPress();
      });
      assertNativeSafeTree(
        compactWorkbenchTree.root,
        `BotWorkbenchScreen.compact.overview(${platform})`,
      );
      await act(async () => {
        compactWorkbenchTree.root
          .findAll(
            (n) => n.props?.testID === "mock-modal" || typeof n.props?.onOpenChange === "function",
          )
          .find((n) => typeof n.props?.onOpenChange === "function" && n.props?.open === true)
          ?.props.onOpenChange(false);
        compactWorkbenchTree.root
          .find((n) => n.type === Pressable && n.props?.testID === "bot-workbench-compact-more-btn")
          .props.onPress();
      });
      assertNativeSafeTree(
        compactWorkbenchTree.root,
        `BotWorkbenchScreen.compact.moreMenu(${platform})`,
      );
      await act(async () => {
        compactWorkbenchTree.root
          .findAll((n) => typeof n.props?.onOpenChange === "function" && n.props?.open === true)[0]
          ?.props.onOpenChange(false);
        compactWorkbenchTree.root
          .find(
            (n) => n.type === Pressable && n.props?.testID === "bot-workbench-mobile-settings-btn",
          )
          .props.onPress();
      });
      assertNativeSafeTree(
        compactWorkbenchTree.root,
        `BotWorkbenchScreen.compact.settingsGeneral(${platform})`,
      );
      for (const sectionId of [
        "setup",
        "knowledge",
        "memory",
        "capabilities",
        "runtime",
      ] as const) {
        await act(async () => {
          compactWorkbenchTree.root
            .find(
              (n) =>
                n.type === Pressable &&
                n.props?.testID === `bot-workbench-settings-nav-${sectionId}`,
            )
            .props.onPress();
        });
        assertNativeSafeTree(
          compactWorkbenchTree.root,
          `BotWorkbenchScreen.compact.settings.${sectionId}(${platform})`,
        );
      }

      const assertNoSvg = (rootNode: ReactTestInstance, label: string) => {
        const svgs = rootNode.findAll(
          (n) => typeof n.type === "string" && n.type.toLowerCase() === "svg",
        );
        expect(svgs, `${label} must not emit <svg> on ${platform}`).toHaveLength(0);
      };

      const showcaseTopo = buildShowcaseBotTopology("mac-studio-01");
      const showcaseFlow = buildShowcaseBotTaskFlow("mac-studio-01", "tsk_checkout_cutover");
      const permAgent = showcaseTopo.workspaceGroups[0]!.activeAgents.find(
        (ag) => ag.pendingPermissions.length > 0,
      )!;

      const graphScreenTopoTree = await renderAndFlush(
        <BotGraphScreen
          theme={previewHost.theme}
          layout={layout}
          host={host}
          params={{ hostId: "mac-studio-01", tab: "topology", actorMemberId: "alice" }}
          navigation={HOST_NAV}
        />,
      );
      assertNativeSafeTree(graphScreenTopoTree.root, `BotGraphScreen[topology](${platform})`);
      assertNoSvg(graphScreenTopoTree.root, "BotGraphScreen[topology]");

      const graphTopoCompactTree = await renderAndFlush(
        <BotTopologyView
          topology={showcaseTopo}
          showHistory30d
          focusRootTaskId={null}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={360}
          theme={previewHost.theme}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      assertNativeSafeTree(graphTopoCompactTree.root, `BotTopologyView[compact](${platform})`);
      assertNoSvg(graphTopoCompactTree.root, "BotTopologyView[compact]");

      const graphFlowTree = await renderAndFlush(
        <BotTaskFlowView
          rootTaskChoices={showcaseTopo.rootTaskChoices}
          selectedRootTaskId="tsk_checkout_cutover"
          flow={showcaseFlow}
          loading={false}
          layoutMode="swimlane"
          selectedTaskId={null}
          containerWidth={360}
          compactLayout
          theme={previewHost.theme}
          onSelectRootTask={() => {}}
          onChangeLayoutMode={() => {}}
          onSelectTask={() => {}}
          onLocateInTopology={() => {}}
          onSelectAgent={() => {}}
        />,
      );
      assertNativeSafeTree(graphFlowTree.root, `BotTaskFlowView[compact](${platform})`);
      assertNoSvg(graphFlowTree.root, "BotTaskFlowView[compact]");

      const graphDrawerTree = await renderAndFlush(
        <BotGraphDetailDrawer
          selection={{ kind: "agent", agent: permAgent }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={showcaseTopo}
          flow={showcaseFlow}
          wideDesktop={false}
          theme={previewHost.theme}
          layout={layout}
          navigation={HOST_NAV}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      assertNativeSafeTree(graphDrawerTree.root, `BotGraphDetailDrawer(${platform})`);
      assertNoSvg(graphDrawerTree.root, "BotGraphDetailDrawer");

      const graphScreenDefaultFlowTree = await renderAndFlush(
        <BotGraphScreen
          theme={previewHost.theme}
          layout={layout}
          host={host}
          params={{ hostId: "mac-studio-01", actorMemberId: "alice" }}
          navigation={HOST_NAV}
        />,
      );
      assertNativeSafeTree(
        graphScreenDefaultFlowTree.root,
        `BotGraphScreen[default-task-flow](${platform})`,
      );
      assertNoSvg(graphScreenDefaultFlowTree.root, "BotGraphScreen[default-task-flow]");

      const secondRootNode = {
        ...showcaseFlow.tasks[0]!,
        taskId: "tsk_native_root_2",
        rootTaskId: "tsk_native_root_2",
        parentTaskId: null,
        title: "Second Root Native Check",
        executorKind: "bot" as const,
        executorKinds: ["bot" as const, "agent" as const],
        delegationRunCount: 2,
        reopenCount: 1,
        delegationDepth: 2,
        delegationDepthLimitReached: true,
        driftState: "pending_confirm" as const,
        driftReason: "subtree_finished_unconfirmed" as const,
        progress: {
          self: { acceptanceTotal: 2, acceptanceDone: 1, lastNote: null },
          subtree: {
            total: 2,
            pending: 0,
            inProgress: 0,
            waiting: 0,
            blocked: 0,
            done: 2,
            cancelled: 0,
            failed: 0,
            effectiveTotal: 2,
            blockedReasons: [],
            settled: true,
            stuck: false,
          },
          execution: {
            agentActive: 0,
            agentTerminal: 1,
            agentFailed: 0,
            delegationActive: 0,
            delegationSettled: 1,
            delegationFailed: 0,
            handoffActive: 0,
            handoffSettled: 0,
            pendingPermissions: 0,
          },
        },
      };
      const multiRootFlowPayload = {
        ...showcaseFlow,
        rootTaskIds: ["tsk_checkout_cutover", "tsk_native_root_2"],
        tasks: [...showcaseFlow.tasks, secondRootNode],
        rootGroups: [
          {
            rootTaskId: "tsk_checkout_cutover",
            rootTask: showcaseFlow.rootTask,
            tasks: showcaseFlow.tasks,
            lanes: showcaseFlow.lanes,
            edges: showcaseFlow.edges,
          },
          {
            rootTaskId: "tsk_native_root_2",
            rootTask: secondRootNode,
            tasks: [secondRootNode],
            lanes: [showcaseFlow.lanes[0]!],
            edges: [],
          },
        ],
        crossRootEdges: [
          {
            edgeKey: "depends_on:tsk_checkout_cutover->tsk_native_root_2",
            kind: "depends_on" as const,
            fromTaskId: "tsk_checkout_cutover",
            toTaskId: "tsk_native_root_2",
            satisfied: false,
            crossBot: false,
          },
        ],
        truncatedTaskCount: 3,
      };
      const multiFlowTree = await renderAndFlush(
        <BotTaskFlowView
          rootTaskChoices={showcaseTopo.rootTaskChoices}
          selectedRootTaskIds={["tsk_checkout_cutover", "tsk_native_root_2"]}
          maxRootsHintVisible
          flow={multiRootFlowPayload}
          loading={false}
          layoutMode="swimlane"
          selectedTaskId="tsk_native_root_2"
          containerWidth={360}
          compactLayout
          theme={previewHost.theme}
          onToggleRootTask={() => {}}
          onRemoveRootTask={() => {}}
          onChangeLayoutMode={() => {}}
          onSelectTask={() => {}}
          onLocateInTopology={() => {}}
          onSelectAgent={() => {}}
        />,
      );
      assertNativeSafeTree(multiFlowTree.root, `BotTaskFlowView[multi-root-compact](${platform})`);
      assertNoSvg(multiFlowTree.root, "BotTaskFlowView[multi-root-compact]");

      const taskDrawerTree = await renderAndFlush(
        <BotGraphDetailDrawer
          selection={{ kind: "task_node", task: secondRootNode }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={showcaseTopo}
          flow={multiRootFlowPayload}
          wideDesktop={false}
          theme={previewHost.theme}
          layout={layout}
          navigation={HOST_NAV}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      assertNativeSafeTree(taskDrawerTree.root, `BotGraphDetailDrawer[task_node](${platform})`);
      assertNoSvg(taskDrawerTree.root, "BotGraphDetailDrawer[task_node]");
    },
    15_000,
  );

  it.each(["ios", "android"] as const)(
    "renders ModelRoutingSettingsSection (collapsed and expanded) on %s without native-unsafe style properties",
    async (platform) => {
      const { layout, compactLayout } = setupNativePlatformHarness(platform);

      const collapsedTree = await renderAndFlush(
        <ModelRoutingSettingsSection
          theme={previewHost.theme}
          layout={layout}
          hostModelRoutingSettings={SHOWCASE_HOST_MODEL_ROUTING_SETTINGS}
          hostEditable
          hostSaving={false}
          onSaveHostModelRoutingSettings={async () => true}
        />,
      );
      assertNativeSafeTree(
        collapsedTree.root,
        `ModelRoutingSettingsSection[collapsed](${platform})`,
      );

      const expandedTree = await renderAndFlush(
        <ModelRoutingSettingsSection
          theme={previewHost.theme}
          layout={layout}
          hostModelRoutingSettings={SHOWCASE_HOST_MODEL_ROUTING_SETTINGS}
          hostEditable
          hostSaving={false}
          defaultExpanded
          onSaveHostModelRoutingSettings={async () => true}
        />,
      );
      assertNativeSafeTree(expandedTree.root, `ModelRoutingSettingsSection[expanded](${platform})`);

      const compactExpandedTree = await renderAndFlush(
        <ModelRoutingSettingsSection
          theme={previewHost.theme}
          layout={compactLayout}
          hostModelRoutingSettings={SHOWCASE_HOST_MODEL_ROUTING_SETTINGS}
          hostEditable
          hostSaving={false}
          defaultExpanded
          onSaveHostModelRoutingSettings={async () => true}
        />,
      );
      assertNativeSafeTree(
        compactExpandedTree.root,
        `ModelRoutingSettingsSection[compact-expanded](${platform})`,
      );
    },
    15_000,
  );

  it("supports Tier 1 sidebar header behaviors (label palette, openTopWorkspaceOn, project +, collapsedByDefault) safely on native", async () => {
    setPlatformOs("ios");
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(false);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({
      remove: vi.fn(),
    } as unknown as ReturnType<typeof AccessibilityInfo.addEventListener>);

    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    previewHost.initShowcaseHostRegistry();
    setDefaultMemberId("alice");

    const openWorkspaceSpy = vi.fn();
    const openProjectSpy = vi.fn();
    const dismissSpy = vi.fn();
    const compactLayout = makeLayout("ios", true);

    // 1. Project grouping + openTopWorkspaceOn="single" + collapsedByDefault=true
    updateSidebarPreferences({
      groupBy: "project",
      openTopWorkspaceOn: "single",
      collapsedByDefault: true,
      collapsedGroups: [],
    });

    const projectTree = await renderAndFlush(
      <TeamCollabSidebar
        theme={previewHost.theme}
        layout={compactLayout}
        active={{ workspace: null, agent: null }}
        navigation={{
          openWorkspace: openWorkspaceSpy,
          openAgent: () => {},
          openTerminal: () => {},
          openProject: openProjectSpy,
        }}
        dismiss={dismissSpy}
      />,
    );
    assertNativeSafeTree(projectTree.root, "TeamCollabSidebar(project-tier1)");

    // Clicking project header opens top workspace without toggling collapse
    const openTopBtns = projectTree.root.findAll(
      (n) =>
        n.type === Pressable &&
        typeof (n.props as { accessibilityLabel?: string }).accessibilityLabel === "string" &&
        (n.props as { accessibilityLabel: string }).accessibilityLabel.startsWith(
          "Open top workspace in ",
        ),
    );
    expect(openTopBtns.length).toBeGreaterThan(0);
    await act(async () => {
      (openTopBtns[0]!.props as { onPress: () => void }).onPress();
    });
    expect(openWorkspaceSpy).toHaveBeenCalledTimes(1);
    expect(dismissSpy).toHaveBeenCalledTimes(1);

    // Clicking chevron toggles expansion in collapsedByDefault mode (stores expanded group ID)
    const toggleChevronBtns = projectTree.root.findAll(
      (n) =>
        n.type === Pressable &&
        typeof (n.props as { accessibilityLabel?: string }).accessibilityLabel === "string" &&
        (n.props as { accessibilityLabel: string }).accessibilityLabel.startsWith("Toggle "),
    );
    expect(toggleChevronBtns.length).toBeGreaterThan(0);
    expect(
      (toggleChevronBtns[0]!.props as { accessibilityState?: { expanded?: boolean } })
        .accessibilityState?.expanded,
    ).toBe(false);
    await act(async () => {
      (toggleChevronBtns[0]!.props as { onPress: () => void }).onPress();
    });
    expect(getSidebarPreferences().collapsedGroups.length).toBe(1);

    // Clicking project quick "+" button calls navigation.openProject with actingMemberId preserved
    const newWsBtns = projectTree.root.findAll(
      (n) =>
        n.type === Pressable &&
        typeof (n.props as { accessibilityLabel?: string }).accessibilityLabel === "string" &&
        (n.props as { accessibilityLabel: string }).accessibilityLabel.startsWith(
          "New workspace in ",
        ),
    );
    expect(newWsBtns.length).toBeGreaterThan(0);
    await act(async () => {
      (newWsBtns[0]!.props as { onPress: () => void }).onPress();
    });
    expect(openProjectSpy).toHaveBeenCalledTimes(1);
    expect(openProjectSpy.mock.calls[0]?.[0]).toMatchObject({ kind: "project" });
    expect(getDefaultMemberId()).toBe("alice");

    // 2. Label grouping reuses labelColorsByHost palette in SectionHeaderBar
    await act(async () => {
      updateSidebarPreferences({
        groupBy: "label",
        collapsedByDefault: false,
        collapsedGroups: [],
      });
    });
    const labelTree = await renderAndFlush(
      <TeamCollabSidebar
        theme={previewHost.theme}
        layout={compactLayout}
        active={{ workspace: null, agent: null }}
        navigation={{
          openWorkspace: openWorkspaceSpy,
          openAgent: () => {},
          openTerminal: () => {},
          openProject: openProjectSpy,
        }}
        dismiss={dismissSpy}
      />,
    );
    assertNativeSafeTree(labelTree.root, "TeamCollabSidebar(label-tier1)");
    const p1Text = labelTree.root.findAll(
      (n) => n.props?.children === "priority:p1" && n.props?.style !== undefined,
    );
    expect(p1Text.length).toBeGreaterThan(0);
    const p1Flat = StyleSheet.flatten(p1Text[0]!.props.style as never) as { color?: string };
    expect(p1Flat.color).toBe("#d88381");

    resetSidebarPreferencesForTests();
  }, 15_000);

  it("renders workspace row menu in a scroll-safe Modal on mobile/compact and preserves Archive access", async () => {
    setPlatformOs("ios");
    previewHost.initShowcaseHostRegistry();
    resetSidebarPreferencesForTests();
    updateSidebarPreferences({ collapsedByDefault: false, collapsedGroups: [] });

    const mobileTree = await renderAndFlush(
      <TeamCollabSidebar
        theme={previewHost.theme}
        layout={{ compact: true, platform: "ios" } as unknown as PluginHostProps["layout"]}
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

    const moreActionBtns = mobileTree.root.findAll(
      (n) =>
        n.type === Pressable &&
        (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
          enMessages.sidebarRow.moreActions,
    );
    expect(moreActionBtns.length).toBeGreaterThan(0);

    // Open menu on the bottom-most workspace row
    await act(async () => {
      (moreActionBtns[moreActionBtns.length - 1]!.props as { onPress: () => void }).onPress();
    });

    assertNativeSafeTree(mobileTree.root, "TeamCollabSidebar(mobile-row-menu-modal)");

    const modals = mobileTree.root.findAll((n) => n.props?.testID === "mock-modal");
    expect(modals.length).toBe(1);

    const archiveItems = mobileTree.root.findAll(
      (n) =>
        n.type === Pressable &&
        (n.props as { accessibilityRole?: string }).accessibilityRole === "menuitem" &&
        (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
          enMessages.sidebarRow.menuArchive,
    );
    expect(archiveItems.length).toBe(1);

    // Simulate outer ScrollView scroll — Modal row menu must NOT disappear
    const listScrollViews = mobileTree.root.findAll(
      (n) => typeof (n.props as { onScroll?: unknown }).onScroll === "function",
    );
    expect(listScrollViews.length).toBeGreaterThan(0);
    await act(async () => {
      (
        listScrollViews[0]!.props as {
          onScroll: (e: { nativeEvent: { contentOffset: { y: number } } }) => void;
        }
      ).onScroll({ nativeEvent: { contentOffset: { y: 120 } } });
    });

    expect(mobileTree.root.findAll((n) => n.props?.testID === "mock-modal").length).toBe(1);
    const archiveAfterScroll = mobileTree.root.findAll(
      (n) =>
        n.type === Pressable &&
        (n.props as { accessibilityRole?: string }).accessibilityRole === "menuitem" &&
        (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
          enMessages.sidebarRow.menuArchive,
    );
    expect(archiveAfterScroll.length).toBe(1);

    // Clicking Archive closes the modal and opens the archive confirmation bar
    await act(async () => {
      (archiveAfterScroll[0]!.props as { onPress: () => void }).onPress();
    });
    expect(mobileTree.root.findAll((n) => n.props?.testID === "mock-modal").length).toBe(0);
    const confirmTexts = mobileTree.root.findAll(
      (n) => n.props?.children === enMessages.sidebarRow.archiveConfirmPrompt,
    );
    expect(confirmTexts.length).toBeGreaterThan(0);

    // Desktop web continues to use floating menu and closes on list scroll
    setPlatformOs("web");
    const desktopTree = await renderAndFlush(
      <TeamCollabSidebar
        theme={previewHost.theme}
        layout={{ compact: false, platform: "web" } as unknown as PluginHostProps["layout"]}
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
    // Hover a workspace row so the desktop kebab button becomes visible
    const hoverableRowViews = desktopTree.root.findAll(
      (n) => typeof (n.props as { onPointerEnter?: unknown }).onPointerEnter === "function",
    );
    expect(hoverableRowViews.length).toBeGreaterThan(0);
    await act(async () => {
      for (const row of hoverableRowViews) {
        (row.props as { onPointerEnter: () => void }).onPointerEnter();
      }
    });
    const desktopMoreBtns = desktopTree.root.findAll(
      (n) =>
        n.type === Pressable &&
        (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
          enMessages.sidebarRow.moreActions,
    );
    expect(desktopMoreBtns.length).toBeGreaterThan(0);
    await act(async () => {
      (desktopMoreBtns[desktopMoreBtns.length - 1]!.props as { onPress: () => void }).onPress();
    });
    expect(
      desktopTree.root.findAll(
        (n) => (n.props as { accessibilityRole?: string }).accessibilityRole === "menu",
      ).length,
    ).toBe(1);
    expect(desktopTree.root.findAll((n) => n.props?.testID === "mock-modal").length).toBe(0);

    const desktopScrollViews = desktopTree.root.findAll(
      (n) => typeof (n.props as { onScroll?: unknown }).onScroll === "function",
    );
    await act(async () => {
      (
        desktopScrollViews[0]!.props as {
          onScroll: (e: { nativeEvent: { contentOffset: { y: number } } }) => void;
        }
      ).onScroll({ nativeEvent: { contentOffset: { y: 120 } } });
    });
    expect(
      desktopTree.root.findAll(
        (n) => (n.props as { accessibilityRole?: string }).accessibilityRole === "menu",
      ).length,
    ).toBe(0);

    resetSidebarPreferencesForTests();
  }, 15_000);

  it("renders NamingSettingsSection on ios, android, and web with zero web-only styles and live preview support", async () => {
    const namingSettings = cloneDefaultHostNamingSettings();
    namingSettings.enabled = true;
    const onSave = vi.fn(async () => true);

    for (const platform of ["ios", "android", "web"] as const) {
      setPlatformOs(platform);
      const tree = await renderAndFlush(
        <NamingSettingsSection
          theme={previewHost.theme}
          layout={
            {
              compact: platform !== "web",
              platform,
            } as unknown as PluginHostProps["layout"]
          }
          hostNamingSettings={namingSettings}
          hostEditable={true}
          hostSaving={false}
          syncableNamingHosts={[]}
          onSaveHostNamingSettings={onSave}
        />,
      );
      assertNativeSafeTree(tree.root, `NamingSettingsSection(${platform})`);
    }
  }, 15_000);

  it.each(["ios", "android", "web"] as const)(
    "supports dual-space group UI (GroupEditorModal, MoveProjectModal, starter copy banner) safely on %s",
    async (platform) => {
      setPlatformOs(platform);
      vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(false);
      vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({
        remove: vi.fn(),
      } as unknown as ReturnType<typeof AccessibilityInfo.addEventListener>);

      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
      previewHost.initShowcaseHostRegistry();
      toastMocks.show.mockClear();
      toastMocks.error.mockClear();

      let latestSettingsState!: ReturnType<typeof previewHost.useSettings>;
      let latestGlobalGroups!: ReturnType<typeof useGroups>;
      function GroupsProbe() {
        latestSettingsState = previewHost.useSettings(groupsSettings);
        latestGlobalGroups = useGroups(null);
        return null;
      }
      await renderAndFlush(<GroupsProbe />);

      await act(async () => {
        await latestSettingsState.save(
          EMPTY_GROUPS,
          latestSettingsState.status === "ready" ? latestSettingsState.revision : "1",
        );
        await latestGlobalGroups.createGroup({ name: "Shared Core", color: "blue", icon: null });
      });

      const compactLayout = makeLayout(platform, platform !== "web");

      try {
        // 1. GroupEditorModal shows personal vs global scope banner cleanly
        const personalEditorTree = await renderAndFlush(
          <GroupEditorModal
            open
            group={null}
            memberId="alice"
            compactLayout={compactLayout.compact}
            onClose={() => {}}
            theme={previewHost.theme}
          />,
        );
        assertNativeSafeTree(personalEditorTree.root, `GroupEditorModal[personal](${platform})`);
        expect(
          personalEditorTree.root.findAll(
            (n) =>
              n.type === Text &&
              n.props?.children ===
                lookupLocaleMessage("groupEditor.scopePersonalHint", { id: "alice" }),
          ).length,
        ).toBe(1);

        const globalEditorTree = await renderAndFlush(
          <GroupEditorModal
            open
            group={null}
            memberId={null}
            compactLayout={compactLayout.compact}
            onClose={() => {}}
            theme={previewHost.theme}
          />,
        );
        assertNativeSafeTree(globalEditorTree.root, `GroupEditorModal[global](${platform})`);
        expect(
          globalEditorTree.root.findAll(
            (n) =>
              n.type === Text &&
              n.props?.children === lookupLocaleMessage("groupEditor.scopeGlobalHint"),
          ).length,
        ).toBe(1);

        // 2. MoveProjectModal shows personal scope hint + copy-from-team action and stays open after copying
        const sampleProject = {
          key: JSON.stringify(["mac-studio-01", "storefront"]),
          title: "acme/storefront",
        };
        const onMoveCloseSpy = vi.fn();
        const moveProjectTree = await renderAndFlush(
          <MoveProjectModal
            project={sampleProject}
            memberId="alice"
            onClose={onMoveCloseSpy}
            onNewGroup={() => {}}
            theme={previewHost.theme}
          />,
        );
        assertNativeSafeTree(moveProjectTree.root, `MoveProjectModal[empty-personal](${platform})`);
        expect(
          moveProjectTree.root.findAll(
            (n) =>
              n.type === Text &&
              n.props?.children === lookupLocaleMessage("moveGroup.scopePersonal", { id: "alice" }),
          ).length,
        ).toBe(1);

        const copyChoice = moveProjectTree.root.findAll(
          (n) =>
            n.type === Pressable &&
            (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
              enMessages.moveGroup.copyFromGlobal,
        );
        expect(copyChoice.length).toBe(1);
        await act(async () => {
          (copyChoice[0]!.props as { onPress: () => void }).onPress();
          await Promise.resolve();
        });
        expect(onMoveCloseSpy).not.toHaveBeenCalled();
        expect(
          moveProjectTree.root.findAll(
            (n) =>
              n.type === Pressable &&
              (n.props as { accessibilityLabel?: string }).accessibilityLabel === "Shared Core",
          ).length,
        ).toBe(1);

        // 3. TeamCollabSidebar starter copy banner for member without personal groups ("bob")
        setDefaultMemberId("bob");
        updateSidebarPreferences({ groupBy: "project", collapsedByDefault: false });
        const sidebarTree = await renderAndFlush(
          <TeamCollabSidebar
            theme={previewHost.theme}
            layout={compactLayout}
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
        assertNativeSafeTree(sidebarTree.root, `TeamCollabSidebar[copy-banner](${platform})`);

        expect(
          sidebarTree.root.findAll(
            (n) =>
              n.type === Text &&
              n.props?.children === enMessages.sidebarView.personalGroupsEmptyBanner,
          ).length,
        ).toBe(1);

        // Toolbar new group button reflects personal perspective
        expect(
          sidebarTree.root.findAll(
            (n) =>
              n.type === Pressable &&
              (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
                lookupLocaleMessage("sidebarView.newPersonalGroupToolbar", { id: "bob" }),
          ).length,
        ).toBe(1);

        // Dismiss banner for bob hides it for the current session
        const dismissBannerBtn = sidebarTree.root.findAll(
          (n) =>
            n.type === Pressable &&
            (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
              enMessages.sidebarView.personalGroupsDismissAction,
        );
        expect(dismissBannerBtn.length).toBe(1);
        await act(async () => {
          (dismissBannerBtn[0]!.props as { onPress: () => void }).onPress();
        });
        expect(
          sidebarTree.root.findAll(
            (n) =>
              n.type === Text &&
              n.props?.children === enMessages.sidebarView.personalGroupsEmptyBanner,
          ).length,
        ).toBe(0);

        // Switch perspective to "carol" (also empty personal groups) and click copy action
        await act(async () => {
          setDefaultMemberId("carol");
          await Promise.resolve();
        });
        const copyBannerBtn = sidebarTree.root.findAll(
          (n) =>
            n.type === Pressable &&
            (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
              enMessages.sidebarView.personalGroupsCopyAction,
        );
        expect(copyBannerBtn.length).toBe(1);
        await act(async () => {
          (copyBannerBtn[0]!.props as { onPress: () => void }).onPress();
          await Promise.resolve();
        });
        expect(toastMocks.show).toHaveBeenCalledWith(
          lookupLocaleMessage("sidebarView.personalGroupsCopiedToast", { id: "carol" }),
          { variant: "success" },
        );
        expect(
          sidebarTree.root.findAll(
            (n) =>
              n.type === Text &&
              n.props?.children === enMessages.sidebarView.personalGroupsEmptyBanner,
          ).length,
        ).toBe(0);
      } finally {
        await act(async () => {
          await latestSettingsState.save(
            EMPTY_GROUPS,
            latestSettingsState.status === "ready" ? latestSettingsState.revision : "1",
          );
        });
        resetSidebarPreferencesForTests();
      }
    },
    15_000,
  );

  it("computes bounded overlay sizes for short and narrow sidebars", () => {
    expect(
      computeSidebarOverlayBounds({
        rootHeight: 0,
        rootWidth: 0,
        topChromeHeight: 0,
        isCompactOrTouch: false,
      }),
    ).toEqual({
      dropdownMaxHeight: 380,
      dropdownMaxWidth: 288,
      filterSheetMaxScrollHeight: 340,
    });

    expect(
      computeSidebarOverlayBounds({
        rootHeight: 0,
        rootWidth: 0,
        topChromeHeight: 0,
        isCompactOrTouch: true,
      }),
    ).toEqual({
      dropdownMaxHeight: 420,
      dropdownMaxWidth: 288,
      filterSheetMaxScrollHeight: 380,
    });

    expect(
      computeSidebarOverlayBounds({
        rootHeight: 360,
        rootWidth: 200,
        topChromeHeight: 84,
        isCompactOrTouch: true,
      }),
    ).toEqual({
      dropdownMaxHeight: 252,
      dropdownMaxWidth: 184,
      filterSheetMaxScrollHeight: 212,
    });

    expect(
      computeSidebarOverlayBounds({
        rootHeight: 100,
        rootWidth: 120,
        topChromeHeight: 80,
        isCompactOrTouch: false,
      }),
    ).toEqual({
      dropdownMaxHeight: 48,
      dropdownMaxWidth: 160,
      filterSheetMaxScrollHeight: 80,
    });
  });

  it.each(["web", "ios", "android"] as const)(
    "isolates TeamCollabSidebar root stacking context, clips overflow, and bounds open menus on %s",
    async (platform) => {
      setPlatformOs(platform);
      vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(false);
      vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({
        remove: vi.fn(),
      } as unknown as ReturnType<typeof AccessibilityInfo.addEventListener>);

      resetTeamCollabHostRegistry();
      previewHost.initShowcaseHostRegistry();
      resetSidebarPreferencesForTests();

      const layout = makeLayout(platform, platform !== "web");
      const activeApplePay = {
        workspace: {
          kind: "workspace" as const,
          hostId: "mac-studio-01",
          id: "ws-apple-pay",
          key: JSON.stringify(["mac-studio-01", "ws-apple-pay"]),
        },
        agent: null,
      };
      const sidebarTree = await renderAndFlush(
        <TeamCollabSidebar
          theme={previewHost.theme}
          layout={layout}
          active={activeApplePay}
          navigation={{
            openWorkspace: () => {},
            openAgent: () => {},
            openTerminal: () => {},
            openProject: () => {},
          }}
          dismiss={() => {}}
        />,
      );

      // Root View isolates zIndex: 0 and clips overflow so inner layers cannot cover Paseo chrome.
      const rootView = sidebarTree.root.children[0] as ReactTestInstance;
      const rootStyle = StyleSheet.flatten(
        (rootView.props as { style?: unknown }).style as never,
      ) as Record<string, unknown>;
      expect(rootStyle.zIndex).toBe(0);
      expect(rootStyle.overflow).toBe("hidden");
      expect(rootStyle.minHeight).toBe(0);

      const layoutViews = sidebarTree.root.findAll(
        (n) => typeof (n.props as { onLayout?: unknown }).onLayout === "function",
      );
      const rootLayoutNode = layoutViews[0]!;
      const topChromeNode = layoutViews[1]!;

      await act(async () => {
        (
          rootLayoutNode.props as {
            onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
          }
        ).onLayout({
          nativeEvent: { layout: { width: 200, height: 340 } },
        });
        (
          topChromeNode.props as {
            onLayout: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
          }
        ).onLayout({
          nativeEvent: { layout: { width: 200, height: 80 } },
        });
      });

      const pressButtonByLabel = async (match: (label: string) => boolean) => {
        const btn = sidebarTree.root.find(
          (n) =>
            n.type === Pressable &&
            typeof (n.props as { accessibilityLabel?: unknown }).accessibilityLabel === "string" &&
            match((n.props as { accessibilityLabel: string }).accessibilityLabel),
        );
        await act(async () => {
          (btn.props as { onPress: () => void }).onPress();
        });
      };

      // Collapse active section so JumpPills ("Active") renders visibly in closed state
      await act(async () => {
        updateSidebarPreferences({ collapsedByDefault: true });
      });
      const activePillBefore = sidebarTree.root.findAll(
        (n) =>
          n.type === Pressable &&
          (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
            enMessages.sidebarView.locateActive,
      );
      expect(activePillBefore.length).toBe(1);
      const rootNodeIdle = sidebarTree.root.find(
        (n) => typeof (n.props as { onLayout?: unknown }).onLayout === "function",
      );
      const idleRootChildren = (rootNodeIdle.children[0] as ReactTestInstance).children.filter(
        (child): child is ReactTestInstance => typeof child !== "string",
      );
      const idleScrollIdx = idleRootChildren.findIndex(
        (c) =>
          (c.props as { keyboardShouldPersistTaps?: unknown }).keyboardShouldPersistTaps ===
          "handled",
      );
      const idleJumpIdx = idleRootChildren.findIndex(
        (c) => c === activePillBefore[0] || c.findAll((n) => n === activePillBefore[0]).length > 0,
      );
      expect(idleScrollIdx).toBeGreaterThan(-1);
      expect(idleJumpIdx).toBe(idleScrollIdx + 1);

      // Open perspective dropdown: verify menu maxWidth/minWidth, bounded ScrollView maxHeight,
      // JumpPills is hidden, and structural overlay layering matches platform rules
      await pressButtonByLabel((label) =>
        label.startsWith(enMessages.sidebarView.perspectivePickerLabel),
      );
      assertNativeSafeTree(sidebarTree.root, `TeamCollabSidebar[perspective](${platform})`);
      expect(
        sidebarTree.root.findAll(
          (n) =>
            n.type === Pressable &&
            (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
              enMessages.sidebarView.locateActive,
        ),
      ).toHaveLength(0);
      const overlayNode = sidebarTree.root.find(
        (n) =>
          n.type === View && (n.props as { testID?: string }).testID === "sidebar-overlay-layer",
      );
      expect((overlayNode.props as { pointerEvents?: string }).pointerEvents).toBe("box-none");
      const overlayLayerFlatStyle = StyleSheet.flatten(
        (overlayNode.props as { style?: unknown }).style as never,
      ) as Record<string, unknown>;
      const perspectiveRootChildren = overlayNode.parent!.children.filter(
        (child): child is ReactTestInstance => typeof child !== "string",
      );
      const scrollIdx = perspectiveRootChildren.findIndex(
        (c) =>
          (c.props as { keyboardShouldPersistTaps?: unknown }).keyboardShouldPersistTaps ===
          "handled",
      );
      const overlayIdx = perspectiveRootChildren.indexOf(overlayNode);
      const backdropNodes = sidebarTree.root.findAll(
        (n) =>
          n.type === Pressable &&
          (n.props as { testID?: string }).testID === "sidebar-overlay-backdrop",
      );
      if (platform === "web") {
        expect(backdropNodes).toHaveLength(0);
        expect(overlayLayerFlatStyle.zIndex).toBe(50);
        expect(overlayIdx).toBe(scrollIdx + 1);
      } else {
        expect(backdropNodes).toHaveLength(1);
        expect(backdropNodes[0]!.parent).toBe(overlayNode.parent);
        const backdropIdx = perspectiveRootChildren.indexOf(backdropNodes[0]!);
        expect(backdropIdx).toBe(scrollIdx + 1);
        expect(overlayIdx).toBe(backdropIdx + 1);
        expect(overlayLayerFlatStyle.zIndex).toBeUndefined();
      }
      const resolveCompName = (node: ReactTestInstance): string => {
        if (typeof node.type === "function") {
          return (
            (node.type as { displayName?: string; name?: string }).displayName ??
            node.type.name ??
            ""
          );
        }
        if (node.type && typeof node.type === "object") {
          const inner = node.type as {
            displayName?: string;
            type?: { displayName?: string; name?: string };
          };
          return inner.displayName ?? inner.type?.displayName ?? inner.type?.name ?? "";
        }
        return String(node.type);
      };
      const trailingSiblings = perspectiveRootChildren.slice(overlayIdx + 1);
      expect(trailingSiblings.length).toBeGreaterThan(0);
      for (const sibling of trailingSiblings) {
        expect(resolveCompName(sibling)).toContain("Modal");
      }
      for (const node of sidebarTree.root.findAll((n) => typeof n.type !== "string")) {
        const flat = StyleSheet.flatten((node.props as { style?: unknown }).style as never) as
          | Record<string, unknown>
          | undefined;
        expect(flat?.zIndex).not.toBe(200);
      }

      const perspectiveMenu = sidebarTree.root.find(
        (n) => (n.props as { accessibilityRole?: string }).accessibilityRole === "menu",
      );
      const perspectiveMenuStyle = StyleSheet.flatten(
        (perspectiveMenu.props as { style?: unknown }).style as never,
      ) as Record<string, unknown>;
      expect(perspectiveMenuStyle.maxWidth).toBe(184);
      expect(perspectiveMenuStyle.minWidth).toBe(184);
      const perspectiveScroll = perspectiveMenu.find((n) => n.type === UiScrollView);
      const perspectiveScrollStyle = StyleSheet.flatten(
        (perspectiveScroll.props as { style?: unknown }).style as never,
      ) as Record<string, unknown>;
      expect(perspectiveScrollStyle.maxHeight).toBe(236);

      // Open viewOptions dropdown: single ScrollView bounded by available height, JumpPills hidden, and semantic sortDirection labels work
      await pressButtonByLabel((label) => label.startsWith("View options · "));
      assertNativeSafeTree(sidebarTree.root, `TeamCollabSidebar[viewOptions](${platform})`);
      expect(
        sidebarTree.root.findAll(
          (n) =>
            n.type === Pressable &&
            (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
              enMessages.sidebarView.locateActive,
        ),
      ).toHaveLength(0);
      const viewOptionsMenu = sidebarTree.root.find(
        (n) => (n.props as { accessibilityRole?: string }).accessibilityRole === "menu",
      );
      const viewOptionsScrolls = viewOptionsMenu.findAll((n) => n.type === UiScrollView);
      expect(viewOptionsScrolls.length).toBe(1);
      const viewOptionsScrollStyle = StyleSheet.flatten(
        (viewOptionsScrolls[0]!.props as { style?: unknown }).style as never,
      ) as Record<string, unknown>;
      expect(viewOptionsScrollStyle.maxHeight).toBe(236);
      const oldestFirstChoice = viewOptionsMenu.find(
        (n) =>
          (n.props as { accessibilityRole?: string }).accessibilityRole === "menuitem" &&
          (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
            enMessages.sidebarView.sortDirectionOldestFirst,
      );
      await act(async () => {
        (oldestFirstChoice.props as { onPress: () => void }).onPress();
      });
      expect(getSidebarPreferences().sortDirection).toBe("desc");

      // Switching sortBy to "name" renders A → Z / Z → A direction labels
      await act(async () => {
        updateSidebarPreferences({ sortBy: "name" });
      });
      await pressButtonByLabel((label) => label.startsWith("View options · "));
      const nameSortMenu = sidebarTree.root.find(
        (n) => (n.props as { accessibilityRole?: string }).accessibilityRole === "menu",
      );
      const azChoice = nameSortMenu.find(
        (n) =>
          (n.props as { accessibilityRole?: string }).accessibilityRole === "menuitem" &&
          (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
            enMessages.sidebarView.sortDirectionAZ,
      );
      expect(azChoice).toBeDefined();

      if (platform !== "web") {
        // Re-open perspective dropdown and verify pressing native backdrop dismisses it
        await pressButtonByLabel((label) =>
          label.startsWith(enMessages.sidebarView.perspectivePickerLabel),
        );
        const dismissBackdrop = sidebarTree.root.find(
          (n) => (n.props as { testID?: string }).testID === "sidebar-overlay-backdrop",
        );
        await act(async () => {
          (dismissBackdrop.props as { onPress: () => void }).onPress();
        });
        expect(
          sidebarTree.root.findAll(
            (n) => (n.props as { testID?: string }).testID === "sidebar-overlay-layer",
          ),
        ).toHaveLength(0);
      }

      // Open filter sheet: verify scroll maxHeight and flexShrink: 1 container
      await pressButtonByLabel((label) => label.startsWith(enMessages.sidebarView.moreFilters));
      assertNativeSafeTree(sidebarTree.root, `TeamCollabSidebar[filter](${platform})`);
      const scrollViews = sidebarTree.root.findAll((n) => n.type === UiScrollView);
      const filterScrollNode = scrollViews.find((node) => {
        const flat = StyleSheet.flatten((node.props as { style?: unknown }).style as never) as
          | Record<string, unknown>
          | undefined;
        return flat?.maxHeight === 196 && flat?.minHeight === 0;
      });
      expect(filterScrollNode).toBeDefined();
      const sheetContainer = sidebarTree.root.find((n) => {
        if (typeof n.type === "string") return false;
        const flat = StyleSheet.flatten((n.props as { style?: unknown }).style as never) as
          | Record<string, unknown>
          | undefined;
        return flat?.zIndex === 45;
      });
      const sheetContainerStyle = StyleSheet.flatten(
        (sheetContainer.props as { style?: unknown }).style as never,
      ) as Record<string, unknown>;
      expect(sheetContainerStyle.flexShrink).toBe(1);
      expect(sheetContainerStyle.minHeight).toBe(0);
    },
    15_000,
  );

  it("computes toolbar dropdown root-relative top with bottom clamping and null fallback", () => {
    expect(
      computeToolbarDropdownTop({
        triggerRect: { y: 120, height: 26 },
        rootRect: { y: 80, height: 500 },
        topChromeHeight: 74,
        rootHeight: 500,
      }),
    ).toBe(70);
    // Clamped to effectiveRootHeight - 64 when trigger sits near bottom
    expect(
      computeToolbarDropdownTop({
        triggerRect: { y: 450, height: 26 },
        rootRect: { y: 0, height: 500 },
        topChromeHeight: 74,
        rootHeight: 500,
      }),
    ).toBe(436);
    expect(
      computeToolbarDropdownTop({
        triggerRect: null,
        rootRect: null,
        topChromeHeight: 74,
        rootHeight: 500,
      }),
    ).toBe(78);
    expect(
      computeToolbarDropdownTop({
        triggerRect: null,
        rootRect: null,
        topChromeHeight: 0,
        rootHeight: 0,
      }),
    ).toBe(4);
  });

  it.each(["web", "ios"] as const)(
    "renders desktop row menu (including pinned rows) inside root overlay layer on %s and clears on row unmount",
    async (platform) => {
      setPlatformOs(platform);
      vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(false);
      vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({
        remove: vi.fn(),
      } as unknown as ReturnType<typeof AccessibilityInfo.addEventListener>);
      resetTeamCollabHostRegistry();
      previewHost.initShowcaseHostRegistry();
      resetSidebarPreferencesForTests();

      const pinnedWsKey = JSON.stringify(["mac-studio-01", "ws-apple-pay"]);
      updateSidebarPreferences({ pinnedKeys: [pinnedWsKey] });

      const sidebarTree = await renderAndFlush(
        <TeamCollabSidebar
          theme={previewHost.theme}
          layout={makeLayout("web", false)}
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

      // First row is in the pinned section
      const hoverableRow = sidebarTree.root.findAll(
        (n) => typeof (n.props as { onPointerEnter?: unknown }).onPointerEnter === "function",
      )[0]!;
      await act(async () => {
        (hoverableRow.props as { onPointerEnter: () => void }).onPointerEnter();
      });

      const kebabBtn = sidebarTree.root.findAll(
        (n) =>
          n.type === Pressable &&
          (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
            enMessages.sidebarRow.moreActions,
      )[0]!;
      await act(async () => {
        (kebabBtn.props as { onPress: () => void }).onPress();
      });

      const overlayLayer = sidebarTree.root.find(
        (n) =>
          n.type === View && (n.props as { testID?: string }).testID === "sidebar-overlay-layer",
      );
      const menuInOverlay = overlayLayer.find(
        (n) =>
          n.type === View &&
          (n.props as { accessibilityRole?: string }).accessibilityRole === "menu",
      );
      expect(menuInOverlay).toBeDefined();
      const backdropNodes = sidebarTree.root.findAll(
        (n) =>
          n.type === Pressable &&
          (n.props as { testID?: string }).testID === "sidebar-overlay-backdrop",
      );
      expect(backdropNodes).toHaveLength(platform === "web" ? 0 : 1);

      for (const node of sidebarTree.root.findAll((n) => typeof n.type !== "string")) {
        const flat = StyleSheet.flatten((node.props as { style?: unknown }).style as never) as
          | Record<string, unknown>
          | undefined;
        expect(flat?.zIndex).not.toBe(200);
        expect(flat?.zIndex).not.toBe(1000);
      }

      // Filtering out the open row unmounts it, resetting activeRowMenuKey and clearing overlay layer
      const searchToggle = sidebarTree.root.find(
        (n) =>
          n.type === Pressable &&
          (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
            enMessages.sidebarView.searchToggle,
      );
      await act(async () => {
        (searchToggle.props as { onPress: () => void }).onPress();
      });
      // Opening search closes menus first; re-open on a visible row then collapse its section to unmount row while open
      await act(async () => {
        updateSidebarPreferences({ pinnedKeys: [] });
      });
      const hoverRow2 = sidebarTree.root.findAll(
        (n) => typeof (n.props as { onPointerEnter?: unknown }).onPointerEnter === "function",
      )[0]!;
      await act(async () => {
        (hoverRow2.props as { onPointerEnter: () => void }).onPointerEnter();
      });
      const kebab2 = sidebarTree.root.findAll(
        (n) =>
          n.type === Pressable &&
          (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
            enMessages.sidebarRow.moreActions,
      )[0]!;
      await act(async () => {
        (kebab2.props as { onPress: () => void }).onPress();
      });
      expect(
        sidebarTree.root.findAll(
          (n) =>
            n.type === View && (n.props as { testID?: string }).testID === "sidebar-overlay-layer",
        ),
      ).toHaveLength(1);

      // Collapse all sections via toolbar button while row menu is open -> unmounts open row -> clears activeRowMenuKey & overlay
      await act(async () => {
        updateSidebarPreferences({ collapsedByDefault: true });
      });
      expect(
        sidebarTree.root.findAll(
          (n) =>
            n.type === View && (n.props as { testID?: string }).testID === "sidebar-overlay-layer",
        ),
      ).toHaveLength(0);

      resetSidebarPreferencesForTests();
    },
    15_000,
  );

  it.each(["ios", "android"] as const)(
    "renders TasksHeaderBadgeIconView and TasksHeaderPopover on %s without native-unsafe style properties",
    async (platform) => {
      setPlatformOs(platform);
      resetTeamCollabHostRegistry();
      previewHost.initShowcaseHostRegistry();
      const layout = makeLayout(platform);
      const host = { id: "mac-studio-01", label: "mac-studio-01" } as PluginHostProps["host"];

      const tasksIconZeroTree = await renderAndFlush(
        <TasksHeaderBadgeIconView
          size={16}
          color={previewHost.theme.colors.foreground}
          theme={previewHost.theme}
          badgeCount={0}
        />,
      );
      assertNativeSafeTree(tasksIconZeroTree.root, `TasksHeaderBadgeIconView[0](${platform})`);

      const tasksIconBadgeTree = await renderAndFlush(
        <TasksHeaderBadgeIconView
          size={16}
          color={previewHost.theme.colors.foreground}
          theme={previewHost.theme}
          badgeCount={5}
        />,
      );
      assertNativeSafeTree(tasksIconBadgeTree.root, `TasksHeaderBadgeIconView[5](${platform})`);

      const tasksPopoverTree = await renderAndFlush(
        <TasksHeaderPopover
          context="workspace"
          workspaceId="ws-apple-pay"
          host={host}
          layout={layout}
          theme={previewHost.theme}
          close={() => {}}
          initialInterventions={[
            {
              hostId: "mac-studio-01",
              botId: "bot-cto",
              botName: "CTO",
              threadId: "thr_1",
              threadTitle: "Approve deploy",
              status: "waiting_permission",
              pendingPermissions: 1,
              lastActivityAt: "2026-12-20T10:00:00.000Z",
            },
          ]}
          initialDriftTasks={[
            {
              hostId: "mac-studio-01",
              task: SHOWCASE_BOT_TASKS[0]!,
            },
          ]}
          skipAutoLoad
        />,
      );
      assertNativeSafeTree(tasksPopoverTree.root, `TasksHeaderPopover(${platform})`);
    },
  );

  it.each(["ios", "android"] as const)(
    "renders 4-stage first-class BotTopologyView and thread/task/handoff BotGraphDetailDrawer safely on %s with zero svg elements",
    async (platform) => {
      setPlatformOs(platform);
      resetTeamCollabHostRegistry();
      previewHost.initShowcaseHostRegistry();
      const layout = makeLayout(platform);
      const baseTopo = buildShowcaseBotTopology("mac-studio-01");
      const threadNode = {
        nodeKey: "thread:thr_native_1",
        threadId: "thr_native_1",
        botId: "release-conductor",
        agentId: "ag_native_1",
        title: "Native Thread",
        kind: "human" as const,
        triggerSource: "member" as const,
        lifecycleState: "active" as const,
        runtimeStatus: "running" as const,
        isPrimary: true,
        needsReply: false,
        waitingSince: null,
        waitingDurationMs: null,
        lastActivityAt: "2026-12-21T10:00:00.000Z",
        taskCount: 1,
        outboundCount: 1,
        foldedTaskCount: 0,
        isExpanded: true,
        relatedRootTaskIds: ["root_native_1"],
      };
      const taskNode = {
        nodeKey: "task:tsk_native_1",
        taskId: "tsk_native_1",
        rootTaskId: "root_native_1",
        threadId: "thr_native_1",
        ownerBotId: "release-conductor",
        title: "Native Task",
        status: "in_progress" as const,
        driftState: "pending_confirm" as const,
        driftReason: "subtree_finished_unconfirmed" as const,
        executorKind: "bot" as const,
        delegationDepth: 2,
        delegationDepthLimitReached: true,
        delegationRunCount: 1,
        reopenCount: 1,
        isExpanded: true,
      };
      const handoffNode = {
        nodeKey: "handoff_team:ops",
        targetKind: "team" as const,
        targetId: "ops",
        label: "Ops Team",
        activeCount: 1,
        relatedTaskIds: ["tsk_native_1"],
        relatedRootTaskIds: ["root_native_1"],
      };
      const firstClassTopo = {
        ...baseTopo,
        bots: baseTopo.bots.slice(0, 2),
        threads: [threadNode],
        tasks: [taskNode],
        handoffTargets: [handoffNode],
        edges: [
          {
            edgeKey: "handoff:active:task:tsk_native_1->handoff_team:ops",
            kind: "handoff" as const,
            layer: "active" as const,
            fromNodeKey: "task:tsk_native_1",
            toNodeKey: "handoff_team:ops",
            count: 1,
            severity: "normal" as const,
            rootTaskIds: ["root_native_1"],
            items: [
              {
                kind: "handoff" as const,
                id: "ho_n1",
                title: "Native handoff",
                status: "active",
                rootTaskId: "root_native_1",
                createdAt: "2026-12-21T10:00:00.000Z",
              },
            ],
          },
          {
            edgeKey: "delegation:history_30d:thread:thr_native_1->bot:qa-triage",
            kind: "delegation" as const,
            layer: "history_30d" as const,
            fromNodeKey: "thread:thr_native_1",
            toNodeKey: "bot:qa-triage",
            count: 2,
            severity: "normal" as const,
            rootTaskIds: [],
            items: [],
          },
        ],
        rootTaskChoices: [
          {
            rootTaskId: "root_native_1",
            title: "Native Root",
            status: "in_progress" as const,
            priority: "normal" as const,
            ownerBotId: "release-conductor",
            ownerBotName: "Release Conductor",
            totalTasks: 2,
            activeTasks: 1,
            blockedTasks: 0,
            driftAlertTasks: 0,
            pendingConfirmTasks: 1,
            subtreePendingRollupTasks: 1,
            updatedAt: "2026-12-21T10:00:00.000Z",
          },
        ],
        autoFolded: true,
        hiddenHistoryEdgeCount: 2,
      };

      const topoWideTree = await renderAndFlush(
        <BotTopologyView
          topology={firstClassTopo}
          showHistory30d={false}
          focusRootTaskId="root_native_1"
          focusRootTaskIds={["root_native_1"]}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={1280}
          theme={previewHost.theme}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      assertNativeSafeTree(topoWideTree.root, `BotTopologyView[4-stage-wide](${platform})`);
      expect(topoWideTree.root.findAll((n) => n.type === "svg")).toHaveLength(0);

      const topoNarrowTree = await renderAndFlush(
        <BotTopologyView
          topology={firstClassTopo}
          showHistory30d={false}
          focusRootTaskId="root_native_1"
          focusRootTaskIds={["root_native_1"]}
          focusNodeKey={null}
          selectedKey={null}
          containerWidth={390}
          theme={previewHost.theme}
          onSelect={() => {}}
          onClearFocus={() => {}}
        />,
      );
      assertNativeSafeTree(topoNarrowTree.root, `BotTopologyView[4-stage-narrow](${platform})`);
      expect(topoNarrowTree.root.findAll((n) => n.type === "svg")).toHaveLength(0);

      const threadDrawerTree = await renderAndFlush(
        <BotGraphDetailDrawer
          selection={{ kind: "thread", thread: threadNode }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={firstClassTopo}
          flow={null}
          wideDesktop={false}
          theme={previewHost.theme}
          layout={layout}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      assertNativeSafeTree(threadDrawerTree.root, `BotGraphDetailDrawer[thread](${platform})`);

      const taskDrawerTree = await renderAndFlush(
        <BotGraphDetailDrawer
          selection={{ kind: "topology_task", task: taskNode }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={firstClassTopo}
          flow={null}
          wideDesktop={false}
          theme={previewHost.theme}
          layout={layout}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      assertNativeSafeTree(taskDrawerTree.root, `BotGraphDetailDrawer[topology_task](${platform})`);

      const handoffDrawerTree = await renderAndFlush(
        <BotGraphDetailDrawer
          selection={{ kind: "handoff_target", target: handoffNode }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={firstClassTopo}
          flow={null}
          wideDesktop={false}
          theme={previewHost.theme}
          layout={layout}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      assertNativeSafeTree(
        handoffDrawerTree.root,
        `BotGraphDetailDrawer[handoff_target](${platform})`,
      );
    },
    15_000,
  );

  it.each(["ios", "android"] as const)(
    "renders BotTasksScreen cleanly on %s in both split and compact drilldown modes",
    async (platform) => {
      setPlatformOs(platform);
      vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(false);
      vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({
        remove: vi.fn(),
      } as unknown as ReturnType<typeof AccessibilityInfo.addEventListener>);

      resetTeamCollabHostRegistry();
      previewHost.initShowcaseHostRegistry();
      const host = { id: "mac-studio-01", label: "mac-studio-01" } as PluginHostProps["host"];

      const desktopTree = await renderAndFlush(
        <BotTasksScreen
          theme={previewHost.theme}
          layout={makeLayout(platform, false)}
          host={host}
          params={{ hostId: "mac-studio-01", actorMemberId: "alice" }}
          navigation={HOST_NAV}
        />,
      );
      assertNativeSafeTree(desktopTree.root, `BotTasksScreen[split](${platform})`);

      const compactTree = await renderAndFlush(
        <BotTasksScreen
          theme={previewHost.theme}
          layout={makeLayout(platform, true)}
          host={host}
          params={{ hostId: "mac-studio-01", actorMemberId: "alice" }}
          navigation={HOST_NAV}
        />,
      );
      assertNativeSafeTree(compactTree.root, `BotTasksScreen[drilldown-list](${platform})`);

      const firstExpandBtns = compactTree.root.findAll(
        (node) =>
          typeof node.props?.testID === "string" &&
          node.props.testID.startsWith("bot-task-expand-btn-"),
      );
      expect(firstExpandBtns.length).toBeGreaterThan(0);
      await act(async () => {
        firstExpandBtns[0]!.props.onPress();
        await Promise.resolve();
        await Promise.resolve();
      });
      assertNativeSafeTree(compactTree.root, `BotTasksScreen[drilldown-detail](${platform})`);
    },
  );

  it.each(["ios", "android"] as const)(
    "renders ProgressReportCard and ProgressReportModal on %s without native-unsafe style properties",
    async (platform) => {
      setPlatformOs(platform);
      resetTeamCollabHostRegistry();
      previewHost.initShowcaseHostRegistry();
      const layout = makeLayout(platform);
      const host = { id: "mac-studio-01", label: "mac-studio-01" } as PluginHostProps["host"];
      const originalDims = Dimensions.get("window");
      try {
        await act(async () => {
          Dimensions.set({ window: { width: 390, height: 844, scale: 2, fontScale: 1 } });
        });
        const progressNarrowTree = await renderAndFlush(
          <ProgressReportCard
            theme={previewHost.theme}
            layout={{ ...layout, compact: true }}
            host={host}
            hostId="mac-studio-01"
            actorMemberId="alice"
            agentId="ag-bot-conductor"
            timestamp={new Date(SHOWCASE_PROGRESS_REPORT_CARD_DATA.generatedAt)}
            item={{
              type: "plugin",
              kind: TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND,
              version: TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION,
              data: SHOWCASE_PROGRESS_REPORT_CARD_DATA,
            }}
          />,
        );
        assertNativeSafeTree(progressNarrowTree.root, `ProgressReportCard[narrow](${platform})`);

        await act(async () => {
          Dimensions.set({ window: { width: 1280, height: 820, scale: 2, fontScale: 1 } });
        });
        const progressWideTree = await renderAndFlush(
          <ProgressReportCard
            theme={previewHost.theme}
            layout={{ ...layout, compact: false }}
            host={host}
            hostId="mac-studio-01"
            actorMemberId="alice"
            agentId="ag-bot-conductor"
            timestamp={new Date(SHOWCASE_PROGRESS_REPORT_CARD_DATA.generatedAt)}
            item={{
              type: "plugin",
              kind: TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND,
              version: TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION,
              data: SHOWCASE_PROGRESS_REPORT_CARD_DATA,
            }}
          />,
        );
        assertNativeSafeTree(progressWideTree.root, `ProgressReportCard[wide](${platform})`);

        const progressModalTree = await renderAndFlush(
          <ProgressReportModal
            open
            onClose={() => {}}
            botId={SHOWCASE_PROGRESS_REPORT_CARD_DATA.botId}
            fileName={SHOWCASE_PROGRESS_REPORT_CARD_DATA.fileName}
            title={SHOWCASE_PROGRESS_REPORT_CARD_DATA.title}
            hostId="mac-studio-01"
            actorMemberId="alice"
            theme={previewHost.theme}
            layout={{ width: 1280 }}
          />,
        );
        assertNativeSafeTree(progressModalTree.root, `ProgressReportModal(${platform})`);
      } finally {
        await act(async () => {
          Dimensions.set({ window: originalDims });
        });
      }
    },
  );
});
