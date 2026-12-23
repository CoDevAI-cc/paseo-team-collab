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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function stripCommentsAndStrings(source: string): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;
  let mode: "code" | "line_comment" | "block_comment" | "single" | "double" | "template" = "code";
  const templateBraceDepths: number[] = [];

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (mode === "code") {
      if (ch === "/" && next === "/") {
        out.push(" ", " ");
        i += 2;
        mode = "line_comment";
      } else if (ch === "/" && next === "*") {
        out.push(" ", " ");
        i += 2;
        mode = "block_comment";
      } else if (ch === "'") {
        out.push(" ");
        i += 1;
        mode = "single";
      } else if (ch === '"') {
        out.push(" ");
        i += 1;
        mode = "double";
      } else if (ch === "`") {
        out.push(" ");
        i += 1;
        mode = "template";
      } else if (ch === "{" && templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1]! += 1;
        out.push(ch);
        i += 1;
      } else if (ch === "}" && templateBraceDepths.length > 0) {
        const top = templateBraceDepths[templateBraceDepths.length - 1]! - 1;
        if (top === 0) {
          templateBraceDepths.pop();
          out.push(" ");
          mode = "template";
        } else {
          templateBraceDepths[templateBraceDepths.length - 1] = top;
          out.push(ch);
        }
        i += 1;
      } else {
        out.push(ch);
        i += 1;
      }
    } else if (mode === "line_comment") {
      if (ch === "\n") {
        out.push("\n");
        mode = "code";
      } else {
        out.push(" ");
      }
      i += 1;
    } else if (mode === "block_comment") {
      if (ch === "*" && next === "/") {
        out.push(" ", " ");
        i += 2;
        mode = "code";
      } else {
        out.push(ch === "\n" ? "\n" : " ");
        i += 1;
      }
    } else if (mode === "single" || mode === "double") {
      const quote = mode === "single" ? "'" : '"';
      if (ch === "\\" && next !== undefined) {
        out.push(" ", next === "\n" ? "\n" : " ");
        i += 2;
      } else if (ch === quote) {
        out.push(" ");
        i += 1;
        mode = "code";
      } else {
        out.push(ch === "\n" ? "\n" : " ");
        i += 1;
      }
    } else {
      // template text mode
      if (ch === "\\" && next !== undefined) {
        out.push(" ", next === "\n" ? "\n" : " ");
        i += 2;
      } else if (ch === "`") {
        out.push(" ");
        i += 1;
        mode = "code";
      } else if (ch === "$" && next === "{") {
        templateBraceDepths.push(1);
        out.push(" ", " ");
        i += 2;
        mode = "code";
      } else {
        out.push(ch === "\n" ? "\n" : " ");
        i += 1;
      }
    }
  }

  return out.join("");
}

