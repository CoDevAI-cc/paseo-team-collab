import React, { act } from "react";
import TestRenderer from "react-test-renderer";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireRemoteStoreConsumer,
  aggregateWorkspaceAgents,
  buildSidebarWorkspaceItem,
  buildTriageSummaryByWorkspaceKey,
  configureRemoteWorkspacesForTests,
  deriveFallbackGuardState,
  dismissMergedPrPrompt,
  extractActorScopedHostBotMaps,
  getRemoteWorkspacesDebugSnapshotForTests,
  reconcileModuleMergedPrPrompts,
  reconcileWorkspaceTriageSummary,
  releaseRemoteStoreConsumer,
  resetRemoteWorkspacesForTests,
  resolveEffectiveWorkspaceColor,
  resolveEffectiveWorkspaceIcon,
  resolveEffectiveWorkspaceNote,
  saveCrossHostSavedViews,
  saveCrossHostWorkspaceAppearance,
  saveCrossHostWorkspaceNote,
  sidebarWorkspaceItemsEqual,
  syncWatchedHostIds,
  usePeriodicHostSnapshotRefresh,
  WORKSPACE_LIST_PAGE_LIMIT,
  type RemoteWorkspaceHostClient,
  type RemoteWorkspaceListPage,
  type RemoteWorkspaceSubscribedListPage,
  type RemoteWorkspaceSubscriptionObserver,
} from "../client/remote-workspaces.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { fetchFederatedTriageSnapshot } from "../client/federated-observability.js";
import { makeWorkspaceKey } from "../shared/sidebar-model.js";
import { classifyBatchArchiveCandidate } from "../shared/batch-archive.js";
import {
  dismissActiveFloatingDetailCard,
  showFloatingDetailCard,
  type FloatingDetailCardColors,
} from "../client/web.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_DISPATCHED_BOT_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  type SavedSidebarView,
  type SidebarFacetFilters,
  type TeamCollabPolicies,
} from "../shared/contracts.js";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const clientDir = path.join(pluginRoot, "client");

type WorkspaceEntry = RemoteWorkspaceListPage["entries"][number];

function makeWorkspaceEntry(id: string, overrides: Partial<WorkspaceEntry> = {}): WorkspaceEntry {
  return {
    id,
    projectId: "proj_main",
    projectDisplayName: "Paseo",
    projectRootPath: "/repo/paseo",
    workspaceDirectory: `/repo/paseo/.worktrees/${id}`,
    projectKind: "git",
    workspaceKind: "worktree",
    name: `Title ${id}`,
    title: `Title ${id}`,
    archivingAt: null,
    status: "done",
    statusEnteredAt: null,
    activityAt: "2026-11-27T12:00:00.000Z",
    scripts: [],
    gitRuntime: null,
    githubRuntime: null,
    ...overrides,
  };
}

function unwrapParenthesized(node: ts.Node): ts.Node {
  let current = node;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function findNestedTernaryLines(sourceText: string, filePath: string): number[] {
  const kind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, kind);
  const lines: number[] = [];

  function visit(node: ts.Node): void {
    if (ts.isConditionalExpression(node)) {
      for (const branch of [node.condition, node.whenTrue, node.whenFalse]) {
        const inner = unwrapParenthesized(branch);
        if (ts.isConditionalExpression(inner)) {
          const { line } = sourceFile.getLineAndCharacterOfPosition(inner.getStart(sourceFile));
          lines.push(line + 1);
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return lines;
}

function findMaxNestedPressableDepth(source: string): number {
  let idx = 0;
  let depth = 0;
  let maxDepth = 0;

  while (idx < source.length) {
    const nextClose = source.indexOf("</Pressable>", idx);
    const nextOpen = source.indexOf("<Pressable", idx);
    if (nextOpen === -1 && nextClose === -1) {
      break;
    }

    if (nextClose !== -1 && (nextOpen === -1 || nextClose < nextOpen)) {
      depth = Math.max(0, depth - 1);
      idx = nextClose + "</Pressable>".length;
      continue;
    }

    const afterName = source[nextOpen + "<Pressable".length];
    if (afterName && /[A-Za-z0-9_]/.test(afterName)) {
      idx = nextOpen + "<Pressable".length;
      continue;
    }

    let cursor = nextOpen + "<Pressable".length;
    let braceDepth = 0;
    while (cursor < source.length) {
      const ch = source[cursor];
      if (ch === "{") {
        braceDepth += 1;
      } else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
      } else if (ch === ">" && braceDepth === 0) {
        break;
      }
      cursor += 1;
    }

    const selfClosing = source[cursor - 1] === "/";
    if (!selfClosing) {
      depth += 1;
      if (depth > maxDepth) {
        maxDepth = depth;
      }
    }
    idx = cursor + 1;
  }

  return maxDepth;
}

const TEST_CARD_COLORS: FloatingDetailCardColors = {
  surface1: "#18181b",
  surface2: "#27272a",
  border: "#3f3f46",
  foreground: "#fafafa",
  foregroundMuted: "#a1a1aa",
};

interface FakeDomElement {
  tag: string;
  style: Record<string, string>;
  textContent: string | null;
  attributes: Map<string, string>;
  children: FakeDomElement[];
  parent: FakeDomElement | null;
  listeners: Map<string, Set<(event?: unknown) => void>>;
  appendChild(child: FakeDomElement): void;
  remove(): void;
  setAttribute(name: string, value: string): void;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  addEventListener(type: string, listener: (event?: unknown) => void): void;
  removeEventListener(type: string, listener: (event?: unknown) => void): void;
  contains(other: unknown): boolean;
}

function createFakeDomEnvironment() {
  const makeElement = (tag: string): FakeDomElement => {
    const el: FakeDomElement = {
      tag,
      style: {},
      textContent: null,
      attributes: new Map(),
      children: [],
      parent: null,
      listeners: new Map(),
      appendChild(child: FakeDomElement) {
        child.remove();
        child.parent = el;
        el.children.push(child);
      },
      remove() {
        if (!el.parent) return;
        const idx = el.parent.children.indexOf(el);
        if (idx >= 0) {
          el.parent.children.splice(idx, 1);
        }
        el.parent = null;
      },
      setAttribute(name: string, value: string) {
        el.attributes.set(name, value);
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, width: 280, height: 180 };
      },
      addEventListener(type: string, listener: (event?: unknown) => void) {
        let bucket = el.listeners.get(type);
        if (!bucket) {
          bucket = new Set();
          el.listeners.set(type, bucket);
        }
        bucket.add(listener);
      },
      removeEventListener(type: string, listener: (event?: unknown) => void) {
        el.listeners.get(type)?.delete(listener);
      },
      contains(other: unknown) {
        if (other === el) return true;
        return el.children.some((ch) => ch.contains(other));
      },
    };
    return el;
  };

  const body = makeElement("body");
  const windowListeners = new Map<string, Set<(event: Record<string, unknown>) => void>>();

  const fakeWindow = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type: string, listener: (event: Record<string, unknown>) => void) {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: (event: Record<string, unknown>) => void) {
      windowListeners.get(type)?.delete(listener);
    },
    dispatch(type: string, event: Record<string, unknown> = {}) {
      const fullEvent = {
        preventDefault: () => {},
        stopPropagation: () => {},
        ...event,
      };
      for (const fn of Array.from(windowListeners.get(type) ?? [])) {
        fn(fullEvent);
      }
    },
  };

  const fakeDocument = {
    body,
    createElement: (tag: string) => makeElement(tag),
  };

  const getDialogs = () => body.children.filter((el) => el.attributes.get("role") === "dialog");

  return { body, fakeWindow, fakeDocument, getDialogs };
}

