import type React from "react";
import {
  Image,
  Platform,
  Pressable,
  ScrollView as RNScrollView,
  StyleSheet,
  Switch,
} from "react-native";
import type { ReactTestInstance } from "react-test-renderer";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import {
  SYSTEM_BOT_DEFAULT_NAME,
  SYSTEM_BOT_MEMBER_ID,
  type BotRuntimeSummary,
} from "../../shared/contracts.js";
import type * as previewHost from "../../preview/host.js";

type PreviewHostModule = typeof previewHost;

export interface PlatformAndWindowSnapshot {
  platformOs: typeof Platform.OS;
  hasWindow: boolean;
  windowValue: unknown;
}

export function capturePlatformAndWindow(): PlatformAndWindowSnapshot {
  return {
    platformOs: Platform.OS,
    hasWindow: "window" in globalThis,
    windowValue: (globalThis as { window?: unknown }).window,
  };
}

export function setPlatformOs(os: typeof Platform.OS): void {
  Object.defineProperty(Platform, "OS", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: os,
  });
}

export function restorePlatformAndWindow(snap: PlatformAndWindowSnapshot): void {
  setPlatformOs(snap.platformOs);
  if (snap.hasWindow) {
    (globalThis as { window?: unknown }).window = snap.windowValue;
  } else {
    delete (globalThis as { window?: unknown }).window;
  }
}

const WEB_ONLY_STYLE_KEYS = new Set([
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
]);

function parentHasStyleKey(parent: ReactTestInstance | null, key: string): boolean {
  if (!parent) return false;
  const raw = (parent.props as { style?: unknown } | undefined)?.style;
  if (!raw || typeof raw === "function") return false;
  const flat = StyleSheet.flatten(raw as never) as Record<string, unknown> | undefined;
  return Boolean(flat && key in flat && flat[key] !== undefined);
}

function getIgnoredRnwInternalKeys(node: ReactTestInstance): ReadonlySet<string> {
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
  const imageAncestor = findAncestorByType(Image);
  if (imageAncestor && !parentHasStyleKey(imageAncestor, "boxShadow")) {
    ignored.add("boxShadow");
  }
  const scrollAncestor = findAncestorByType(RNScrollView);
  if (scrollAncestor) {
    if (!parentHasStyleKey(scrollAncestor, "overflowX")) ignored.add("overflowX");
    if (!parentHasStyleKey(scrollAncestor, "overflowY")) ignored.add("overflowY");
  }
  return ignored;
}

export function collectNativeViolations(root: ReactTestInstance): string[] {
  const issues: string[] = [];
  const visit = (node: ReactTestInstance, pathLabel: string) => {
    const styleProp = node.props?.style;
    if (styleProp !== undefined) {
      const ignored = getIgnoredRnwInternalKeys(node);
      const flat = StyleSheet.flatten(styleProp) as Record<string, unknown> | undefined;
      if (flat && typeof flat === "object") {
        if ("zIndex" in flat && flat.zIndex !== undefined && typeof flat.zIndex !== "number") {
          issues.push(`${pathLabel}: invalid zIndex=${String(flat.zIndex)}`);
        }
        if (flat.position === "sticky" || flat.position === "fixed") {
          issues.push(`${pathLabel}: invalid position=${String(flat.position)}`);
        }
        for (const key of Object.keys(flat)) {
          if (WEB_ONLY_STYLE_KEYS.has(key) && !ignored.has(key) && flat[key] !== undefined) {
            issues.push(`${pathLabel}: web-only style ${key}`);
          }
        }
      }
    }
    for (let i = 0; i < node.children.length; i += 1) {
      const child = node.children[i];
      if (child && typeof child !== "string") {
        visit(child, `${pathLabel}>${String(child.type)}`);
      }
    }
  };
  visit(root, "root");
  return issues;
}

export function findAllByA11yLabel(root: ReactTestInstance, label: string): ReactTestInstance[] {
  return root.findAll(
    (n) => n.props?.accessibilityLabel === label && n.parent?.props?.accessibilityLabel !== label,
  );
}

export function findByA11yLabel(root: ReactTestInstance, label: string): ReactTestInstance {
  const matches = findAllByA11yLabel(root, label);
  if (matches.length !== 1) {
    throw new Error(
      `Expected 1 instance with accessibilityLabel="${label}", got ${matches.length}`,
    );
  }
  return matches[0]!;
}

export function findAllByTestIdUnique(
  root: ReactTestInstance,
  testId: string,
): ReactTestInstance[] {
  return root.findAll((n) => n.props?.testID === testId && n.parent?.props?.testID !== testId);
}

export function findByTestIdUnique(root: ReactTestInstance, testId: string): ReactTestInstance {
  const matches = findAllByTestIdUnique(root, testId);
  if (matches.length !== 1) {
    throw new Error(`Expected 1 instance with testID="${testId}", got ${matches.length}`);
  }
  return matches[0]!;
}

export function collectTextContent(root: ReactTestInstance): string[] {
  const out: string[] = [];
  const walk = (node: ReactTestInstance | string) => {
    if (typeof node === "string") {
      out.push(node);
      return;
    }
    for (const child of node.children) {
      walk(child);
    }
  };
  walk(root);
  return out;
}

export const TEST_BOT_THEME: PluginHostProps["theme"] = {
  isDark: true,
  colors: {
    surface0: "#111318",
    surface1: "#191c24",
    surface2: "#242934",
    border: "#2f3644",
    foreground: "#eef1f6",
    foregroundMuted: "#98a2b3",
    accent: "#5e6ad2",
    statusSuccess: "#3fb950",
    statusWarning: "#d29922",
    statusDanger: "#f85149",
  },
} as unknown as PluginHostProps["theme"];