function findMatchingDelimiter(
  source: string,
  openIndex: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 0;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractForHeaders(cleaned: string): Array<{ start: number; header: string }> {
  const headers: Array<{ start: number; header: string }> = [];
  const len = cleaned.length;
  let i = 0;

  while (i < len) {
    if (
      cleaned.startsWith("for", i) &&
      !isIdentChar(cleaned[i - 1]) &&
      !isIdentChar(cleaned[i + 3])
    ) {
      let prev = i - 1;
      while (prev >= 0 && /\s/.test(cleaned[prev]!)) prev -= 1;
      if (prev >= 0 && cleaned[prev] === ".") {
        i += 3;
        continue;
      }

      let j = i + 3;
      while (j < len && /\s/.test(cleaned[j]!)) j += 1;
      if (cleaned.startsWith("await", j) && !isIdentChar(cleaned[j + 5])) {
        j += 5;
        while (j < len && /\s/.test(cleaned[j]!)) j += 1;
      }
      if (cleaned[j] === "(") {
        const closeIndex = findMatchingDelimiter(cleaned, j, "(", ")");
        if (closeIndex !== -1) {
          headers.push({ start: i, header: cleaned.slice(j + 1, closeIndex) });
          i = closeIndex + 1;
          continue;
        }
      }
    }
    i += 1;
  }

  return headers;
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let start = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}" && braceDepth > 0) {
      braceDepth -= 1;
    } else if (ch === delimiter && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function unwrapOuterParens(expr: string): string {
  let current = expr.trim();
  while (current.startsWith("(") && current.endsWith(")")) {
    const closeIndex = findMatchingDelimiter(current, 0, "(", ")");
    if (closeIndex !== current.length - 1) break;
    current = current.slice(1, -1).trim();
  }
  return current;
}

function skipWhitespace(source: string, index: number): number {
  let i = index;
  while (i < source.length && /\s/.test(source[i]!)) i += 1;
  return i;
}

function extractOfInRhs(header: string): string | null {
  const trimmed = header.trim();
  let i = 0;

  for (const kw of ["const", "let", "var"]) {
    if (trimmed.startsWith(kw, i)) {
      const after = trimmed[i + kw.length];
      if (after !== undefined && (/[\s{[]/.test(after) || !isIdentChar(after))) {
        i = skipWhitespace(trimmed, i + kw.length);
        break;
      }
    }
  }

  if (i >= trimmed.length) return null;

  if (trimmed[i] === "{" || trimmed[i] === "[") {
    const open = trimmed[i]!;
    const close = open === "{" ? "}" : "]";
    const end = findMatchingDelimiter(trimmed, i, open, close);
    if (end === -1) return null;
    i = end + 1;
  } else {
    if (!isIdentChar(trimmed[i])) return null;
    while (i < trimmed.length && isIdentChar(trimmed[i])) i += 1;
    while (i < trimmed.length) {
      const nextIdx = skipWhitespace(trimmed, i);
      if (trimmed[nextIdx] === ".") {
        i = skipWhitespace(trimmed, nextIdx + 1);
        if (!isIdentChar(trimmed[i])) return null;
        while (i < trimmed.length && isIdentChar(trimmed[i])) i += 1;
      } else if (trimmed[nextIdx] === "[") {
        const end = findMatchingDelimiter(trimmed, nextIdx, "[", "]");
        if (end === -1) return null;
        i = end + 1;
      } else {
        break;
      }
    }
  }

  i = skipWhitespace(trimmed, i);
  if (trimmed.startsWith("of", i) && !isIdentChar(trimmed[i + 2])) {
    const rhs = trimmed.slice(i + 2).trim();
    return rhs.length > 0 ? rhs : null;
  }
  if (trimmed.startsWith("in", i) && !isIdentChar(trimmed[i + 2])) {
    const rhs = trimmed.slice(i + 2).trim();
    return rhs.length > 0 ? rhs : null;
  }
  return null;
}

function splitTopLevelBinaryOps(expr: string): string[] {
  const parts: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let start = 0;

  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}" && braceDepth > 0) {
      braceDepth -= 1;
    } else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      const pair = expr.slice(i, i + 2);
      if (pair === "??" || pair === "||") {
        parts.push(expr.slice(start, i));
        start = i + 2;
        i += 1;
      }
    }
  }
  parts.push(expr.slice(start));
  return parts;
}

function stripTopLevelAsCast(expr: string): string {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}" && braceDepth > 0) {
      braceDepth -= 1;
    } else if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      expr.startsWith("as", i) &&
      i > 0 &&
      /\s/.test(expr[i - 1]!) &&
      i + 2 < expr.length &&
      /\s/.test(expr[i + 2]!)
    ) {
      return expr.slice(0, i).trim();
    }
  }
  return expr;
}