describe("remote-workspaces pagination, provider/consumer lifecycle, guard parity & client UI invariants", () => {
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

  beforeEach(() => {
    vi.useFakeTimers();
    resetRemoteWorkspacesForTests();
    dismissActiveFloatingDetailCard();
  });

  afterEach(() => {
    dismissActiveFloatingDetailCard();
    resetRemoteWorkspacesForTests();
    if (originalDocument) {
      Object.defineProperty(globalThis, "document", originalDocument);
    } else {
      delete (globalThis as { document?: unknown }).document;
    }
    if (originalWindow) {
      Object.defineProperty(globalThis, "window", originalWindow);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("requests workspaces.list with page.limit <= 200, paginates nextCursor pages, and preserves live upserts/deletes during pagination", async () => {
    expect(WORKSPACE_LIST_PAGE_LIMIT).toBeLessThanOrEqual(200);

    const listCalls: Array<{
      subscribe?: Record<string, never>;
      page: { limit: number; cursor?: string };
    }> = [];
    let streamObserver: RemoteWorkspaceSubscriptionObserver | null = null;
    let resolvePage2!: (page: RemoteWorkspaceListPage) => void;
    const page2Promise = new Promise<RemoteWorkspaceListPage>((resolve) => {
      resolvePage2 = resolve;
    });

    const mockClient: RemoteWorkspaceHostClient = {
      workspaces: {
        list: ((options: {
          subscribe?: Record<string, never>;
          page: { limit: number; cursor?: string };
        }) => {
          if (options.page.limit > 200) {
            return Promise.reject(
              new Error(`Protocol max limit exceeded: got ${options.page.limit} (> 200)`),
            );
          }
          listCalls.push(options);

          if (options.subscribe) {
            const firstPage: RemoteWorkspaceSubscribedListPage = {
              entries: [makeWorkspaceEntry("ws_1"), makeWorkspaceEntry("ws_2")],
              pageInfo: { hasMore: true, nextCursor: "cursor_p2" },
              subscription: {
                subscribe: (obs) => {
                  streamObserver = obs;
                  return () => {
                    if (streamObserver === obs) {
                      streamObserver = null;
                    }
                  };
                },
                release: async () => {},
              },
            };
            return Promise.resolve(firstPage);
          }

          if (options.page.cursor === "cursor_p2") {
            return page2Promise;
          }

          if (options.page.cursor === "cursor_p3") {
            return Promise.resolve({
              entries: [makeWorkspaceEntry("ws_5")],
              pageInfo: { hasMore: false, nextCursor: null },
            });
          }

          return Promise.resolve({
            entries: [],
            pageInfo: { hasMore: false, nextCursor: null },
          });
        }) as RemoteWorkspaceHostClient["workspaces"]["list"],
      },
      providers: {
        snapshot: async () => ({ entries: [] }),
        subscribe: () => () => {},
      },
    };

    configureRemoteWorkspacesForTests({
      connect: () => mockClient,
    });

    acquireRemoteStoreConsumer();
    syncWatchedHostIds(["srv_big_host"]);

    // Flush initial subscribe promise so page 2 request is in-flight
    await vi.advanceTimersByTimeAsync(0);

    expect(listCalls).toHaveLength(2);
    expect(listCalls[0]).toEqual({
      subscribe: {},
      page: { limit: 200 },
    });
    expect(listCalls[1]).toEqual({
      page: { limit: 200, cursor: "cursor_p2" },
    });

    // While page 2 is still in-flight, live stream updates ws_3 with a fresh title and deletes ws_4
    expect(streamObserver).not.toBeNull();
    streamObserver!.update({
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: makeWorkspaceEntry("ws_3", {
          title: "Live Updated ws_3",
          name: "Live Updated ws_3",
        }),
      },
    });
    streamObserver!.update({
      type: "workspace_update",
      payload: {
        kind: "remove",
        id: "ws_4",
      },
    });

    // Now resolve page 2 containing stale ws_3 and deleted ws_4, plus nextCursor -> page 3
    resolvePage2({
      entries: [
        makeWorkspaceEntry("ws_3", { title: "Stale Page2 ws_3", name: "Stale Page2 ws_3" }),
        makeWorkspaceEntry("ws_4", { title: "Deleted ws_4", name: "Deleted ws_4" }),
      ],
      pageInfo: { hasMore: true, nextCursor: "cursor_p3" },
    });

    await vi.advanceTimersByTimeAsync(0);

    expect(listCalls).toHaveLength(3);
    expect(listCalls[2]).toEqual({
      page: { limit: 200, cursor: "cursor_p3" },
    });

    const snap = getRemoteWorkspacesDebugSnapshotForTests();
    const hostEntries = snap.workspacesByHost.get("srv_big_host") ?? [];
    const byId = new Map(hostEntries.map((w) => [w.id, w]));

    expect(Array.from(byId.keys()).sort()).toEqual(["ws_1", "ws_2", "ws_3", "ws_5"]);
    expect(byId.get("ws_3")?.title).toBe("Live Updated ws_3");
    expect(byId.has("ws_4")).toBe(false);
  });

  it("cleans up providers.subscribe on host disconnect or stream error and re-subscribes on reconnect with exponential backoff", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    let providerSubCount = 0;
    let providerUnsubCount = 0;
    let workspaceSubCount = 0;
    let workspaceReleaseCount = 0;
    let activeObserver: RemoteWorkspaceSubscriptionObserver | null = null;
    let failNextWorkspaceList = false;

    const mockClient: RemoteWorkspaceHostClient = {
      workspaces: {
        list: (async () => {
          workspaceSubCount += 1;
          if (failNextWorkspaceList) {
            failNextWorkspaceList = false;
            throw new Error("Simulated transient network failure");
          }
          return {
            entries: [makeWorkspaceEntry("ws_alpha")],
            pageInfo: { hasMore: false, nextCursor: null },
            subscription: {
              subscribe: (obs) => {
                activeObserver = obs;
                return () => {
                  if (activeObserver === obs) {
                    activeObserver = null;
                  }
                };
              },
              release: async () => {
                workspaceReleaseCount += 1;
              },
            },
          };
        }) as RemoteWorkspaceHostClient["workspaces"]["list"],
      },
      providers: {
        snapshot: async () => ({
          entries: [{ provider: "anthropic", label: "Anthropic", models: [] }],
        }),
        subscribe: () => {
          providerSubCount += 1;
          return () => {
            providerUnsubCount += 1;
          };
        },
      },
    };

    configureRemoteWorkspacesForTests({
      connect: () => mockClient,
    });

    acquireRemoteStoreConsumer();
    syncWatchedHostIds(["srv_node_1"]);
    await vi.advanceTimersByTimeAsync(0);

    expect(workspaceSubCount).toBe(1);
    expect(providerSubCount).toBe(1);
    expect(providerUnsubCount).toBe(0);
    expect(getRemoteWorkspacesDebugSnapshotForTests().providerCatalogHostIds).toEqual([
      "srv_node_1",
    ]);

    // 1. Node goes offline -> immediately releases workspace & provider subscriptions
    syncWatchedHostIds([]);
    expect(workspaceReleaseCount).toBe(1);
    expect(providerUnsubCount).toBe(1);
    expect(getRemoteWorkspacesDebugSnapshotForTests().providerSubscribedHostIds).toEqual([]);
    expect(getRemoteWorkspacesDebugSnapshotForTests().providerCatalogHostIds).toEqual([]);

    // 2. Node comes back online -> establishes fresh workspace & provider subscriptions
    syncWatchedHostIds(["srv_node_1"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(workspaceSubCount).toBe(2);
    expect(providerSubCount).toBe(2);
    expect(providerUnsubCount).toBe(1);

    // 3. Stream emits error while host remains in watchedHostIds -> logs warning, cleans up provider, retries at 2000ms then 5000ms
    failNextWorkspaceList = true;
    activeObserver!.error?.(new Error("Socket reset"));
    expect(warnSpy).toHaveBeenCalled();
    expect(workspaceReleaseCount).toBe(2);
    expect(providerUnsubCount).toBe(2);
    expect(getRemoteWorkspacesDebugSnapshotForTests().reconnectTimerHostIds).toEqual([
      "srv_node_1",
    ]);

    // First retry fires at 2000ms and fails -> schedules second retry at 5000ms
    await vi.advanceTimersByTimeAsync(2_000);
    expect(workspaceSubCount).toBe(3);
    expect(getRemoteWorkspacesDebugSnapshotForTests().reconnectTimerHostIds).toEqual([
      "srv_node_1",
    ]);

    // Before 5000ms elapses, no premature retry
    await vi.advanceTimersByTimeAsync(4_900);
    expect(workspaceSubCount).toBe(3);

    // At 5000ms total, second retry succeeds and restores provider catalog subscription
    await vi.advanceTimersByTimeAsync(100);
    expect(workspaceSubCount).toBe(4);
    expect(providerSubCount).toBe(3);
    expect(getRemoteWorkspacesDebugSnapshotForTests().activeWorkspaceHostIds).toEqual([
      "srv_node_1",
    ]);
    expect(getRemoteWorkspacesDebugSnapshotForTests().providerSubscribedHostIds).toEqual([
      "srv_node_1",
    ]);
  });

  it("releases all workspace subscriptions, reconnect timers, and provider subscriptions when the last consumer unmounts", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    let releasedHosts: string[] = [];
    let unsubbedProviderHosts: string[] = [];
    let connectAttemptsForHostB = 0;

    configureRemoteWorkspacesForTests({
      connect: (hostId) => ({
        workspaces: {
          list: (async () => {
            if (hostId === "srv_flaky_b") {
              connectAttemptsForHostB += 1;
              throw new Error("Host B temporarily unreachable");
            }
            return {
              entries: [makeWorkspaceEntry("ws_ok")],
              pageInfo: { hasMore: false, nextCursor: null },
              subscription: {
                subscribe: () => () => {},
                release: async () => {
                  releasedHosts.push(hostId);
                },
              },
            };
          }) as RemoteWorkspaceHostClient["workspaces"]["list"],
        },
        providers: {
          snapshot: async () => ({ entries: [] }),
          subscribe: () => () => {
            unsubbedProviderHosts.push(hostId);
          },
        },
      }),
    });

    acquireRemoteStoreConsumer();
    acquireRemoteStoreConsumer();
    syncWatchedHostIds(["srv_healthy_a", "srv_flaky_b"]);
    await vi.advanceTimersByTimeAsync(0);

    expect(getRemoteWorkspacesDebugSnapshotForTests().activeConsumerCount).toBe(2);
    expect(getRemoteWorkspacesDebugSnapshotForTests().activeWorkspaceHostIds).toEqual([
      "srv_healthy_a",
    ]);
    expect(getRemoteWorkspacesDebugSnapshotForTests().reconnectTimerHostIds).toEqual([
      "srv_flaky_b",
    ]);
    expect(connectAttemptsForHostB).toBe(1);

    // First consumer unmounts -> activeConsumerCount = 1 -> subscriptions remain active
    releaseRemoteStoreConsumer();
    expect(getRemoteWorkspacesDebugSnapshotForTests().activeConsumerCount).toBe(1);
    expect(releasedHosts).toEqual([]);

    // Last consumer unmounts -> activeConsumerCount = 0 -> everything torn down & timers cancelled
    releaseRemoteStoreConsumer();
    expect(getRemoteWorkspacesDebugSnapshotForTests()).toMatchObject({
      activeConsumerCount: 0,
      watchedHostIds: [],
      activeWorkspaceHostIds: [],
      reconnectTimerHostIds: [],
      providerSubscribedHostIds: [],
      providerCatalogHostIds: [],
    });
    expect(releasedHosts).toEqual(["srv_healthy_a"]);
    expect(unsubbedProviderHosts).toContain("srv_healthy_a");

    // Advancing timers after unmount must NOT trigger any background reconnect attempts
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connectAttemptsForHostB).toBe(1);
  });

  it("aligns deriveFallbackGuardState with server policy for allowSharedLocalCheckoutCommit true vs false", () => {
    const strictPolicies: TeamCollabPolicies = {
      enforceWorktreeOnCreate: true,
      blockUnclaimedGitCommitPush: true,
      allowSharedLocalCheckoutCommit: false,
      retentionDays: DEFAULT_TEAM_COLLAB_SETTINGS.retentionDays,
    };
    const permissiveMainPolicies: TeamCollabPolicies = {
      ...strictPolicies,
      allowSharedLocalCheckoutCommit: true,
    };
    const claimedOwner = {
      id: "alice",
      name: "Alice",
      email: "alice@team.local",
      kind: "member" as const,
      assignedAt: "2026-11-27T12:00:00.000Z",
    };

    // Shared main checkout + allowSharedLocalCheckoutCommit: false -> blocked (shared_main_checkout)
    expect(
      deriveFallbackGuardState({
        workspaceId: "ws_main",
        isWorktree: false,
        projectKind: "git",
        owner: claimedOwner,
        policies: strictPolicies,
      }),
    ).toEqual({
      workspaceId: "ws_main",
      isWorktree: false,
      isSharedMainCheckout: true,
      commitPushBlocked: true,
      blockReason: "shared_main_checkout",
    });

    // Shared main checkout + allowSharedLocalCheckoutCommit: true -> isSharedMainCheckout is false & allowed!
    expect(
      deriveFallbackGuardState({
        workspaceId: "ws_main",
        isWorktree: false,
        projectKind: "git",
        owner: claimedOwner,
        policies: permissiveMainPolicies,
      }),
    ).toEqual({
      workspaceId: "ws_main",
      isWorktree: false,
      isSharedMainCheckout: false,
      commitPushBlocked: false,
      blockReason: "none",
    });

    // Unclaimed shared main checkout with allowSharedLocalCheckoutCommit: true -> blocked only for unclaimed, isSharedMainCheckout: false
    expect(
      deriveFallbackGuardState({
        workspaceId: "ws_unclaimed",
        isWorktree: false,
        projectKind: "git",
        owner: null,
        policies: permissiveMainPolicies,
      }),
    ).toEqual({
      workspaceId: "ws_unclaimed",
      isWorktree: false,
      isSharedMainCheckout: false,
      commitPushBlocked: true,
      blockReason: "unclaimed_workspace",
    });

    // Unclaimed non-git directory -> never blocked
    expect(
      deriveFallbackGuardState({
        workspaceId: "ws_nongit",
        isWorktree: false,
        projectKind: "non_git",
        owner: null,
        policies: strictPolicies,
      }),
    ).toEqual({
      workspaceId: "ws_nongit",
      isWorktree: false,
      isSharedMainCheckout: false,
      commitPushBlocked: false,
      blockReason: "none",
    });
  });

  it("enforces single-instance click-triggered floating detail dialog, in-place DOM updates, interactive actions, and Escape/outside dismissal", async () => {
    const { fakeWindow, fakeDocument, getDialogs } = createFakeDomEnvironment();
    Object.defineProperty(globalThis, "document", { value: fakeDocument, configurable: true });
    Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true });

    let firstDismissed = 0;
    const handle1 = showFloatingDetailCard({
      anchor: { x: 20, y: 40, width: 240, height: 36 },
      title: "Workspace One",
      subtitle: "@alice · Worktree",
      ariaLabel: "Workspace One — Details",
      rows: [{ label: "Status", value: "Running · 1" }],
      labels: ["alpha"],
      labelsHeading: "More labels",
      colors: TEST_CARD_COLORS,
      onDismiss: () => {
        firstDismissed += 1;
      },
    });

    expect(getDialogs()).toHaveLength(1);
    const firstNode = getDialogs()[0];

    // Opening a second detail dialog immediately closes the first one (singleton guarantee)
    let secondDismissed = 0;
    let copyCount = 0;
    let linkClicks = 0;
    let alertActions = 0;
    const triggerButton = fakeDocument.createElement("button");

    const handle2 = showFloatingDetailCard({
      anchor: { x: 20, y: 84, width: 240, height: 36 },
      title: "Workspace Two",
      subtitle: "@bob · m4 · Worktree",
      ariaLabel: "Workspace Two — Details",
      ignorePointerDownNodes: [triggerButton],
      alerts: [
        {
          text: "PR #42 · Conflict",
          severity: "danger",
          actionLabel: "Open",
          onAction: () => {
            alertActions += 1;
          },
        },
      ],
      rows: [
        {
          label: "Path",
          value: "/repo/ws-2",
          mono: true,
          copyAction: {
            label: "Copy",
            copiedLabel: "Copied",
            onPress: () => {
              copyCount += 1;
            },
          },
        },
        {
          label: "Links",
          links: [
            {
              label: "PR #42 · Fix popup",
              onPress: () => {
                linkClicks += 1;
              },
            },
          ],
        },
      ],
      labels: [],
      labelsHeading: "More labels",
      colors: TEST_CARD_COLORS,
      onDismiss: () => {
        secondDismissed += 1;
      },
    });

    expect(firstDismissed).toBe(1);
    expect(getDialogs()).toHaveLength(1);
    const secondRoot = getDialogs()[0];
    expect(secondRoot).not.toBe(firstNode);

    // Clicking the ignored trigger button does not dismiss the dialog prematurely
    fakeWindow.dispatch("pointerdown", { target: triggerButton });
    expect(getDialogs()).toHaveLength(1);

    // In-place update mutates textContent without replacing root or card DOM node
    const cardNodeBefore = secondRoot.children[0];
    handle2.update({
      title: "Workspace Two Renamed",
      subtitle: "@bob · m4 · Worktree",
      ariaLabel: "Workspace Two Renamed — Details",
      alerts: [
        {
          text: "PR #42 · Conflict",
          severity: "danger",
          actionLabel: "Open",
          onAction: () => {
            alertActions += 1;
          },
        },
      ],
      rows: [
        {
          label: "Path",
          value: "/repo/ws-2",
          mono: true,
          copyAction: {
            label: "Copy",
            copiedLabel: "Copied",
            onPress: () => {
              copyCount += 1;
            },
          },
        },
        {
          label: "Usage",
          value: "$2.45",
          subvalue: "12 turns",
          mono: true,
        },
        {
          label: "Links",
          links: [
            {
              label: "PR #42 · Fix popup",
              onPress: () => {
                linkClicks += 1;
              },
            },
          ],
        },
      ],
      labels: ["overflow-tag"],
      labelsHeading: "More labels",
      colors: TEST_CARD_COLORS,
    });

    expect(getDialogs()).toHaveLength(1);
    expect(getDialogs()[0]).toBe(secondRoot);
    expect(secondRoot.children[0]).toBe(cardNodeBefore);
    const headerRow = cardNodeBefore.children[0];
    expect(headerRow.children[0].textContent).toBe("Workspace Two Renamed");
    const closeButton = headerRow.children[1];
    expect(closeButton.textContent).toBe("×");

    // Interactive alert button, copy button, and inline link fire cleanly
    const alertsContainer = cardNodeBefore.children[2];
    const alertActionBtn = alertsContainer.children[0].children[1];
    for (const fn of alertActionBtn.listeners.get("click") ?? []) {
      fn({});
    }
    expect(alertActions).toBe(1);

    const rowsContainer = cardNodeBefore.children[3];
    const copyBtn = rowsContainer.children[0].children[0].children[1];
    for (const fn of copyBtn.listeners.get("click") ?? []) {
      fn({});
    }
    await Promise.resolve();
    expect(copyCount).toBe(1);
    expect(copyBtn.textContent).toBe("Copied");

    const linkBtn = rowsContainer.children[2].children[3].children[0];
    for (const fn of linkBtn.listeners.get("click") ?? []) {
      fn({});
    }
    expect(linkClicks).toBe(1);

    // Scrolling inside the dialog keeps it open; scrolling outside closes it
    fakeWindow.dispatch("scroll", { target: cardNodeBefore });
    expect(getDialogs()).toHaveLength(1);
    fakeWindow.dispatch("scroll", { target: fakeDocument.body });
    expect(getDialogs()).toHaveLength(0);
    expect(secondDismissed).toBe(1);

    // Pressing Escape dismisses the active dialog immediately
    let escapeDismissed = 0;
    showFloatingDetailCard({
      anchor: { x: 20, y: 120, width: 240, height: 36 },
      title: "Workspace Escape",
      ariaLabel: "Workspace Escape — Details",
      rows: [{ label: "Path", value: "/repo/ws-esc" }],
      labels: [],
      colors: TEST_CARD_COLORS,
      onDismiss: () => {
        escapeDismissed += 1;
      },
    });
    expect(getDialogs()).toHaveLength(1);
    fakeWindow.dispatch("keydown", { key: "Escape" });
    expect(getDialogs()).toHaveLength(0);
    expect(escapeDismissed).toBe(1);

    // Clicking the close button (×) dismisses the dialog; failed copy keeps original label
    let thirdDismissed = 0;
    showFloatingDetailCard({
      anchor: { x: 20, y: 120, width: 240, height: 36 },
      title: "Workspace Three",
      ariaLabel: "Workspace Three — Details",
      closeAriaLabel: "Close",
      rows: [
        {
          label: "Path",
          value: "/repo/ws-3",
          copyAction: {
            label: "Copy",
            copiedLabel: "Copied",
            onPress: async () => false,
          },
        },
      ],
      labels: [],
      colors: TEST_CARD_COLORS,
      onDismiss: () => {
        thirdDismissed += 1;
      },
    });
    expect(getDialogs()).toHaveLength(1);
    const thirdCopyButton =
      getDialogs()[0].children[0].children[3].children[0].children[0].children[1];
    for (const fn of thirdCopyButton.listeners.get("click") ?? []) {
      fn({});
    }
    await Promise.resolve();
    expect(thirdCopyButton.textContent).toBe("Copy");
    const thirdCloseButton = getDialogs()[0].children[0].children[0].children[1];
    for (const fn of thirdCloseButton.listeners.get("click") ?? []) {
      fn({});
    }
    expect(getDialogs()).toHaveLength(0);
    expect(thirdDismissed).toBe(1);

    // Clicking outside the dialog dismisses it
    let fourthDismissed = 0;
    showFloatingDetailCard({
      anchor: { x: 20, y: 160, width: 240, height: 36 },
      title: "Workspace Four",
      ariaLabel: "Workspace Four — Details",
      rows: [{ label: "Path", value: "/repo/ws-4" }],
      labels: [],
      colors: TEST_CARD_COLORS,
      onDismiss: () => {
        fourthDismissed += 1;
      },
    });
    expect(getDialogs()).toHaveLength(1);
    fakeWindow.dispatch("pointerdown", { target: fakeDocument.body });
    expect(getDialogs()).toHaveLength(0);
    expect(fourthDismissed).toBe(1);

    handle1.close();
  });

  it("verifies zero nested ternaries across shared, server, and client modules, zero nested Pressables, sticky header zIndex, and pure useMemo", () => {
    for (const subDir of ["shared", "server", "client"] as const) {
      const targetDir = path.join(pluginRoot, subDir);
      const files = readdirSync(targetDir)
        .filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"))
        .sort();
      expect(files.length).toBeGreaterThan(0);

      for (const file of files) {
        const fullPath = path.join(targetDir, file);
        const source = readFileSync(fullPath, "utf8");
        const nestedLines = findNestedTernaryLines(source, fullPath);
        expect(
          nestedLines,
          `${subDir}/${file} contains nested ternary at lines: ${nestedLines.join(", ")}`,
        ).toEqual([]);
      }
    }

    const rowSource = readFileSync(path.join(clientDir, "sidebar-row.tsx"), "utf8");
    const viewSource = readFileSync(path.join(clientDir, "sidebar-view.tsx"), "utf8");
    const remoteSource = readFileSync(path.join(clientDir, "remote-workspaces.ts"), "utf8");
    expect(findMaxNestedPressableDepth(rowSource)).toBeLessThanOrEqual(1);
    expect(findMaxNestedPressableDepth(viewSource)).toBeLessThanOrEqual(1);
    expect(viewSource).not.toContain("RNScrollView");
    expect(viewSource).not.toContain('flexWrap: "wrap"');
    expect(viewSource).toMatch(
      /filterPrimaryGroup:\s*\{[^}]*minWidth:\s*0[^}]*overflow:\s*"hidden"/,
    );
    // Regression [MEDIUM #3]: sticky header wrapper View must carry zIndex: entry.zIndex so scrolling section bodies never paint above sticky headers
    expect(viewSource).toMatch(/styles\.stickyHeaderSlot,\s*\{\s*zIndex:\s*entry\.zIndex,/);
    // Regression [MEDIUM #4]: useAggregatedSidebarWorkspaces useMemo blocks must stay pure (no persistSavedViewsCache or reconcileModuleMergedPrPrompts inside useMemo)
    const hookStart = remoteSource.indexOf("export function useAggregatedSidebarWorkspaces");
    expect(hookStart).toBeGreaterThan(0);
    const hookBody = remoteSource.slice(hookStart);
    for (const memoMatch of hookBody.matchAll(/useMemo\(\(\)\s*=>\s*\{([\s\S]*?)\},\s*\[/g)) {
      expect(memoMatch[1]).not.toContain("persistSavedViewsCache(");
      expect(memoMatch[1]).not.toContain("reconcileModuleMergedPrPrompts(");
    }
  });

  it("merges top-level federatedTriage.cacheWarmth for idle/read workspaces without overriding higher-priority badges", () => {
    const nowMs = Date.parse("2026-11-28T10:02:00.000Z");

    const map = buildTriageSummaryByWorkspaceKey(
      {
        items: [
          {
            hostId: "srv_local",
            hostLabel: "Local",
            basicMode: false,
            agentId: "ag_perm",
            workspaceId: "ws_perm",
            parentAgentId: null,
            isSubagent: false,
            activeChildCount: 0,
            title: "Needs approval",
            provider: "claude",
            model: "sonnet-4",
            branch: "feat/a",
            status: "running",
            owner: null,
            stage: "permission",
            priority: 10,
            attentionReason: "permission",
            requiresAttention: true,
            stopKind: null,
            asksUser: false,
            nudgeKind: null,
            nudgeQuote: null,
            quotaResetAt: null,
            liveIssue: null,
            todoProgress: null,
            pendingPermissions: [],
            promptPreview: null,
            resultSummary: null,
            changedFiles: null,
            toolCallCount: 0,
            prUrl: null,
            cacheWarmth: null,
            lastActivityAt: "2026-11-28T10:01:00.000Z",
            lastTurnEndedAt: null,
            lastUserMessageAt: null,
            activeTurnId: "turn_1",
            isRead: false,
            isSnoozed: false,
            snoozeUntil: null,
            acknowledgedIssueKey: null,
          },
        ],
        cacheWarmth: [
          // Idle/read workspace omitted from items when includeIdle=false: two entries -> keep earliest expiring
          {
            hostId: "srv_local",
            hostLabel: "Local",
            agentId: "ag_idle_late",
            workspaceId: "ws_idle_warm",
            provider: "claude",
            ttlMs: 300_000,
            touchedAt: "2026-11-28T10:01:30.000Z",
            expiresAt: "2026-11-28T10:06:30.000Z",
            state: "warm",
            compacted: false,
            estimated: false,
          },
          {
            hostId: "srv_local",
            hostLabel: "Local",
            agentId: "ag_idle_soon",
            workspaceId: "ws_idle_warm",
            provider: "claude",
            ttlMs: 300_000,
            touchedAt: "2026-11-28T09:57:30.000Z",
            expiresAt: "2026-11-28T10:02:30.000Z",
            state: "expiring",
            compacted: false,
            estimated: false,
          },
          // Expired entry must be ignored
          {
            hostId: "srv_local",
            hostLabel: "Local",
            agentId: "ag_expired",
            workspaceId: "ws_expired",
            provider: "claude",
            ttlMs: 300_000,
            touchedAt: "2026-11-28T09:50:00.000Z",
            expiresAt: "2026-11-28T09:55:00.000Z",
            state: "warm",
            compacted: false,
            estimated: false,
          },
          // Compacted / cold entry must be ignored
          {
            hostId: "srv_local",
            hostLabel: "Local",
            agentId: "ag_cold",
            workspaceId: "ws_cold",
            provider: "claude",
            ttlMs: 300_000,
            touchedAt: "2026-11-28T10:01:00.000Z",
            expiresAt: "2026-11-28T10:06:00.000Z",
            state: "cold",
            compacted: true,
            estimated: false,
          },
          // Warm cache on workspace with pending permission must keep permission as topUrgencyBadge
          {
            hostId: "srv_local",
            hostLabel: "Local",
            agentId: "ag_perm",
            workspaceId: "ws_perm",
            provider: "claude",
            ttlMs: 300_000,
            touchedAt: "2026-11-28T10:00:00.000Z",
            expiresAt: "2026-11-28T10:05:00.000Z",
            state: "warm",
            compacted: false,
            estimated: false,
          },
        ],
      },
      nowMs,
    );

    const idleSummary = map.get(makeWorkspaceKey("srv_local", "ws_idle_warm"));
    expect(idleSummary).toBeDefined();
    expect(idleSummary!.totalActionableCount).toBe(0);
    expect(idleSummary!.cacheWarmth?.agentId).toBe("ag_idle_soon");
    expect(idleSummary!.topUrgencyBadge).toMatchObject({
      kind: "cache_warmth",
      tone: "warning",
    });

    expect(map.has(makeWorkspaceKey("srv_local", "ws_expired"))).toBe(false);
    expect(map.has(makeWorkspaceKey("srv_local", "ws_cold"))).toBe(false);

    const permSummary = map.get(makeWorkspaceKey("srv_local", "ws_perm"));
    expect(permSummary?.topUrgencyBadge?.kind).toBe("permission");
    expect(permSummary?.cacheWarmth?.agentId).toBe("ag_perm");
  });

  it("derives running vs delegated_running badges in buildTriageSummaryByWorkspaceKey without inflating totalActionableCount", () => {
    const nowMs = Date.parse("2026-11-28T10:02:00.000Z");

    const baseTriageItem = {
      hostId: "srv_local",
      hostLabel: "Local",
      basicMode: false,
      parentAgentId: null,
      isSubagent: false,
      activeChildCount: 0,
      title: "Agent",
      provider: "claude",
      model: "sonnet-4",
      branch: "feat/x",
      status: "running" as const,
      owner: null,
      priority: 50,
      attentionReason: null,
      requiresAttention: false,
      stopKind: null,
      asksUser: false,
      nudgeKind: null,
      nudgeQuote: null,
      quotaResetAt: null,
      liveIssue: null,
      todoProgress: null,
      pendingPermissions: [],
      promptPreview: null,
      resultSummary: null,
      changedFiles: null,
      toolCallCount: 0,
      prUrl: null,
      cacheWarmth: null,
      lastActivityAt: "2026-11-28T10:01:00.000Z",
      lastTurnEndedAt: null,
      lastUserMessageAt: null,
      activeTurnId: "turn_1",
      isRead: false,
      isSnoozed: false,
      snoozeUntil: null,
      acknowledgedIssueKey: null,
    };

    const map = buildTriageSummaryByWorkspaceKey(
      {
        items: [
          // Workspace A: main running + 1 subagent running + 1 unread -> runningCount=2, delegatedRunningCount=0, actionable=1
          {
            ...baseTriageItem,
            agentId: "ag_a_main",
            workspaceId: "ws_a",
            stage: "running",
          },
          {
            ...baseTriageItem,
            agentId: "ag_a_sub",
            workspaceId: "ws_a",
            parentAgentId: "ag_a_main",
            isSubagent: true,
            stage: "running",
          },
          {
            ...baseTriageItem,
            agentId: "ag_a_unread",
            workspaceId: "ws_a",
            status: "idle",
            stage: "unread",
          },
          // Workspace B: parent delegated_running + 2 running subagents -> runningCount=0, delegatedRunningCount=2, actionable=0
          {
            ...baseTriageItem,
            agentId: "ag_b_parent",
            workspaceId: "ws_b",
            status: "idle",
            activeChildCount: 2,
            stage: "delegated_running",
          },
          {
            ...baseTriageItem,
            agentId: "ag_b_sub_1",
            workspaceId: "ws_b",
            parentAgentId: "ag_b_parent",
            isSubagent: true,
            stage: "running",
          },
          {
            ...baseTriageItem,
            agentId: "ag_b_sub_2",
            workspaceId: "ws_b",
            parentAgentId: "ag_b_parent",
            isSubagent: true,
            stage: "running",
          },
          // Workspace C: only subagent running item present -> runningCount=0, delegatedRunningCount=1, actionable=0
          {
            ...baseTriageItem,
            agentId: "ag_c_sub",
            workspaceId: "ws_c",
            parentAgentId: "ag_c_parent",
            isSubagent: true,
            stage: "running",
          },
        ],
        cacheWarmth: [],
      },
      nowMs,
    );

    const wsA = map.get(makeWorkspaceKey("srv_local", "ws_a"));
    expect(wsA).toMatchObject({
      runningCount: 2,
      delegatedRunningCount: 0,
      unreadCount: 1,
      totalActionableCount: 1,
      topUrgencyBadge: { kind: "running", tone: "accent", count: 2 },
    });

    const wsB = map.get(makeWorkspaceKey("srv_local", "ws_b"));
    expect(wsB).toMatchObject({
      runningCount: 0,
      delegatedRunningCount: 2,
      totalActionableCount: 0,
      topUrgencyBadge: { kind: "delegated_running", tone: "accent", count: 2 },
    });

    const wsC = map.get(makeWorkspaceKey("srv_local", "ws_c"));
    expect(wsC).toMatchObject({
      runningCount: 0,
      delegatedRunningCount: 1,
      totalActionableCount: 0,
      topUrgencyBadge: { kind: "delegated_running", tone: "accent", count: 1 },
    });
  });

  it("reconciles real-time agent state with polled triage summary immediately across running, delegated, idle, and external host cases", () => {
    const warmCache = {
      agentId: "ag_1",
      provider: "claude",
      ttlMs: 300_000,
      touchedAt: "2026-11-28T10:00:00.000Z",
      expiresAt: "2026-11-28T10:05:00.000Z",
      state: "warm" as const,
      compacted: false,
      estimated: false,
    };

    // 1. Live main running overrides stale polled unread immediately without changing totalActionableCount
    const startedNow = reconcileWorkspaceTriageSummary({
      baseTriage: {
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        unreadCount: 1,
        runningCount: 0,
        delegatedRunningCount: 0,
        stopKind: null,
        liveIssueKind: null,
        totalActionableCount: 1,
        topUrgencyBadge: { kind: "unread", tone: "accent", count: 1 },
        cacheWarmth: warmCache,
        handoff: null,
        budgetStatus: null,
      },
      handoff: null,
      budgetStatus: null,
      agentInfo: { runningAgentCount: 2, runningMainCount: 1, runningSubagentCount: 1 },
      hasProjectedWorkspace: true,
      agentStatus: "running",
      runningAgentCount: 2,
    });
    expect(startedNow).toMatchObject({
      runningCount: 2,
      delegatedRunningCount: 0,
      totalActionableCount: 1,
      topUrgencyBadge: { kind: "running", tone: "accent", count: 2 },
    });

    // 2. Live stop immediately clears stale polled runningCount=1 and falls back to cache_warmth
    const stoppedNow = reconcileWorkspaceTriageSummary({
      baseTriage: {
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        unreadCount: 0,
        runningCount: 1,
        delegatedRunningCount: 0,
        stopKind: null,
        liveIssueKind: null,
        totalActionableCount: 0,
        topUrgencyBadge: { kind: "running", tone: "accent", count: 1 },
        cacheWarmth: warmCache,
        handoff: null,
        budgetStatus: null,
      },
      handoff: null,
      budgetStatus: null,
      agentInfo: { runningAgentCount: 0, runningMainCount: 0, runningSubagentCount: 0 },
      hasProjectedWorkspace: true,
      agentStatus: "idle",
      runningAgentCount: 0,
    });
    expect(stoppedNow).toMatchObject({
      runningCount: 0,
      delegatedRunningCount: 0,
      topUrgencyBadge: { kind: "cache_warmth" },
    });

    // 3. Live subagent-only running yields delegated_running badge
    const subagentOnly = reconcileWorkspaceTriageSummary({
      baseTriage: null,
      handoff: null,
      budgetStatus: null,
      agentInfo: { runningAgentCount: 2, runningMainCount: 0, runningSubagentCount: 2 },
      hasProjectedWorkspace: true,
      agentStatus: "running",
      runningAgentCount: 2,
    });
    expect(subagentOnly).toMatchObject({
      runningCount: 0,
      delegatedRunningCount: 2,
      totalActionableCount: 0,
      topUrgencyBadge: { kind: "delegated_running", tone: "accent", count: 2 },
    });

    // 4. Higher-priority stop_error with stopKind is preserved and beats live running
    const errorWins = reconcileWorkspaceTriageSummary({
      baseTriage: {
        permissionCount: 0,
        questionCount: 0,
        errorCount: 1,
        stopKind: "quota",
        liveIssueCount: 0,
        liveIssueKind: null,
        unreadCount: 0,
        runningCount: 0,
        delegatedRunningCount: 0,
        totalActionableCount: 1,
        topUrgencyBadge: { kind: "stop_error", tone: "danger", stopKind: "quota", count: 1 },
        cacheWarmth: null,
        handoff: null,
        budgetStatus: null,
      },
      handoff: null,
      budgetStatus: null,
      agentInfo: { runningAgentCount: 1, runningMainCount: 1, runningSubagentCount: 0 },
      hasProjectedWorkspace: true,
      agentStatus: "running",
      runningAgentCount: 1,
    });
    expect(errorWins?.topUrgencyBadge).toMatchObject({
      kind: "stop_error",
      stopKind: "quota",
      tone: "danger",
    });

    // 5. External host (null baseTriage) with projected running workspace creates running triage badge
    const externalRunning = reconcileWorkspaceTriageSummary({
      baseTriage: null,
      handoff: null,
      budgetStatus: null,
      agentInfo: null,
      hasProjectedWorkspace: true,
      agentStatus: "running",
      runningAgentCount: 1,
    });
    expect(externalRunning).toMatchObject({
      runningCount: 1,
      delegatedRunningCount: 0,
      totalActionableCount: 0,
      topUrgencyBadge: { kind: "running", tone: "accent", count: 1 },
    });

    // 6. Remote-only fallback (no agentInfo, no projected) preserves polled delegatedRunningCount
    const remoteFallback = reconcileWorkspaceTriageSummary({
      baseTriage: {
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        unreadCount: 0,
        runningCount: 0,
        delegatedRunningCount: 3,
        stopKind: null,
        liveIssueKind: null,
        totalActionableCount: 0,
        topUrgencyBadge: { kind: "delegated_running", tone: "accent", count: 3 },
        cacheWarmth: null,
        handoff: null,
        budgetStatus: null,
      },
      handoff: null,
      budgetStatus: null,
      agentInfo: null,
      hasProjectedWorkspace: false,
      agentStatus: "idle",
      runningAgentCount: 0,
    });
    expect(remoteFallback).toMatchObject({
      runningCount: 0,
      delegatedRunningCount: 3,
      topUrgencyBadge: { kind: "delegated_running", tone: "accent", count: 3 },
    });

    // 7. Preserves liveIssueKind ("looping" / "stuck") during reconciliation while live agent is running
    for (const issueKind of ["looping", "stuck"] as const) {
      const liveIssueWins = reconcileWorkspaceTriageSummary({
        baseTriage: {
          permissionCount: 0,
          questionCount: 0,
          errorCount: 0,
          stopKind: null,
          liveIssueCount: 1,
          liveIssueKind: issueKind,
          unreadCount: 0,
          runningCount: 0,
          delegatedRunningCount: 0,
          totalActionableCount: 1,
          topUrgencyBadge: {
            kind: "live_issue",
            tone: "danger",
            liveIssueKind: issueKind,
            count: 1,
          },
          cacheWarmth: null,
          handoff: null,
          budgetStatus: null,
        },
        handoff: null,
        budgetStatus: null,
        agentInfo: { runningAgentCount: 1, runningMainCount: 1, runningSubagentCount: 0 },
        hasProjectedWorkspace: true,
        agentStatus: "running",
        runningAgentCount: 1,
      });
      expect(liveIssueWins?.liveIssueKind).toBe(issueKind);
      expect(liveIssueWins?.topUrgencyBadge).toMatchObject({
        kind: "live_issue",
        liveIssueKind: issueKind,
        tone: "danger",
      });
    }

    // 8. Immediately clears stale polled delegatedRunningCount when real-time agentInfo reports 0 running agents
    const clearedDelegated = reconcileWorkspaceTriageSummary({
      baseTriage: {
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        stopKind: null,
        liveIssueCount: 0,
        liveIssueKind: null,
        unreadCount: 1,
        runningCount: 0,
        delegatedRunningCount: 2,
        totalActionableCount: 1,
        topUrgencyBadge: { kind: "delegated_running", tone: "accent", count: 2 },
        cacheWarmth: null,
        handoff: null,
        budgetStatus: null,
      },
      handoff: null,
      budgetStatus: null,
      agentInfo: { runningAgentCount: 0, runningMainCount: 0, runningSubagentCount: 0 },
      hasProjectedWorkspace: true,
      agentStatus: "idle",
      runningAgentCount: 0,
    });
    expect(clearedDelegated).toMatchObject({
      runningCount: 0,
      delegatedRunningCount: 0,
      topUrgencyBadge: { kind: "unread", tone: "accent", count: 1 },
    });

    // 9. Remote-only fallback (agentInfo: null, hasProjectedWorkspace: false) preserves baseTriage.runningCount > 0
    const remoteRunningFallback = reconcileWorkspaceTriageSummary({
      baseTriage: {
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        stopKind: null,
        liveIssueCount: 0,
        liveIssueKind: null,
        unreadCount: 0,
        runningCount: 2,
        delegatedRunningCount: 0,
        totalActionableCount: 0,
        topUrgencyBadge: { kind: "running", tone: "accent", count: 2 },
        cacheWarmth: null,
        handoff: null,
        budgetStatus: null,
      },
      handoff: null,
      budgetStatus: null,
      agentInfo: null,
      hasProjectedWorkspace: false,
      agentStatus: "idle",
      runningAgentCount: 0,
    });
    expect(remoteRunningFallback).toMatchObject({
      runningCount: 2,
      delegatedRunningCount: 0,
      topUrgencyBadge: { kind: "running", tone: "accent", count: 2 },
    });

    // 10. Completely idle workspace with no triage/handoff/budget returns null
    expect(
      reconcileWorkspaceTriageSummary({
        baseTriage: null,
        handoff: null,
        budgetStatus: null,
        agentInfo: null,
        hasProjectedWorkspace: true,
        agentStatus: "idle",
        runningAgentCount: 0,
      }),
    ).toBeNull();
  });

  it("populates gitStateKnown, changeRequest, linkedIssues, servicePorts, diffStat, backgroundWorkCount, and currentModeId on SidebarWorkspaceItem", () => {
    const agentInfo = aggregateWorkspaceAgents([
      {
        id: "ag_main",
        parentAgentId: null,
        provider: "anthropic",
        model: "claude-sonnet-4",
        thinkingOptionId: null,
        status: "idle",
        attentionReason: null,
        lastActivityAt: "2026-11-28T10:00:00.000Z",
        updatedAt: "2026-11-28T10:00:00.000Z",
        createdAt: "2026-11-28T09:00:00.000Z",
        owner: null,
        backgroundWorkCount: 2,
        currentModeId: "plan",
      },
      {
        id: "ag_sub",
        parentAgentId: "ag_main",
        provider: "anthropic",
        model: "claude-sonnet-4",
        thinkingOptionId: null,
        status: "idle",
        attentionReason: null,
        lastActivityAt: "2026-11-28T10:01:00.000Z",
        updatedAt: "2026-11-28T10:01:00.000Z",
        createdAt: "2026-11-28T09:30:00.000Z",
        owner: null,
        backgroundWorkCount: 1,
        currentModeId: "code",
      },
    ]);

    expect(agentInfo.backgroundWorkCount).toBe(3);
    expect(agentInfo.currentModeId).toBe("plan");

    // Unhydrated workspace (gitRuntime: null) -> gitStateKnown: false, diffStat fallback from projected
    const unhydratedItem = buildSidebarWorkspaceItem({
      hostId: "srv_m4",
      workspaceId: "ws_unhydrated",
      hostName: "m4",
      teamCollabEnabledOnHost: true,
      projected: {
        id: "ws_unhydrated",
        hostId: "srv_m4",
        title: "Fix #128 auth flow",
        defaultName: "fix-128",
        projectId: "proj_1",
        projectName: "Paseo",
        projectKind: "git",
        branch: "fix/issue-128-auth",
        directory: "/repo/.wt/fix-128",
        kind: "worktree",
        indicator: "done",
        labels: ["WT"],
        createdAt: "2026-11-28T09:00:00.000Z",
        lastPromptAt: "2026-11-28T10:00:00.000Z",
        statusEnteredAt: "2026-11-28T09:56:00.000Z",
        diffStat: { additions: 14, deletions: 3 },
      },
      liveRemote: null,
      agentInfo,
      usage: {
        workspaceId: "ws_unhydrated",
        turns: 2,
        inputTokens: 1000,
        cachedInputTokens: 200,
        outputTokens: 300,
        totalCostUsd: 0.12,
        todayCostUsd: 0.12,
        commitCount: 1,
        lastTurnAt: "2026-11-28T10:00:00.000Z",
        lastPrUrl: "http://gitea.local:3000/acme/paseo/pulls/45",
      },
      hostPolicies: null,
      baseGuard: null,
      baseTriage: null,
      wsHandoff: null,
      wsBudget: null,
      pinned: false,
    });

    expect(unhydratedItem.gitStateKnown).toBe(false);
    expect(unhydratedItem.diffStat).toEqual({ additions: 14, deletions: 3 });
    expect(unhydratedItem.backgroundWorkCount).toBe(3);
    expect(unhydratedItem.currentModeId).toBe("plan");
    expect(unhydratedItem.changeRequest).toMatchObject({
      forgeKind: "gitea",
      number: 45,
      state: "unknown",
      isAuthoritative: false,
    });
    expect(unhydratedItem.linkedIssues).toEqual([
      {
        kind: "issue",
        number: 128,
        label: "#128",
        url: "http://gitea.local:3000/acme/paseo/issues/128",
      },
    ]);

    // Hydrated liveRemote with authoritative PR + active service port + exited build script
    const hydratedItem = buildSidebarWorkspaceItem({
      hostId: "srv_m4",
      workspaceId: "ws_hydrated",
      hostName: "m4",
      teamCollabEnabledOnHost: true,
      projected: null,
      liveRemote: makeWorkspaceEntry("ws_hydrated", {
        title: "Fix #128 auth flow",
        diffStat: { additions: 42, deletions: 9 },
        setupStatus: "failed",
        statusEnteredAt: "2026-11-28T10:00:00.000Z",
        forge: "gitea",
        forgeWeb: { host: "http://gitea.local:3000", referenceRepository: "acme/paseo" },
        gitRuntime: {
          currentBranch: "fix/issue-128-auth",
          remoteUrl: "http://gitea.local:3000/acme/paseo.git",
          isDirty: false,
          aheadBehind: { ahead: 0, behind: 0 },
        },
        githubRuntime: {
          pullRequest: {
            number: 45,
            url: "http://gitea.local:3000/acme/paseo/pulls/45",
            title: "Fix auth",
            state: "OPEN",
            baseRefName: "main",
            headRefName: "fix/issue-128-auth",
            isMerged: false,
            mergeable: "CONFLICTING",
            checksStatus: "failure",
          },
        },
        scripts: [
          {
            scriptName: "web",
            type: "service",
            hostname: "localhost",
            port: 3000,
            localProxyUrl: "http://localhost:3000",
            proxyUrl: null,
            lifecycle: "running",
            health: "healthy",
            exitCode: null,
            terminalId: "term_1",
          },
          {
            scriptName: "build",
            type: "script",
            hostname: "localhost",
            port: 4000,
            proxyUrl: null,
            lifecycle: "stopped",
            health: null,
            exitCode: 0,
            terminalId: "term_2",
          },
        ],
      }),
      agentInfo,
      usage: null,
      hostPolicies: null,
      baseGuard: null,
      baseTriage: null,
      wsHandoff: null,
      wsBudget: null,
      pinned: false,
    });

    expect(hydratedItem.gitStateKnown).toBe(true);
    expect(hydratedItem.diffStat).toEqual({ additions: 42, deletions: 9 });
    expect(hydratedItem.setupStatus).toBe("failed");
    expect(hydratedItem.changeRequest).toMatchObject({
      forgeKind: "gitea",
      number: 45,
      state: "open",
      checksStatus: "failure",
      hasConflict: true,
      isAuthoritative: true,
    });
    expect(hydratedItem.servicePorts).toEqual([
      {
        scriptName: "web",
        port: 3000,
        proxyUrl: "http://localhost:3000",
        status: "healthy",
      },
    ]);
  });

  it("applies optimistic workspace note updates and rolls back cleanly on setMetadata failure", async () => {
    let shouldFailMetadata = false;
    const savedMetadataPatches: Array<Record<string, unknown>> = [];

    configureRemoteWorkspacesForTests({
      connect: () => ({
        workspaces: {
          list: (async () => ({
            entries: [],
            pageInfo: { hasMore: false, nextCursor: null },
            subscription: {
              subscribe: () => () => {},
              release: async () => {},
            },
          })) as RemoteWorkspaceHostClient["workspaces"]["list"],
          ref: () => ({
            setMetadata: async (patch) => {
              if (shouldFailMetadata) {
                throw new Error("Host daemon does not support entityMetadata");
              }
              savedMetadataPatches.push(patch);
            },
          }),
        },
        providers: {
          snapshot: async () => ({ entries: [] }),
          subscribe: () => () => {},
        },
      }),
    });

    const authMetadata = { "team-collab.note": "Initial authoritative note" };
    expect(resolveEffectiveWorkspaceNote("srv_m4", "ws_note", authMetadata)).toBe(
      "Initial authoritative note",
    );

    // 1. Successful note save
    const saved = await saveCrossHostWorkspaceNote("srv_m4", "ws_note", "  Waiting on auth API  ");
    expect(saved).toBe("Waiting on auth API");
    expect(savedMetadataPatches).toEqual([{ "team-collab.note": "Waiting on auth API" }]);
    expect(resolveEffectiveWorkspaceNote("srv_m4", "ws_note", authMetadata)).toBe(
      "Waiting on auth API",
    );

    // 2. Rejected setMetadata rolls back optimistic note to previous confirmed state and rethrows
    shouldFailMetadata = true;
    await expect(
      saveCrossHostWorkspaceNote("srv_m4", "ws_note", "Will fail on old daemon"),
    ).rejects.toThrow("Host daemon does not support entityMetadata");

    expect(resolveEffectiveWorkspaceNote("srv_m4", "ws_note", authMetadata)).toBe(
      "Waiting on auth API",
    );

    // 3. Rejected setMetadata with no prior optimistic note reverts to authoritative metadata
    shouldFailMetadata = true;
    await expect(
      saveCrossHostWorkspaceNote("srv_m4", "ws_fresh", "Rejected first write"),
    ).rejects.toThrow("Host daemon does not support entityMetadata");
    expect(resolveEffectiveWorkspaceNote("srv_m4", "ws_fresh", authMetadata)).toBe(
      "Initial authoritative note",
    );
  });

  it("applies optimistic workspace icon & color updates independently, rolls back on failure, and hydrates into SidebarWorkspaceItem", async () => {
    let shouldFailMetadata = false;
    const savedMetadataPatches: Array<Record<string, unknown>> = [];

    configureRemoteWorkspacesForTests({
      connect: () => ({
        workspaces: {
          list: (async () => ({
            entries: [],
            pageInfo: { hasMore: false, nextCursor: null },
            subscription: {
              subscribe: () => () => {},
              release: async () => {},
            },
          })) as RemoteWorkspaceHostClient["workspaces"]["list"],
          ref: () => ({
            setMetadata: async (patch) => {
              if (shouldFailMetadata) {
                throw new Error("Host daemon rejected appearance metadata");
              }
              savedMetadataPatches.push(patch);
            },
          }),
        },
        providers: {
          snapshot: async () => ({ entries: [] }),
          subscribe: () => () => {},
        },
      }),
    });

    const authMetadata = {
      "team-collab.icon": "Bug",
      "team-collab.color": "amber",
    };
    expect(resolveEffectiveWorkspaceIcon("srv_m4", "ws_app", authMetadata)).toBe("Bug");
    expect(resolveEffectiveWorkspaceColor("srv_m4", "ws_app", authMetadata)).toBe("amber");

    // 1. Update color only without touching icon
    const colorSaved = await saveCrossHostWorkspaceAppearance("srv_m4", "ws_app", {
      color: "sky",
    });
    expect(colorSaved).toEqual({ color: "sky" });
    expect(savedMetadataPatches).toEqual([{ "team-collab.color": "sky" }]);
    expect(resolveEffectiveWorkspaceIcon("srv_m4", "ws_app", authMetadata)).toBe("Bug");
    expect(resolveEffectiveWorkspaceColor("srv_m4", "ws_app", authMetadata)).toBe("sky");

    // 2. Update icon only while keeping optimistic color intact
    const iconSaved = await saveCrossHostWorkspaceAppearance("srv_m4", "ws_app", {
      icon: "Rocket",
    });
    expect(iconSaved).toEqual({ icon: "Rocket" });
    expect(savedMetadataPatches).toEqual([
      { "team-collab.color": "sky" },
      { "team-collab.icon": "Rocket" },
    ]);
    expect(resolveEffectiveWorkspaceIcon("srv_m4", "ws_app", authMetadata)).toBe("Rocket");
    expect(resolveEffectiveWorkspaceColor("srv_m4", "ws_app", authMetadata)).toBe("sky");

    // 3. Sidebar item hydration picks up optimistic icon & color
    const item = buildSidebarWorkspaceItem({
      hostId: "srv_m4",
      workspaceId: "ws_app",
      hostName: "m4",
      teamCollabEnabledOnHost: true,
      projected: null,
      liveRemote: makeWorkspaceEntry("ws_app", { metadata: authMetadata }),
      projectNameOverride: null,
      agentInfo: null,
      usage: null,
      hostPolicies: null,
      baseGuard: null,
      baseTriage: null,
      wsHandoff: null,
      wsBudget: null,
      pinned: false,
    });
    expect(item.icon).toBe("Rocket");
    expect(item.color).toBe("sky");

    // 4. Failed reset rolls back cleanly to prior confirmed optimistic values
    shouldFailMetadata = true;
    await expect(
      saveCrossHostWorkspaceAppearance("srv_m4", "ws_app", { icon: null, color: null }),
    ).rejects.toThrow("Host daemon rejected appearance metadata");
    expect(resolveEffectiveWorkspaceIcon("srv_m4", "ws_app", authMetadata)).toBe("Rocket");
    expect(resolveEffectiveWorkspaceColor("srv_m4", "ws_app", authMetadata)).toBe("sky");

    // 5. Successful atomic reset clears both icon & color
    shouldFailMetadata = false;
    const resetRes = await saveCrossHostWorkspaceAppearance("srv_m4", "ws_app", {
      icon: null,
      color: null,
    });
    expect(resetRes).toEqual({ icon: null, color: null });
    expect(resolveEffectiveWorkspaceIcon("srv_m4", "ws_app", authMetadata)).toBeNull();
    expect(resolveEffectiveWorkspaceColor("srv_m4", "ws_app", authMetadata)).toBeNull();
  });

  it("maintains module-level authoritative PR merge baseline, suppresses dismissed prompts, and prunes archived workspaces", async () => {
    resetTeamCollabHostRegistry();
    const makePrItem = (id: string, state: "open" | "merged", isAuthoritative = true) =>
      buildSidebarWorkspaceItem({
        hostId: "srv_m4",
        workspaceId: id,
        hostName: "m4",
        teamCollabEnabledOnHost: true,
        projected: null,
        liveRemote: isAuthoritative
          ? makeWorkspaceEntry(id, {
              githubRuntime: {
                pullRequest: {
                  number: id === "ws_hist" ? 10 : 88,
                  url: `https://github.com/acme/paseo/pull/${id === "ws_hist" ? 10 : 88}`,
                  title: `PR for ${id}`,
                  state: state.toUpperCase(),
                  baseRefName: "main",
                  headRefName: `feat/${id}`,
                  isMerged: state === "merged",
                },
              },
            })
          : null,
        agentInfo: null,
        usage: !isAuthoritative
          ? {
              workspaceId: id,
              turns: 1,
              inputTokens: 10,
              cachedInputTokens: 0,
              outputTokens: 10,
              totalCostUsd: 0.01,
              todayCostUsd: 0.01,
              commitCount: 0,
              lastTurnAt: null,
              lastPrUrl: `https://github.com/acme/paseo/pull/${id === "ws_hist" ? 10 : 88}`,
            }
          : null,
        hostPolicies: null,
        baseGuard: null,
        baseTriage: null,
        wsHandoff: null,
        wsBudget: null,
        pinned: false,
      });

    // Initial baseline: ws_hist already merged, ws_active open -> 0 prompts
    expect(
      reconcileModuleMergedPrPrompts([
        makePrItem("ws_hist", "merged"),
        makePrItem("ws_active", "open"),
      ]),
    ).toEqual([]);

    // Temporary disconnect / non-authoritative fallback -> preserves baseline, 0 prompts
    expect(reconcileModuleMergedPrPrompts([makePrItem("ws_active", "open", false)])).toEqual([]);

    // ws_active transitions open -> merged -> 1 prompt!
    const promptsAfterMerge = reconcileModuleMergedPrPrompts([
      makePrItem("ws_hist", "merged"),
      makePrItem("ws_active", "merged"),
    ]);
    expect(promptsAfterMerge).toHaveLength(1);
    expect(promptsAfterMerge[0].item.workspaceId).toBe("ws_active");

    // Re-evaluating with same merged state (e.g. closing & reopening mobile drawer) keeps single prompt without duplicating
    const promptsAfterReopen = reconcileModuleMergedPrPrompts([
      makePrItem("ws_hist", "merged"),
      makePrItem("ws_active", "merged"),
    ]);
    expect(promptsAfterReopen).toHaveLength(1);

    // Archiving / removing ws_active from items automatically prunes its prompt!
    expect(reconcileModuleMergedPrPrompts([makePrItem("ws_hist", "merged")])).toEqual([]);

    // If dismissed explicitly, never re-prompts
    reconcileModuleMergedPrPrompts([makePrItem("ws_second", "open")]);
    const secondMerged = reconcileModuleMergedPrPrompts([makePrItem("ws_second", "merged")]);
    expect(secondMerged).toHaveLength(1);
    dismissMergedPrPrompt(secondMerged[0].dismissKey);
    expect(reconcileModuleMergedPrPrompts([makePrItem("ws_second", "merged")])).toEqual([]);

    // Verify cross-host savedViews broadcast & soft-delete tombstone generation
    const savedPayloadsByHost = new Map<string, unknown>();
    const regA = registerTeamCollabHost({
      hostId: "srv_a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => ({
        hostId: "srv_a",
        members: [],
        policies: {
          enforceWorktreeOnCreate: true,
          blockUnclaimedGitCommitPush: true,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 90,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
        savedViews: [
          {
            id: "v1",
            name: "View One",
            query: "",
            facets: {
              statuses: [],
              hostIds: [],
              projectKeys: [],
              labels: [],
              prStates: [],
              botIds: [],
            },
            updatedAt: "2026-11-28T10:00:00.000Z",
          },
        ],
      }),
      saveSavedViews: async (views) => {
        savedPayloadsByHost.set("srv_a", views);
        return { savedViews: [...views] };
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });
    await regA.entry.fetchSnapshot();

    // Deleting v1 by passing [] generates a soft-delete tombstone and broadcasts to srv_a
    const visibleAfterDelete = await saveCrossHostSavedViews([]);
    expect(visibleAfterDelete).toEqual([]);
    const sentToA = savedPayloadsByHost.get("srv_a") as Array<{ id: string; deletedAt?: string }>;
    expect(sentToA).toHaveLength(1);
    expect(sentToA[0].id).toBe("v1");
    expect(Boolean(sentToA[0].deletedAt)).toBe(true);

    regA.dispose();
    resetTeamCollabHostRegistry();
    resetRemoteWorkspacesForTests();

    // Regression [HIGH #2]: deleting "z-temp" when 45 active + 10 older tombstones exist
    // must keep "z-temp"'s new tombstone in the 50-item payload so server LWW does not resurrect "z-temp"!
    const emptyFacets: SidebarFacetFilters = {
      statuses: [],
      hostIds: [],
      projectKeys: [],
      labels: [],
      prStates: [],
      botIds: [],
    };
    const active45: SavedSidebarView[] = Array.from({ length: 45 }, (_, idx) => ({
      id: `a_${String(idx).padStart(2, "0")}`,
      name: `Active ${idx}`,
      query: "",
      facets: emptyFacets,
      updatedAt: "2026-11-28T09:00:00.000Z",
    }));
    const oldTombs10: SavedSidebarView[] = Array.from({ length: 10 }, (_, idx) => ({
      id: `b_tomb_${String(idx).padStart(2, "0")}`,
      name: `Old Tomb ${idx}`,
      query: "",
      facets: emptyFacets,
      updatedAt: new Date(Date.parse("2026-11-20T00:00:00.000Z") + idx * 1000).toISOString(),
      deletedAt: new Date(Date.parse("2026-11-20T00:00:00.000Z") + idx * 1000).toISOString(),
    }));
    const activeZTemp: SavedSidebarView = {
      id: "z-temp",
      name: "Z Temp",
      query: "",
      facets: emptyFacets,
      updatedAt: "2026-11-28T10:00:00.000Z",
    };

    let hostPersistedViews: SavedSidebarView[] = [...active45, ...oldTombs10, activeZTemp];
    const regMany = registerTeamCollabHost({
      hostId: "srv_many",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => ({
        hostId: "srv_many",
        members: [],
        policies: {
          enforceWorktreeOnCreate: true,
          blockUnclaimedGitCommitPush: true,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 90,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
        savedViews: hostPersistedViews,
      }),
      saveSavedViews: async (incoming) => {
        // Simulate server LWW merge against hostPersistedViews (where "z-temp" was previously active)
        const byId = new Map(hostPersistedViews.map((v) => [v.id, v]));
        for (const inc of incoming) {
          const prev = byId.get(inc.id);
          if (!prev || Date.parse(inc.updatedAt) >= Date.parse(prev.updatedAt)) {
            byId.set(inc.id, inc);
          }
        }
        hostPersistedViews = Array.from(byId.values());
        return { savedViews: hostPersistedViews };
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });
    await regMany.entry.fetchSnapshot();

    // User deletes "z-temp", passing only the 45 remaining active views
    const visibleAfterZTempDelete = await saveCrossHostSavedViews(active45);
    expect(visibleAfterZTempDelete.some((v) => v.id === "z-temp")).toBe(false);
    expect(visibleAfterZTempDelete).toHaveLength(45);
    expect(hostPersistedViews.some((v) => v.id === "z-temp" && Boolean(v.deletedAt))).toBe(true);

    regMany.dispose();
    resetTeamCollabHostRegistry();
  });

  it("refreshes merged PR prompt snapshot when live running or git cleanliness state changes after merge", () => {
    const buildRunningOrIdleMergedItem = (opts: {
      prState: "OPEN" | "MERGED";
      running: boolean;
      gitDirty?: boolean;
    }) =>
      buildSidebarWorkspaceItem({
        hostId: "srv_m4",
        workspaceId: "ws_merge_race",
        hostName: "m4",
        teamCollabEnabledOnHost: true,
        projected: null,
        liveRemote: makeWorkspaceEntry("ws_merge_race", {
          metadata: {
            [TEAM_COLLAB_OWNER_META_KEY]: {
              id: "jerry",
              name: "Jerry",
              email: "jerry@acme.dev",
              kind: "member",
              assignedAt: "2026-12-01T00:00:00.000Z",
            },
          },
          gitRuntime: {
            isDirty: opts.gitDirty ?? false,
            aheadOfOrigin: 0,
            behindOfOrigin: 0,
            currentBranch: "feat/ws_merge_race",
          },
          githubRuntime: {
            pullRequest: {
              number: 1,
              url: "https://github.com/acme/paseo-team-collab/pull/1",
              title: "Add icons, screenshots, and tag rules",
              state: opts.prState,
              baseRefName: "main",
              headRefName: "feat/ws_merge_race",
              isMerged: opts.prState === "MERGED",
            },
          },
        }),
        agentInfo: {
          agentStatus: opts.running ? "running" : "idle",
          runningAgentCount: opts.running ? 1 : 0,
          runningMainCount: opts.running ? 1 : 0,
          runningSubagentCount: 0,
          provider: "antigravity",
          model: "gemini-4-hydrogen",
          thinkingOptionId: null,
          lastActivityAtMs: Date.parse(
            opts.running ? "2026-12-01T00:01:00.000Z" : "2026-12-01T00:02:00.000Z",
          ),
          fallbackOwner: null,
          backgroundWorkCount: 0,
          currentModeId: null,
        },
        usage: null,
        hostPolicies: null,
        baseGuard: null,
        baseTriage: null,
        wsHandoff: null,
        wsBudget: null,
        pinned: false,
      });

    // 1. Baseline: PR is open while agent is running -> no prompt yet
    expect(
      reconcileModuleMergedPrPrompts([
        buildRunningOrIdleMergedItem({ prState: "OPEN", running: true }),
      ]),
    ).toEqual([]);

    // 2. PR transitions to MERGED while agent is still finishing its turn -> captured as forbidden
    const mergedWhileRunning = reconcileModuleMergedPrPrompts([
      buildRunningOrIdleMergedItem({ prState: "MERGED", running: true }),
    ]);
    expect(mergedWhileRunning).toHaveLength(1);
    expect(classifyBatchArchiveCandidate(mergedWhileRunning[0].item, "jerry").tier).toBe(
      "forbidden",
    );

    // 3. Agent finishes turn (running -> idle) -> snapshot MUST refresh so Archive succeeds
    const afterAgentStopped = reconcileModuleMergedPrPrompts([
      buildRunningOrIdleMergedItem({ prState: "MERGED", running: false }),
    ]);
    expect(afterAgentStopped).toHaveLength(1);
    expect(afterAgentStopped[0].item.runningAgentCount).toBe(0);
    expect(classifyBatchArchiveCandidate(afterAgentStopped[0].item, "jerry")).toEqual({
      tier: "safe_clean_merged",
      riskReasons: [],
    });

    // 4. Worktree later becomes dirty -> snapshot MUST refresh so Archive requires manual confirmation
    const afterDirty = reconcileModuleMergedPrPrompts([
      buildRunningOrIdleMergedItem({ prState: "MERGED", running: false, gitDirty: true }),
    ]);
    expect(afterDirty).toHaveLength(1);
    expect(classifyBatchArchiveCandidate(afterDirty[0].item, "jerry")).toEqual({
      tier: "risky_manual",
      riskReasons: ["dirty_worktree"],
    });
  });

  it("ignores non-substantive activityAt, statusEnteredAt, and agent.updatedAt when computing recent activity", () => {
    const agentInfo = aggregateWorkspaceAgents([
      {
        id: "ag_main",
        parentAgentId: null,
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        thinkingOptionId: null,
        status: "idle",
        attentionReason: null,
        lastActivityAt: "2026-12-01T08:00:00.000Z",
        updatedAt: "2026-12-01T12:30:00.000Z",
        createdAt: "2026-12-01T07:00:00.000Z",
        owner: null,
      },
    ]);

    expect(agentInfo.lastActivityAtMs).toBe(Date.parse("2026-12-01T08:00:00.000Z"));

    const item = buildSidebarWorkspaceItem({
      hostId: "srv_m4",
      workspaceId: "ws_focus",
      hostName: "m4",
      teamCollabEnabledOnHost: true,
      projected: {
        id: "ws_focus",
        hostId: "srv_m4",
        title: "Focused workspace",
        defaultName: "focused",
        projectId: "proj_1",
        projectName: "Paseo",
        projectKind: "git",
        branch: "feat/test",
        directory: "/repo/.wt/focused",
        kind: "worktree",
        indicator: "done",
        labels: [],
        createdAt: "2026-12-01T07:00:00.000Z",
        lastPromptAt: "2026-12-01T09:00:00.000Z",
        statusEnteredAt: "2026-12-01T12:45:00.000Z",
      },
      liveRemote: makeWorkspaceEntry("ws_focus", {
        createdAt: "2026-12-01T07:00:00.000Z",
        activityAt: "2026-12-01T12:50:00.000Z",
        lastUserMessageAt: "2026-12-01T08:30:00.000Z",
        statusEnteredAt: "2026-12-01T12:45:00.000Z",
      }),
      agentInfo,
      usage: {
        workspaceId: "ws_focus",
        turns: 1,
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 50,
        totalCostUsd: 0.01,
        todayCostUsd: 0.01,
        commitCount: 0,
        lastTurnAt: "2026-12-01T09:15:00.000Z",
        lastPrUrl: null,
      },
      hostPolicies: null,
      baseGuard: null,
      baseTriage: null,
      wsHandoff: null,
      wsBudget: null,
      pinned: false,
    });

    expect(item.lastActivityAtMs).toBe(Date.parse("2026-12-01T09:15:00.000Z"));
  });

  it("falls back to createdAtMs before liveRemote.activityAt when no substantive activity exists", () => {
    const withCreatedAt = buildSidebarWorkspaceItem({
      hostId: "srv_m4",
      workspaceId: "ws_new",
      hostName: "m4",
      teamCollabEnabledOnHost: true,
      projected: null,
      liveRemote: makeWorkspaceEntry("ws_new", {
        createdAt: "2026-12-01T07:00:00.000Z",
        activityAt: "2026-12-01T12:50:00.000Z",
        lastUserMessageAt: null,
      }),
      agentInfo: null,
      usage: null,
      hostPolicies: null,
      baseGuard: null,
      baseTriage: null,
      wsHandoff: null,
      wsBudget: null,
      pinned: false,
    });

    expect(withCreatedAt.lastActivityAtMs).toBe(Date.parse("2026-12-01T07:00:00.000Z"));

    const withoutCreatedAt = buildSidebarWorkspaceItem({
      hostId: "srv_m4",
      workspaceId: "ws_external",
      hostName: "m4",
      teamCollabEnabledOnHost: true,
      projected: null,
      liveRemote: makeWorkspaceEntry("ws_external", {
        createdAt: undefined,
        activityAt: "2026-12-01T12:50:00.000Z",
        lastUserMessageAt: null,
      }),
      agentInfo: null,
      usage: null,
      hostPolicies: null,
      baseGuard: null,
      baseTriage: null,
      wsHandoff: null,
      wsBudget: null,
      pinned: false,
    });

    expect(withoutCreatedAt.lastActivityAtMs).toBe(Date.parse("2026-12-01T12:50:00.000Z"));
  });

  it("compares SidebarWorkspaceItem structurally for reference stability across updates", () => {
    const baseItem = buildSidebarWorkspaceItem({
      hostId: "srv_m4",
      workspaceId: "ws_stable",
      hostName: "m4",
      teamCollabEnabledOnHost: true,
      projected: null,
      liveRemote: makeWorkspaceEntry("ws_stable", {
        labels: ["WT", "backend"],
        gitRuntime: { currentBranch: "main" },
      }),
      agentInfo: null,
      usage: {
        workspaceId: "ws_stable",
        turns: 10,
        inputTokens: 1000,
        cachedInputTokens: 200,
        outputTokens: 300,
        totalCostUsd: 1.5,
        todayCostUsd: 0.42,
        commitCount: 2,
        lastTurnAt: "2026-12-01T09:15:00.000Z",
        lastPrUrl: null,
      },
      hostPolicies: null,
      baseGuard: null,
      baseTriage: null,
      wsHandoff: null,
      wsBudget: null,
      pinned: false,
    });

    const clonedEqualItem = buildSidebarWorkspaceItem({
      hostId: "srv_m4",
      workspaceId: "ws_stable",
      hostName: "m4",
      teamCollabEnabledOnHost: true,
      projected: null,
      liveRemote: makeWorkspaceEntry("ws_stable", {
        labels: ["WT", "backend"],
        gitRuntime: { currentBranch: "main" },
      }),
      agentInfo: null,
      usage: {
        workspaceId: "ws_stable",
        turns: 10,
        inputTokens: 1000,
        cachedInputTokens: 200,
        outputTokens: 300,
        totalCostUsd: 1.5,
        todayCostUsd: 0.42,
        commitCount: 2,
        lastTurnAt: "2026-12-01T09:15:00.000Z",
        lastPrUrl: null,
      },
      hostPolicies: null,
      baseGuard: null,
      baseTriage: null,
      wsHandoff: null,
      wsBudget: null,
      pinned: false,
    });

    expect(clonedEqualItem).not.toBe(baseItem);
    expect(sidebarWorkspaceItemsEqual(baseItem, clonedEqualItem)).toBe(true);

    const changedUsageItem = {
      ...clonedEqualItem,
      usage: {
        ...clonedEqualItem.usage!,
        turns: 11,
      },
    };
    expect(sidebarWorkspaceItemsEqual(baseItem, changedUsageItem)).toBe(false);
  });

  it("does not force unclaimed commitPushBlocked onto non-git directories during buildSidebarWorkspaceItem", () => {
    const item = buildSidebarWorkspaceItem({
      hostId: "srv_m4",
      workspaceId: "ws_plain_dir",
      hostName: "m4",
      teamCollabEnabledOnHost: true,
      projected: null,
      liveRemote: makeWorkspaceEntry("ws_plain_dir", {
        projectKind: "non_git",
        workspaceKind: "directory",
        metadata: {},
      }),
      agentInfo: null,
      usage: null,
      hostPolicies: {
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 30,
      },
      baseGuard: {
        workspaceId: "ws_plain_dir",
        isWorktree: false,
        isSharedMainCheckout: false,
        commitPushBlocked: false,
        blockReason: "none",
      },
      baseTriage: null,
      wsHandoff: null,
      wsBudget: null,
      pinned: false,
    });

    expect(item.guard).toEqual({
      workspaceId: "ws_plain_dir",
      isWorktree: false,
      isSharedMainCheckout: false,
      commitPushBlocked: false,
      blockReason: "none",
    });
  });

  it("advances lastInteractionAtMs only on human prompts, non-subagent triage user messages, and permission approvals", () => {
    const agentInfo = aggregateWorkspaceAgents([
      {
        id: "ag_main",
        parentAgentId: null,
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        thinkingOptionId: null,
        status: "idle",
        attentionReason: null,
        lastActivityAt: "2026-12-01T11:30:00.000Z",
        updatedAt: "2026-12-01T12:00:00.000Z",
        createdAt: "2026-12-01T07:00:00.000Z",
        owner: null,
      },
    ]);

    const item = buildSidebarWorkspaceItem({
      hostId: "srv_m4",
      workspaceId: "ws_human_vs_agent",
      hostName: "m4",
      teamCollabEnabledOnHost: true,
      projected: {
        id: "ws_human_vs_agent",
        hostId: "srv_m4",
        title: "Human vs Agent",
        defaultName: "human-vs-agent",
        projectId: "proj_1",
        projectName: "Paseo",
        projectKind: "git",
        branch: "feat/interact",
        directory: "/repo/.wt/interact",
        kind: "worktree",
        indicator: "done",
        labels: [],
        createdAt: "2026-12-01T07:00:00.000Z",
        lastPromptAt: "2026-12-01T09:00:00.000Z",
        statusEnteredAt: "2026-12-01T12:45:00.000Z",
      },
      liveRemote: makeWorkspaceEntry("ws_human_vs_agent", {
        createdAt: "2026-12-01T07:00:00.000Z",
        activityAt: "2026-12-01T12:55:00.000Z",
        lastUserMessageAt: "2026-12-01T08:30:00.000Z",
      }),
      agentInfo,
      usage: {
        workspaceId: "ws_human_vs_agent",
        turns: 2,
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 50,
        totalCostUsd: 0.01,
        todayCostUsd: 0.01,
        commitCount: 0,
        lastTurnAt: "2026-12-01T11:45:00.000Z",
        lastPrUrl: null,
      },
      hostPolicies: null,
      baseGuard: null,
      baseTriage: {
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        unreadCount: 0,
        delegatedRunningCount: 0,
        totalActionableCount: 0,
        topUrgencyBadge: null,
        cacheWarmth: null,
        handoff: null,
        budgetStatus: null,
        lastUserMessageAt: "2026-12-01T09:30:00.000Z",
      },
      wsHandoff: null,
      wsBudget: null,
      wsInteraction: {
        workspaceId: "ws_human_vs_agent",
        lastPermissionAt: "2026-12-01T10:15:00.000Z",
      },
      pinned: false,
    });

    // Agent/usage activity is at 11:45, but human interaction stays at 10:15 (permission approval)
    expect(item.lastActivityAtMs).toBe(Date.parse("2026-12-01T11:45:00.000Z"));
    expect(item.lastInteractionAtMs).toBe(Date.parse("2026-12-01T10:15:00.000Z"));

    // Falling back to createdAtMs when only agent turns/activity exist (no human prompt or approval)
    const botItem = buildSidebarWorkspaceItem({
      hostId: "srv_m4",
      workspaceId: "ws_bot_only",
      hostName: "m4",
      teamCollabEnabledOnHost: true,
      projected: null,
      liveRemote: makeWorkspaceEntry("ws_bot_only", {
        createdAt: "2026-12-01T06:00:00.000Z",
        activityAt: "2026-12-01T12:55:00.000Z",
        lastUserMessageAt: null,
      }),
      agentInfo,
      usage: {
        workspaceId: "ws_bot_only",
        turns: 1,
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 50,
        totalCostUsd: 0.01,
        todayCostUsd: 0.01,
        commitCount: 0,
        lastTurnAt: "2026-12-01T12:40:00.000Z",
        lastPrUrl: null,
      },
      hostPolicies: null,
      baseGuard: null,
      baseTriage: null,
      wsHandoff: null,
      wsBudget: null,
      wsInteraction: null,
      pinned: false,
    });
    expect(botItem.lastActivityAtMs).toBe(Date.parse("2026-12-01T12:40:00.000Z"));
    expect(botItem.lastInteractionAtMs).toBe(Date.parse("2026-12-01T06:00:00.000Z"));

    // Subagent triage lastUserMessageAt must not pollute workspace human interaction timestamp
    const baseTriageItem = {
      hostId: "srv_m4",
      hostLabel: "m4",
      basicMode: false,
      parentAgentId: null,
      activeChildCount: 0,
      title: "Agent",
      provider: "claude",
      model: "sonnet-4",
      branch: "feat/interact",
      status: "running" as const,
      owner: null,
      stage: "running" as const,
      priority: 50,
      attentionReason: null,
      requiresAttention: false,
      stopKind: null,
      asksUser: false,
      nudgeKind: null,
      nudgeQuote: null,
      quotaResetAt: null,
      liveIssue: null,
      todoProgress: null,
      pendingPermissions: [],
      promptPreview: null,
      resultSummary: null,
      changedFiles: null,
      toolCallCount: 0,
      prUrl: null,
      cacheWarmth: null,
      lastActivityAt: "2026-12-01T12:50:00.000Z",
      lastTurnEndedAt: null,
      activeTurnId: "turn_1",
      isRead: true,
      isSnoozed: false,
      snoozeUntil: null,
      acknowledgedIssueKey: null,
    };
    const triageSummary = buildTriageSummaryByWorkspaceKey({
      items: [
        {
          ...baseTriageItem,
          agentId: "ag_sub",
          parentAgentId: "ag_main",
          workspaceId: "ws_sub_test",
          isSubagent: true,
          lastUserMessageAt: "2026-12-01T12:50:00.000Z",
        },
        {
          ...baseTriageItem,
          agentId: "ag_main",
          workspaceId: "ws_sub_test",
          isSubagent: false,
          priority: 40,
          lastUserMessageAt: "2026-12-01T08:00:00.000Z",
        },
      ],
      cacheWarmth: [],
    });
    expect(triageSummary.get(makeWorkspaceKey("srv_m4", "ws_sub_test"))?.lastUserMessageAt).toBe(
      "2026-12-01T08:00:00.000Z",
    );

    // Structural comparator detects lastInteractionAtMs changes
    const updatedInteractionItem = {
      ...item,
      lastInteractionAtMs: Date.parse("2026-12-01T11:00:00.000Z"),
    };
    expect(sidebarWorkspaceItemsEqual(item, updatedInteractionItem)).toBe(false);
  });

  it("merges dual-source botAttribution with legacy host fallback and fail-closed personal bot privacy", () => {
    const metadataBot = {
      botId: "release-bot",
      botName: "Release Bot",
      botShortName: "Rel",
      botScope: "team" as const,
      ownerMemberId: "alice",
      teamSlug: "release",
      dispatchedAt: "2026-12-01T08:00:00.000Z",
      source: "create_workspace" as const,
    };

    // Dual-source merge: active SQLite participant overrides initial metadata bot as primary
    const merged = buildSidebarWorkspaceItem({
      hostId: "srv_m4",
      workspaceId: "ws_dual",
      hostName: "m4",
      teamCollabEnabledOnHost: true,
      projected: null,
      liveRemote: makeWorkspaceEntry("ws_dual", {
        metadata: {
          [TEAM_COLLAB_OWNER_META_KEY]: {
            id: "alice",
            name: "Alice",
            email: "alice@acme.example",
            kind: "member",
            assignedAt: "2026-12-01T08:00:00.000Z",
          },
          [TEAM_COLLAB_DISPATCHED_BOT_META_KEY]: metadataBot,
        },
      }),
      projectNameOverride: "app",
      agentInfo: null,
      usage: null,
      hostPolicies: { ...DEFAULT_TEAM_COLLAB_SETTINGS },
      baseGuard: null,
      baseTriage: null,
      wsHandoff: null,
      wsBudget: null,
      serverBotBrief: {
        workspaceId: "ws_dual",
        participants: [
          {
            botId: "qa-bot",
            botName: "QA Bot",
            botShortName: "QA",
            color: "emerald",
            hasActiveAgent: true,
            activeAgentLastActivityAt: "2026-12-01T10:00:00.000Z",
            hasActiveTask: false,
            activeTaskUpdatedAt: null,
            firstSeenAt: "2026-12-01T09:00:00.000Z",
            lastActivityAt: "2026-12-01T10:00:00.000Z",
            isDeleted: false,
          },
          {
            botId: "alice-private",
            botName: "Alice Private",
            hasActiveAgent: true,
            activeAgentLastActivityAt: "2026-12-01T11:00:00.000Z",
            hasActiveTask: false,
            activeTaskUpdatedAt: null,
            firstSeenAt: "2026-12-01T09:30:00.000Z",
            lastActivityAt: "2026-12-01T11:00:00.000Z",
            isDeleted: false,
          },
        ],
      },
      botCatalogById: new Map([
        [
          "release-bot",
          {
            botId: "release-bot",
            name: "Release Bot",
            shortName: "Rel",
            scope: "team",
            ownerMemberId: "alice",
            teamSlug: "release",
          },
        ],
        [
          "qa-bot",
          {
            botId: "qa-bot",
            name: "QA Bot",
            shortName: "QA",
            color: "emerald",
            scope: "team",
            ownerMemberId: "alice",
            teamSlug: "release",
          },
        ],
        [
          "alice-private",
          {
            botId: "alice-private",
            name: "Alice Private",
            scope: "personal",
            ownerMemberId: "alice",
            teamSlug: null,
          },
        ],
      ]),
      botCatalogKnown: true,
      actingMemberId: "carol",
      actingMemberTeams: ["release"],
      pinned: false,
    });
    expect(merged.botAttribution?.primaryBotId).toBe("qa-bot");
    expect(merged.botAttribution?.otherBots.map((b) => b.botId)).toEqual(["release-bot"]);

    // Legacy host (no serverBotBrief, unknown catalog) falls back to metadata
    const legacy = buildSidebarWorkspaceItem({
      hostId: "srv_old",
      workspaceId: "ws_legacy",
      hostName: "old",
      teamCollabEnabledOnHost: true,
      projected: null,
      liveRemote: makeWorkspaceEntry("ws_legacy", {
        metadata: { [TEAM_COLLAB_DISPATCHED_BOT_META_KEY]: metadataBot },
      }),
      projectNameOverride: "app",
      agentInfo: null,
      usage: null,
      hostPolicies: { ...DEFAULT_TEAM_COLLAB_SETTINGS },
      baseGuard: null,
      baseTriage: null,
      wsHandoff: null,
      wsBudget: null,
      serverBotBrief: null,
      botCatalogById: null,
      botCatalogKnown: false,
      actingMemberId: "carol",
      actingMemberTeams: ["release"],
      pinned: false,
    });
    expect(legacy.botAttribution?.primaryBotId).toBe("release-bot");
  });

  it("H3 refreshes host snapshots immediately when actingMemberId changes", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const fetchCalls: Array<string | null | undefined> = [];
    const baseSnap = {
      hostId: "srv_h3",
      members: [],
      policies: { ...DEFAULT_TEAM_COLLAB_SETTINGS },
      memberToday: [],
      workspaceUsage: [],
      workspaceGuards: [],
      labelColors: [],
      savedViews: [],
      memberPrefs: [],
    };
    const reg = registerTeamCollabHost({
      hostId: "srv_h3",
      latestSnapshot: baseSnap,
      latestSnapshotActorKey: "alice",
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      assignWorkspace: async (wsId) => ({
        workspaceId: wsId,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async (_ids, options) => {
        fetchCalls.push(options?.actorMemberId);
        return baseSnap;
      },
    });

    function Probe({ actor }: { actor: string | null }) {
      usePeriodicHostSnapshotRefresh(30_000, actor);
      return null;
    }

    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(Probe, { actor: "alice" }));
      });
      expect(fetchCalls).toEqual([]);

      await act(async () => {
        renderer.update(React.createElement(Probe, { actor: "bob" }));
      });
      expect(fetchCalls).toEqual(["bob"]);
    } finally {
      await act(async () => {
        renderer?.unmount();
      });
      reg.dispose();
    }
  });

  it("HIGH-2 blocks cross-actor leakage when latestSnapshot is pending or federatedTriage lags a frame", async () => {
    const aliceHostSnap = {
      hostId: "srv_iso",
      members: [],
      policies: { ...DEFAULT_TEAM_COLLAB_SETTINGS },
      memberToday: [],
      workspaceUsage: [],
      workspaceGuards: [],
      workspaceBots: [
        {
          workspaceId: "ws_priv",
          participants: [
            {
              botId: "alice-secret-bot",
              botName: "Alice Secret",
              hasActiveAgent: true,
              activeAgentLastActivityAt: "2026-12-01T10:00:00.000Z",
              hasActiveTask: false,
              activeTaskUpdatedAt: null,
              firstSeenAt: "2026-12-01T09:00:00.000Z",
              lastActivityAt: "2026-12-01T10:00:00.000Z",
              isDeleted: false,
            },
          ],
        },
      ],
      botCatalog: [
        {
          botId: "alice-secret-bot",
          name: "Alice Secret",
          scope: "personal" as const,
          ownerMemberId: "alice",
        },
      ],
      labelColors: [],
      savedViews: [],
      memberPrefs: [],
    };
    const reg = registerTeamCollabHost({
      hostId: "srv_iso",
      latestSnapshot: aliceHostSnap,
      latestSnapshotActorKey: "alice",
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      assignWorkspace: async (wsId) => ({
        workspaceId: wsId,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => aliceHostSnap,
      fetchTriageSnapshot: async (input) => ({
        hostId: "srv_iso",
        revision: "rev_2",
        unchanged: true,
        generatedAt: "2026-12-01T10:01:00.000Z",
        readerKey: input?.readerKey ?? "member:bob",
        monitorActive: true,
        items: [],
        handoffs: [],
        cacheWarmth: [],
        budgetStatuses: [],
        counts: {
          permission: 0,
          question: 0,
          error: 0,
          liveIssue: 0,
          handoff: 0,
          unread: 0,
          running: 0,
          delegatedRunning: 0,
          totalActionable: 0,
        },
      }),
    });

    try {
      const laggingTriage = {
        items: [],
        handoffs: [],
        cacheWarmth: [],
        budgetStatuses: [],
        counts: {
          permission: 0,
          question: 0,
          error: 0,
          liveIssue: 0,
          handoff: 0,
          unread: 0,
          running: 0,
          delegatedRunning: 0,
          totalActionable: 0,
        },
        hostStatuses: [],
        degradedHosts: [],
        snapshotsByHost: new Map(),
        workspaceBotsByHost: new Map([
          ["srv_iso", new Map([["ws_priv", aliceHostSnap.workspaceBots[0]!]])],
        ]),
        botCatalogByHost: new Map([["srv_iso", aliceHostSnap.botCatalog]]),
        readerMemberId: "alice",
      };

      // Switched to bob before latestSnapshot returns and while federatedTriage lags 1 frame on alice
      const bobMaps = extractActorScopedHostBotMaps({
        teamHosts: [reg.entry],
        federatedTriage: laggingTriage,
        actingMemberId: "bob",
      });
      expect(bobMaps.workspaceBotsByHostAndWs.size).toBe(0);
      expect(bobMaps.botCatalogByHost.size).toBe(0);
      expect(bobMaps.botCatalogKnownByHost.get("srv_iso")).toBe(true);

      const bobItem = buildSidebarWorkspaceItem({
        hostId: "srv_iso",
        workspaceId: "ws_priv",
        hostName: "iso",
        teamCollabEnabledOnHost: true,
        projected: null,
        liveRemote: makeWorkspaceEntry("ws_priv", {
          metadata: {
            [TEAM_COLLAB_DISPATCHED_BOT_META_KEY]: {
              botId: "alice-secret-bot",
              botName: "Alice Secret",
              botScope: "team",
              ownerMemberId: "alice",
              teamSlug: "release",
              dispatchedAt: "2026-12-01T08:00:00.000Z",
              source: "create_workspace",
            },
          },
        }),
        projectNameOverride: "app",
        agentInfo: null,
        usage: null,
        hostPolicies: { ...DEFAULT_TEAM_COLLAB_SETTINGS },
        baseGuard: null,
        baseTriage: null,
        wsHandoff: null,
        wsBudget: null,
        serverBotBrief: bobMaps.workspaceBotsByHostAndWs.get("srv_iso")?.get("ws_priv") ?? null,
        botCatalogById: bobMaps.botCatalogByHostAndId.get("srv_iso") ?? null,
        botCatalogKnown: bobMaps.botCatalogKnownByHost.get("srv_iso") ?? false,
        actingMemberId: "bob",
        actingMemberTeams: ["release"],
        pinned: false,
      });
      expect(bobItem.botAttribution).toBeNull();

      // Anonymous view MUST NOT accept a triage frame missing readerMemberId
      const anonMaps = extractActorScopedHostBotMaps({
        teamHosts: [reg.entry],
        federatedTriage: { ...laggingTriage, readerMemberId: undefined },
        actingMemberId: null,
      });
      expect(anonMaps.workspaceBotsByHostAndWs.size).toBe(0);
      expect(anonMaps.botCatalogByHost.size).toBe(0);

      // fetchFederatedTriageSnapshot never reuses mismatched previousSnap even when unchanged=true
      const triageRes = await fetchFederatedTriageSnapshot({
        hosts: [reg.entry],
        memberId: "bob",
        previousByHost: new Map([
          [
            "srv_iso",
            {
              hostId: "srv_iso",
              revision: "rev_1",
              unchanged: false,
              generatedAt: "2026-12-01T10:00:00.000Z",
              readerKey: "member:alice",
              monitorActive: true,
              items: [],
              handoffs: [],
              cacheWarmth: [],
              budgetStatuses: [],
              workspaceBots: aliceHostSnap.workspaceBots,
              botCatalog: aliceHostSnap.botCatalog,
              counts: laggingTriage.counts,
            },
          ],
        ]),
      });
      expect(triageRes.readerMemberId).toBe("bob");
      expect(triageRes.workspaceBotsByHost?.size ?? 0).toBe(0);
      expect(triageRes.botCatalogByHost?.size ?? 0).toBe(0);
    } finally {
      reg.dispose();
    }
  });

  it("splits waiting_permission from needs_input in aggregateWorkspaceAgents and legacy projected snapshots", () => {
    const baseAgent = {
      id: "ag-1",
      parentAgentId: null,
      provider: "claude",
      model: "claude-sonnet-4-5",
      thinkingOptionId: null,
      status: "idle" as const,
      attentionReason: null,
      lastActivityAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      createdAt: "2026-12-01T09:00:00.000Z",
      owner: null,
    };
    expect(
      aggregateWorkspaceAgents([{ ...baseAgent, attentionReason: "permission" }]).agentStatus,
    ).toBe("waiting_permission");
    for (const reason of ["question", "asks_user", "input"] as const) {
      expect(
        aggregateWorkspaceAgents([{ ...baseAgent, attentionReason: reason as never }]).agentStatus,
      ).toBe("needs_input");
    }

    const baseProjected = {
      id: "ws-legacy",
      hostId: "h1",
      title: "Legacy WS",
      name: "legacy",
      defaultName: "legacy",
      projectId: "proj-1",
      projectName: "acme/app",
      projectKind: "git" as const,
      kind: "worktree" as const,
      branch: "main",
      directory: "/tmp/legacy",
      indicator: "needs_input" as const,
      labels: [],
      createdAt: "2026-12-01T09:00:00.000Z",
      lastPromptAt: "2026-12-01T10:00:00.000Z",
      statusEnteredAt: "2026-12-01T10:00:00.000Z",
    };
    const common = {
      hostId: "h1",
      workspaceId: "ws-legacy",
      hostName: "Host 1",
      teamCollabEnabledOnHost: true,
      projected: baseProjected,
      liveRemote: null,
      agentInfo: null,
      usage: null,
      hostPolicies: null,
      baseGuard: null,
      wsHandoff: null,
      wsBudget: null,
      pinned: false,
    };
    expect(
      buildSidebarWorkspaceItem({
        ...common,
        baseTriage: {
          permissionCount: 1,
          questionCount: 0,
          errorCount: 0,
          liveIssueCount: 0,
          unreadCount: 0,
          delegatedRunningCount: 0,
          totalActionableCount: 1,
          topUrgencyBadge: { kind: "permission", tone: "warning", count: 1 },
          cacheWarmth: null,
          handoff: null,
          budgetStatus: null,
        },
      }).agentStatus,
    ).toBe("waiting_permission");
    expect(
      buildSidebarWorkspaceItem({
        ...common,
        baseTriage: null,
      }).agentStatus,
    ).toBe("needs_input");
  });
});
