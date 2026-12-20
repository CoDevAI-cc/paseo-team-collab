import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { AccessibilityInfo, Platform, Pressable, Switch } from "react-native";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer from "react-test-renderer";
import ts from "typescript";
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

function collectBindingNames(pattern: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(pattern)) {
    out.add(pattern.text);
    return;
  }
  for (const el of pattern.elements) {
    if (ts.isBindingElement(el)) {
      collectBindingNames(el.name, out);
    }
  }
}

function collectLoopLexicalBindings(
  loop: ts.ForStatement | ts.ForOfStatement | ts.ForInStatement,
): Set<string> {
  const bindings = new Set<string>();

  const collectDeclList = (list: ts.VariableDeclarationList) => {
    const isBlockScoped =
      (list.flags & ts.NodeFlags.Let) !== 0 || (list.flags & ts.NodeFlags.Const) !== 0;
    if (!isBlockScoped) {
      return;
    }
    for (const decl of list.declarations) {
      collectBindingNames(decl.name, bindings);
    }
  };

  if (loop.initializer && ts.isVariableDeclarationList(loop.initializer)) {
    collectDeclList(loop.initializer);
  }

  const walkBody = (node: ts.Node) => {
    if (
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node)
    ) {
      return;
    }
    if (ts.isVariableDeclarationList(node)) {
      collectDeclList(node);
    }
    ts.forEachChild(node, walkBody);
  };
  walkBody(loop.statement);

  return bindings;
}

function collectDirectBlockBindings(node: ts.Block): Set<string> {
  const bindings = new Set<string>();
  for (const stmt of node.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        collectBindingNames(decl.name, bindings);
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      bindings.add(stmt.name.text);
    }
  }
  return bindings;
}

function isPropertyAccessRightName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isShorthandPropertyAssignment(parent)) return false;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
  if (ts.isParameter(parent) && parent.name === node) return true;
  if (ts.isVariableDeclaration(parent) && parent.name === node) return true;
  if (ts.isJsxAttribute(parent) && parent.name === node) return true;
  if (ts.isTypeReferenceNode(parent)) return true;
  if (ts.isPropertySignature(parent) && parent.name === node) return true;
  return false;
}

function findJsxLoopClosureViolations(relPath: string): string[] {
  const fullPath = path.join(repoRoot, relPath);
  const sourceText = readFileSync(fullPath, "utf8");
  const sourceFile = ts.createSourceFile(
    fullPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const violations: string[] = [];

  const checkClosure = (
    fn: ts.ArrowFunction | ts.FunctionExpression,
    attrName: string,
    loopBindings: Set<string>,
  ) => {
    const scanNode = (node: ts.Node, shadowed: Set<string>) => {
      let nextShadowed = shadowed;
      if (
        ts.isArrowFunction(node) ||
        ts.isFunctionExpression(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node)
      ) {
        nextShadowed = new Set(shadowed);
        if (ts.isFunctionExpression(node) && node.name) {
          nextShadowed.add(node.name.text);
        }
        for (const param of node.parameters) {
          collectBindingNames(param.name, nextShadowed);
        }
        if (node.body && ts.isBlock(node.body)) {
          for (const local of collectDirectBlockBindings(node.body)) {
            nextShadowed.add(local);
          }
        }
      } else if (ts.isBlock(node)) {
        nextShadowed = new Set(shadowed);
        for (const local of collectDirectBlockBindings(node)) {
          nextShadowed.add(local);
        }
      }

      if (ts.isIdentifier(node)) {
        if (
          loopBindings.has(node.text) &&
          !nextShadowed.has(node.text) &&
          !isPropertyAccessRightName(node)
        ) {
          const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          violations.push(
            `${relPath}:${line + 1} (${attrName} captures loop binding "${node.text}")`,
          );
        }
        return;
      }

      ts.forEachChild(node, (child) => scanNode(child, nextShadowed));
    };

    const initialShadowed = new Set<string>();
    for (const param of fn.parameters) {
      collectBindingNames(param.name, initialShadowed);
    }
    if (ts.isBlock(fn.body)) {
      for (const local of collectDirectBlockBindings(fn.body)) {
        initialShadowed.add(local);
      }
    }
    scanNode(fn.body, initialShadowed);
  };

  const inspectLoop = (loop: ts.ForStatement | ts.ForOfStatement | ts.ForInStatement) => {
    const loopBindings = collectLoopLexicalBindings(loop);
    if (loopBindings.size === 0) {
      return;
    }

    const scanJsx = (node: ts.Node) => {
      if (
        node !== loop &&
        (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node))
      ) {
        return;
      }
      if (
        ts.isJsxAttribute(node) &&
        node.initializer &&
        ts.isJsxExpression(node.initializer) &&
        node.initializer.expression
      ) {
        const attrName = node.name.getText(sourceFile);
        const findCallbacks = (expr: ts.Node) => {
          if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
            checkClosure(expr, attrName, loopBindings);
            return;
          }
          ts.forEachChild(expr, findCallbacks);
        };
        findCallbacks(node.initializer.expression);
        return;
      }
      ts.forEachChild(node, scanJsx);
    };
    scanJsx(loop.statement);
  };

  const visit = (node: ts.Node) => {
    if (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      inspectLoop(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return violations;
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

  it("avoids JSX callbacks capturing for-loop lexical bindings in client/sidebar-view.tsx (Hermes safety)", () => {
    const violations = findJsxLoopClosureViolations("client/sidebar-view.tsx");
    expect(violations).toEqual([]);
  });
});