export const SAMPLE_BOT_SUMMARY: BotRuntimeSummary = {
  bot: {
    id: "conductor-1",
    name: "Release Conductor",
    shortName: "Conductor",
    templateId: "conductor",
    avatar: { kind: "preset", presetId: "conductor", color: "indigo" },
    scope: "team",
    ownerMemberId: "jerry",
    teamSlug: "core",
    maintainerMemberIds: [],
    primaryAgentId: "ag_bot_1",
    memoryPolicy: {
      mode: "hybrid",
      externalMcpIds: ["mem0"],
      autoExtractMemory: false,
      coreMemoryMaxBytes: 8192,
    },
    mcpBindings: [{ templateId: "mem0", enabled: true }],
    enabledHostSkillIds: [],
    enabledBuiltinToolGroups: ["orchestration"],
    webhooks: [],
    schedules: [],
    eventSubscriptions: [],
    guardrails: {
      dailyBudgetUsd: 5,
      maxAutoRunsPerHour: 12,
      eventCooldownSec: 120,
      writePolicy: "confirm",
      allowedProjectKeys: [],
      pausedByGuardrail: false,
      taskReconcileGraceMinutes: 10,
      unattendedChildModeGuard: "coerce",
    },
    planGateEnabled: true,
    hidden: false,
    quickActions: [],
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
  },
  hostId: "m4",
  avatarDataUri: null,
  status: "running",
  unreadCount: 2,
  activeThreadCount: 1,
  threads: [
    {
      threadId: "thr_1",
      botId: "conductor-1",
      agentId: "ag_bot_1",
      title: "Release Conductor · Team",
      isPrimary: true,
      createdByMemberId: "jerry",
      createdAt: "2026-12-15T00:00:00.000Z",
      lastActivityAt: "2026-12-15T00:00:00.000Z",
    },
  ],
  canEdit: true,
};

export function createSampleBotSummary(overrides?: Partial<BotRuntimeSummary>): BotRuntimeSummary {
  const base = structuredClone(SAMPLE_BOT_SUMMARY);
  return overrides ? { ...base, ...overrides } : base;
}

export function createSampleSystemBotSummary(): BotRuntimeSummary {
  const base = structuredClone(SAMPLE_BOT_SUMMARY);
  return {
    ...base,
    bot: {
      ...base.bot,
      id: "system-bot",
      name: SYSTEM_BOT_DEFAULT_NAME,
      shortName: undefined,
      scope: "personal",
      ownerMemberId: SYSTEM_BOT_MEMBER_ID,
      templateId: "custom",
    },
  };
}

export function createDefaultComposerMock() {
  return {
    context: "agent" as "agent" | "draft" | "new-workspace",
    prompt: "",
    agent: {
      id: "ag_1",
      metadata: {} as Record<string, unknown>,
    },
    setMetadata: async (_patch: Record<string, unknown>) => {},
    insertText: (_text: string) => {},
    focus: async () => {},
  };
}

export function createBotUiClientMock(options: {
  hostModuleBox: { current: PreviewHostModule | null };
  composerMockBox?: { current: ReturnType<typeof createDefaultComposerMock> };
  hostsOverrideBox?: { current: ReadonlyArray<{ serverId: string; label: string }> | null };
}) {
  return {
    defineTranslations: <T>(config: T) => config,
    getPaseoClient: (hostId?: string) =>
      options.hostModuleBox.current?.getPaseoClient(hostId) ?? null,
    useComposer: () => options.composerMockBox?.current ?? createDefaultComposerMock(),
    useComposers: () => (options.composerMockBox?.current ? [options.composerMockBox.current] : []),
    useHosts: () => {
      const baseHosts = options.hostModuleBox.current?.useHosts() ?? [];
      return options.hostsOverrideBox?.current ?? baseHosts;
    },
    useSettings: (definition: Parameters<PreviewHostModule["useSettings"]>[0]) =>
      options.hostModuleBox.current!.useSettings(definition),
    useTranslation: () => ({
      t: (key: string) => key,
      locale: "en",
    }),
  };
}

export function createBotUiComponentsMock(
  ReactMod: typeof React,
  RnMod: typeof import("react-native"),
  toastMocks: {
    show: (...args: unknown[]) => unknown;
    success: (...args: unknown[]) => unknown;
    error: (...args: unknown[]) => unknown;
    info: (...args: unknown[]) => unknown;
  },
) {
  return {
    Icon: ({ name, icon }: { name?: string; icon?: string | { svg?: string } }) =>
      ReactMod.createElement(RnMod.View, {
        accessibilityLabel: `icon:${typeof icon === "string" ? icon : (name ?? "svg")}`,
      }),
    Loading: () => ReactMod.createElement(RnMod.View, { testID: "loading" }),
    Modal: Object.assign(
      ({ open, children }: { open?: boolean; children?: React.ReactNode }) =>
        open ? ReactMod.createElement(RnMod.View, { testID: "modal" }, children) : null,
      {
        Content: ({ children }: { children?: React.ReactNode }) =>
          ReactMod.createElement(RnMod.View, null, children),
      },
    ),
    ScrollView: ({ children, ...rest }: { children?: React.ReactNode }) =>
      ReactMod.createElement(RnMod.View, rest, children),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    useToast: () => toastMocks,
    AgentChat: ({ agentId }: { agentId: string }) =>
      ReactMod.createElement(RnMod.View, { testID: `agent-chat:${agentId}` }),
  };
}