function isCollectionIterationTarget(rawRhs: string, collectionExpr: string): boolean {
  const rhs = stripTopLevelAsCast(unwrapOuterParens(rawRhs));
  if (rhs.length === 0) return false;

  const fallbackParts = splitTopLevelBinaryOps(rhs);
  if (fallbackParts.length > 1) {
    return fallbackParts.some((part) => isCollectionIterationTarget(part, collectionExpr));
  }

  const escaped = escapeRegExp(collectionExpr);
  const directPattern = new RegExp(
    `^${escaped}(?:\\s*!)?(?:\\s*\\??\\.\\s*(?:values|entries|keys)\\s*\\(\\s*\\))?$`,
  );
  if (directPattern.test(rhs)) return true;

  if (rhs.startsWith("[") && rhs.endsWith("]")) {
    const closeBracket = findMatchingDelimiter(rhs, 0, "[", "]");
    if (closeBracket === rhs.length - 1) {
      const inner = rhs.slice(1, -1).trim();
      if (inner.startsWith("...")) {
        return isCollectionIterationTarget(inner.slice(3), collectionExpr);
      }
    }
  }

  const arrayFromMatch = /^Array\s*\.\s*from\s*\(/.exec(rhs);
  if (arrayFromMatch) {
    const openIdx = rhs.indexOf("(", arrayFromMatch[0].length - 1);
    const closeIdx = findMatchingDelimiter(rhs, openIdx, "(", ")");
    if (closeIdx === rhs.length - 1) {
      const arg0 = splitTopLevel(rhs.slice(openIdx + 1, closeIdx), ",")[0] ?? "";
      return isCollectionIterationTarget(arg0, collectionExpr);
    }
  }

  const objectMethodMatch = /^Object\s*\.\s*[A-Za-z_$][\w$]*\s*\(/.exec(rhs);
  if (objectMethodMatch) {
    const openIdx = rhs.indexOf("(", objectMethodMatch[0].length - 1);
    const closeIdx = findMatchingDelimiter(rhs, openIdx, "(", ")");
    if (closeIdx === rhs.length - 1) {
      const arg0 = splitTopLevel(rhs.slice(openIdx + 1, closeIdx), ",")[0] ?? "";
      return isCollectionIterationTarget(arg0, collectionExpr);
    }
  }

  return false;
}

function expectNoForLoopOver(block: string, collectionExpr: string): void {
  const cleaned = stripCommentsAndStrings(block);
  const escaped = escapeRegExp(collectionExpr);

  const aliasDeclPattern = new RegExp(
    `\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=;]+)?=\\s*${escaped}(?:\\s*!)?\\s*\\??\\.\\s*(?:length|size)(?![A-Za-z0-9_$])`,
    "g",
  );
  const lengthAliases: Array<{ name: string; index: number; pattern: RegExp }> = [];
  for (const match of cleaned.matchAll(aliasDeclPattern)) {
    const name = match[1]!;
    lengthAliases.push({
      name,
      index: match.index ?? 0,
      pattern: new RegExp(`(?<![A-Za-z0-9_$.])${escapeRegExp(name)}(?![A-Za-z0-9_$])`),
    });
  }

  const directLengthOrSize = new RegExp(
    `(?<![A-Za-z0-9_$.])${escaped}(?:\\s*!)?\\s*\\??\\.\\s*(?:length|size)(?![A-Za-z0-9_$])`,
  );

  const violations: string[] = [];
  for (const { start, header } of extractForHeaders(cleaned)) {
    const clauses = splitTopLevel(header, ";");
    if (clauses.length === 1) {
      const rhs = extractOfInRhs(header);
      if (rhs !== null && isCollectionIterationTarget(rhs, collectionExpr)) {
        violations.push(`for (${header.trim()}) [over ${collectionExpr}]`);
      }
    } else if (clauses.length === 3) {
      const initClause = clauses[0]!;
      const condClause = clauses[1]!;
      if (directLengthOrSize.test(initClause) || directLengthOrSize.test(condClause)) {
        violations.push(`for (${header.trim()}) [length/size of ${collectionExpr}]`);
      } else {
        const matchedAlias = lengthAliases.find(
          (alias) =>
            alias.index < start &&
            (alias.pattern.test(initClause) || alias.pattern.test(condClause)),
        );
        if (matchedAlias) {
          violations.push(
            `for (${header.trim()}) [aliased length/size '${matchedAlias.name}' of ${collectionExpr}]`,
          );
        }
      }
    }
  }

  expect(violations).toEqual([]);
}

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
    const start = sourceText.indexOf('<SettingsRow key="empty-roster"');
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

describe("expectNoForLoopOver Hermes loop guard", () => {
  it.each([
    ["for-of with const", "for (const x of items) {}"],
    ["for-of with let", "for (let x of items) {}"],
    ["for-of with var", "for (var x of items) {}"],
    ["for-of with omitted declaration", "for (x of items) {}"],
    ["for-await-of with const", "for await (const x of items) {}"],
    ["for-await-of with omitted decl and .values()", "for await (x of items.values()) {}"],
    ["for-in with const", "for (const k in items) {}"],
    ["for-in with omitted declaration", "for (k in items) {}"],
    ["for-of with object destructuring", "for (const { id } of items) {}"],
    ["for-of with array destructuring and .entries()", "for (const [i, x] of items.entries()) {}"],
    [
      "for-of with nested destructuring and parens",
      "for (const [a, { b = fn(1, 2) }] of items) {}",
    ],
    ["for-of with .values()", "for (const x of items.values()) {}"],
    ["for-of with .keys()", "for (const k of items.keys()) {}"],
    ["for-of with Array.from()", "for (const x of Array.from(items)) {}"],
    ["for-of with Array.from(.values())", "for (const x of Array.from(items.values())) {}"],
    ["for-of with Object.keys()", "for (const k of Object.keys(items)) {}"],
    ["for-of with Object.values()", "for (const v of Object.values(items)) {}"],
    ["for-of with Object.entries()", "for (const [k, v] of Object.entries(items)) {}"],
    ["for-of with spread array", "for (const x of [...items]) {}"],
    ["C-style length in cond", "for (let i = 0; i < items.length; i++) {}"],
    ["C-style size in cond", "for (let i = 0; i < items.size; i++) {}"],
    ["C-style nested parens in cond", "for (let i = 0; i < Math.min(items.length, 5); i++) {}"],
    ["C-style external index in cond", "for (i = 0; i < items.length; i++) {}"],
    ["C-style empty init length in cond", "for (; i < items.length; i++) {}"],
    ["C-style cached length in init", "for (let i = 0, n = items.length; i < n; i++) {}"],
    ["C-style cached size in init", "for (let i = 0, n = items.size; i < n; i++) {}"],
    ["C-style reverse length in init", "for (let i = items.length - 1; i >= 0; i--) {}"],
    ["C-style external index reverse in init", "for (i = items.length - 1; i >= 0; i--) {}"],
    [
      "C-style nested parens length in init",
      "for (let i = Math.min(items.length, 5) - 1; i >= 0; i--) {}",
    ],
    [
      "pre-cached const length alias",
      "const len = items.length;\nfor (let i = 0; i < len; i++) {}",
    ],
    [
      "pre-cached let size alias",
      "let count = items.size;\nfor (let i = count - 1; i >= 0; i--) {}",
    ],
    [
      "pre-cached var length alias with nested parens",
      "var total = items.length;\nfor (let i = 0; i < Math.min(total, 10); i++) {}",
    ],
    [
      "pre-cached typed length alias",
      "const n: number = items.length;\nfor (let i = 0; i < n; i++) {}",
    ],
  ])("rejects forbidden loop form: %s", (_label, code) => {
    expect(() => expectNoForLoopOver(code, "items")).toThrow();
  });

  it.each([
    ["for-of dotted expression", "for (const p of item.servicePorts) {}"],
    ["Array.from dotted expression", "for (const p of Array.from(item.servicePorts)) {}"],
    ["C-style length dotted expression", "for (let i = 0; i < item.servicePorts.length; i++) {}"],
  ])("rejects forbidden dotted collection form: %s", (_label, code) => {
    expect(() => expectNoForLoopOver(code, "item.servicePorts")).toThrow();
  });

  it.each([
    ["forEach callback", "items.forEach((item) => { onPress(item); });"],
    ["map callback", "const nodes = items.map((item) => render(item));"],
    ["line comment", "// for (const x of items) {}\nitems.forEach(fn);"],
    ["block comment", "/* for (let i = 0; i < items.length; i++) {} */"],
    [
      "commented pre-cached length alias",
      "// const len = items.length;\nfor (let i = 0; i < len; i++) {}",
    ],
    ["single-quoted string", "const msg = 'for (const x of items) {}';"],
    ["double-quoted string", 'const msg = "for (let i = 0; i < items.length; i++) {}";'],
    ["template literal with interpolation", "const msg = `for (${items.length}) of items`;"],
    ["other collection for-of", "for (const x of otherItems) {}"],
    ["prefix-overlapping collection name", "for (const x of itemsExtra) {}"],
    ["property access with same name", "for (const x of other.items) {}"],
    ["other collection length", "for (let i = 0; i < otherItems.length; i++) {}"],
    ["other dotted collection length", "for (let i = 0; i < other.items.length; i++) {}"],
    ["Array.from other collection", "for (const x of Array.from(otherItems)) {}"],
    ["Object.keys other collection", "for (const k of Object.keys(otherItems)) {}"],
    [
      "pre-cached length of other collection",
      "const len = otherItems.length;\nfor (let i = 0; i < len; i++) {}",
    ],
    [
      "property access matching alias name",
      "const len = items.length;\nfor (let i = 0; i < other.len; i++) {}",
    ],
    ["alias declared after loop", "for (let i = 0; i < len; i++) {}\nconst len = items.length;"],
    ["method call named for", "builder.for(items);"],
  ])("allows safe or unrelated code: %s", (_label, code) => {
    expect(() => expectNoForLoopOver(code, "items")).not.toThrow();
  });
});
