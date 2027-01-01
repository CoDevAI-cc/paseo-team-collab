import React, { act } from "react";
import { StyleSheet } from "react-native";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
import type {
  BotGraphBotThreadSummary,
  BotGraphTopologyBotNode,
  BotGraphTopologyPayload,
  BotThreadSummary,
} from "../shared/contracts.js";
import { BotGraphDetailDrawer } from "../client/bot-graph-detail-drawer.js";
import {
  ACTIVE_DELEGATION_STATUSES,
  classifyDrawerThreadGroup,
  computeDrawerThreadCounts,
  filterAndSortDrawerThreads,
  isDrawerThreadOver48h,
  isThreadSettledDelegationCandidate,
  THREAD_OVER_48H_MS,
  type DrawerThreadMetadata,
} from "../client/bot-graph-drawer-threads-section.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { buildShowcaseBotTopology } from "../preview/showcase.js";
import {
  capturePlatformAndWindow,
  restorePlatformAndWindow,
  setPlatformOs,
} from "./helpers/rnw-test-utils.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const localeBox = vi.hoisted(() => ({ current: "zh-CN" as "en" | "zh-CN" }));
const toastShowSpy = vi.hoisted(() => vi.fn());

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
  const MockScrollView = ReactMod.forwardRef<
    { scrollTo: () => void },
    Record<string, unknown> & { children?: React.ReactNode }
  >(({ children, ...rest }, ref) => {
    ReactMod.useImperativeHandle(ref, () => ({ scrollTo: () => {} }), []);
    return ReactMod.createElement("MockScrollView", rest, children as React.ReactNode);
  });
  return {
    Icon: ({ name }: { name?: string }) =>
      ReactMod.createElement(RnMod.View, { testID: `icon-${name ?? "svg"}` }),
    Loading: () => ReactMod.createElement(RnMod.View, { testID: "loading" }),
    ScrollView: MockScrollView,
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    Modal: Object.assign(
      ({ children, open, title }: { open?: boolean; title?: string; children?: React.ReactNode }) =>
        open
          ? ReactMod.createElement(
              RnMod.View,
              { testID: "mock-modal" },
              title ? ReactMod.createElement(RnMod.Text, null, title) : null,
              children,
            )
          : null,
      {
        Content: ({ children, ...rest }: { children?: React.ReactNode }) =>
          ReactMod.createElement(RnMod.View, rest, children),
      },
    ),
    copyText: () => {},
    useToast: () => ({ show: toastShowSpy }),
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

const BASE_ISO = "2026-12-31T08:00:00.000Z";
const BASE_MS = Date.parse(BASE_ISO);

function pastIso(minutesAgo: number): string {
  return new Date(BASE_MS - minutesAgo * 60_000).toISOString();
}

function makeThread(
  overrides: Partial<BotGraphBotThreadSummary> & { threadId: string },
): BotGraphBotThreadSummary {
  return {
    botId: "acme-ops",
    agentId: "ag-ops",
    title: overrides.threadId,
    kind: "human",
    lifecycleState: "active",
    runtimeStatus: "idle",
    isPrimary: false,
    needsReply: false,
    waitingSince: null,
    waitingDurationMs: null,
    lastActivityAt: pastIso(30),
    ...overrides,
  };
}

function makeFullThreadMeta(
  thr: BotGraphBotThreadSummary,
  extra?: Partial<BotThreadSummary>,
): BotThreadSummary {
  return {
    threadId: thr.threadId,
    botId: thr.botId,
    agentId: thr.agentId,
    title: thr.title,
    isPrimary: thr.isPrimary,
    createdByMemberId: "acme-owner",
    createdAt: thr.lastActivityAt,
    lastActivityAt: thr.lastActivityAt,
    archivedAt: null,
    archivedReason: null,
    kind: thr.kind,
    pinnedAt: null,
    delegationSettledAt: null,
    ...extra,
  };
}

function findByTestId(root: ReactTestInstance, testID: string): ReactTestInstance {
  const match = root.findAll((n) => n.props?.testID === testID)[0];
  if (!match) {
    throw new Error(`Unable to find testID=${testID}`);
  }
  return match;
}

function maybeFindByTestId(root: ReactTestInstance, testID: string): ReactTestInstance | null {
  return root.findAll((n) => n.props?.testID === testID)[0] ?? null;
}

function collectText(node: ReactTestInstance): string[] {
  const out: string[] = [];
  const walk = (cur: ReactTestInstance | string) => {
    if (typeof cur === "string") {
      if (cur.trim()) out.push(cur);
      return;
    }
    if (!cur || !cur.children) return;
    cur.children.forEach((child) => walk(child as ReactTestInstance | string));
  };
  walk(node);
  return out;
}

async function flush() {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function buildFixture() {
  const tAction = makeThread({
    threadId: "thr-action",
    title: "Approve token rotation",
    isPrimary: true,
    runtimeStatus: "needs_input",
    needsReply: true,
    waitingSince: pastIso(90),
    waitingDurationMs: 90 * 60_000,
    lastActivityAt: pastIso(20),
  });
  const tRunning = makeThread({
    threadId: "thr-run",
    title: "Sync runner digests",
    kind: "delegation",
    runtimeStatus: "delegation_waiting",
    waitingSince: pastIso(15),
    waitingDurationMs: 15 * 60_000,
    lastActivityAt: pastIso(10),
  });
  const tSettledOld = makeThread({
    threadId: "thr-settled-old",
    title: "Old settled delegation",
    kind: "delegation",
    lifecycleState: "ready_to_archive",
    runtimeStatus: "idle",
    lastActivityAt: pastIso(72 * 60),
  });
  const tSettledFresh = makeThread({
    threadId: "thr-settled-fresh",
    title: "Fresh settled delegation",
    kind: "delegation",
    lifecycleState: "ready_to_archive",
    runtimeStatus: "idle",
    lastActivityAt: pastIso(120),
  });
  const tHumanReady = makeThread({
    threadId: "thr-human-ready",
    title: "Resolved human handoff",
    kind: "human",
    lifecycleState: "ready_to_archive",
    runtimeStatus: "idle",
    lastActivityAt: pastIso(60 * 60),
  });
  const tOtherPinned = makeThread({
    threadId: "thr-other-pinned",
    title: "Pinned runbook checklist",
    kind: "human",
    lifecycleState: "active",
    runtimeStatus: "unread",
    lastActivityAt: pastIso(180),
  });

  const threads = [tAction, tRunning, tSettledOld, tSettledFresh, tHumanReady, tOtherPinned];
  const fullThreads: BotThreadSummary[] = [
    makeFullThreadMeta(tAction),
    makeFullThreadMeta(tRunning),
    makeFullThreadMeta(tSettledOld, { delegationSettledAt: pastIso(72 * 60) }),
    makeFullThreadMeta(tSettledFresh, { delegationSettledAt: pastIso(120) }),
    makeFullThreadMeta(tHumanReady),
    makeFullThreadMeta(tOtherPinned, { pinnedAt: pastIso(60) }),
  ];

  const bot: BotGraphTopologyBotNode = {
    nodeKey: "bot:acme-ops",
    botId: "acme-ops",
    name: "Acme Release Ops",
    shortName: "OPS",
    scope: "team",
    hidden: false,
    teamSlug: "acme-ops",
    avatar: { kind: "preset", presetId: "ops", color: "orange" },
    avatarDataUri: null,
    status: "needs_input",
    activeTaskCount: 1,
    driftAlertTaskCount: 0,
    waitingPermissionCount: 0,
    activeThreadCount: threads.length,
    needsReplyThreadCount: 1,
    threadSummaries: threads.slice(0, 5),
    extraThreads: threads.slice(5),
    primaryThreadId: tAction.threadId,
    primaryAgentId: "ag-ops",
    pendingPermissions: [],
    pendingPermissionEntries: [],
    relatedTaskIds: ["tsk-ops-1"],
  };

  const topology: BotGraphTopologyPayload = {
    hostId: "mac-studio-01",
    hostName: "Acme Studio",
    generatedAt: BASE_ISO,
    mode: "live",
    includeHidden: false,
    needsReplyBotCount: 1,
    needsReplyThreadCount: 1,
    members: [],
    triggers: [],
    bots: [bot],
    workspaceGroups: [],
    edges: [
      {
        edgeKey: "e:coo->thr-run",
        kind: "delegation",
        layer: "active",
        fromNodeKey: "bot:acme-coo",
        toNodeKey: "thread:thr-run",
        count: 1,
        severity: "normal",
        rootTaskIds: ["tsk-ops-1"],
        items: [
          {
            kind: "delegation",
            id: "del-run-1",
            title: "Sync runner digests delegation",
            status: "running",
            rootTaskId: "tsk-ops-1",
            createdAt: pastIso(15),
          },
        ],
      },
    ],
    rootTaskChoices: [],
    tasks: [
      {
        nodeKey: "task:tsk-ops-1",
        taskId: "tsk-ops-1",
        rootTaskId: "tsk-ops-1",
        threadId: "thr-action",
        ownerBotId: "acme-ops",
        title: "Rotate staging token",
        status: "blocked",
        driftState: "none",
        executorKind: "bot",
        delegationDepth: 0,
        delegationDepthLimitReached: false,
        delegationRunCount: 1,
        reopenCount: 0,
        isExpanded: true,
      },
    ],
    threads: [],
    handoffTargets: [],
    autoFolded: false,
    hiddenHistoryEdgeCount: 0,
    foldedThreadCount: 0,
    foldedTaskCount: 0,
  };

  return { bot, topology, threads, fullThreads };
}

describe("PR-B drawer triage helpers & UI governance", () => {
  const snap = capturePlatformAndWindow();

  afterEach(() => {
    localeBox.current = "zh-CN";
    toastShowSpy.mockClear();
    resetTeamCollabHostRegistry();
    restorePlatformAndWindow(snap);
  });

  it("classifies 4 groups, detects >48h, computes exact settled batch count, and filters/sorts", () => {
    const { threads } = buildFixture();
    const metaById: Record<string, DrawerThreadMetadata> = {
      "thr-settled-old": {
        pinnedAt: null,
        delegationSettledAt: pastIso(72 * 60),
        archivedAt: null,
        isPrimary: false,
        kind: "delegation",
      },
      "thr-settled-fresh": {
        pinnedAt: null,
        delegationSettledAt: pastIso(120),
        archivedAt: null,
        isPrimary: false,
        kind: "delegation",
      },
      "thr-human-ready": {
        pinnedAt: null,
        delegationSettledAt: null,
        archivedAt: null,
        isPrimary: false,
        kind: "human",
      },
    };

    expect(classifyDrawerThreadGroup(threads[0]!)).toBe("action_needed");
    expect(classifyDrawerThreadGroup(threads[1]!)).toBe("running");
    expect(classifyDrawerThreadGroup(threads[2]!, metaById["thr-settled-old"])).toBe("archivable");
    expect(classifyDrawerThreadGroup(threads[4]!, metaById["thr-human-ready"])).toBe("archivable");
    expect(classifyDrawerThreadGroup(threads[5]!)).toBe("other");

    expect(isDrawerThreadOver48h(threads[2]!, BASE_MS, metaById["thr-settled-old"])).toBe(true);
    expect(isDrawerThreadOver48h(threads[3]!, BASE_MS, metaById["thr-settled-fresh"])).toBe(false);
    expect(THREAD_OVER_48H_MS).toBe(48 * 60 * 60 * 1000);

    const counts = computeDrawerThreadCounts(threads, metaById, BASE_MS);
    expect(counts).toEqual({
      total: 6,
      actionNeeded: 1,
      running: 1,
      archivable: 3,
      over48h: 2,
      other: 1,
      settledBatchCount: 2,
      settledOutsideListCount: 0,
      humanReadyCount: 1,
    });

    const searched = filterAndSortDrawerThreads(threads, metaById, {
      query: "rotation",
      filter: "all",
      sort: "waiting_longest",
      referenceMs: BASE_MS,
    });
    expect(searched.map((x) => x.threadId)).toEqual(["thr-action"]);

    const over48h = filterAndSortDrawerThreads(threads, metaById, {
      query: "",
      filter: "over_48h",
      sort: "waiting_longest",
      referenceMs: BASE_MS,
    });
    expect(over48h.map((x) => x.threadId)).toEqual(["thr-settled-old", "thr-human-ready"]);

    const byRecent = filterAndSortDrawerThreads(threads, metaById, {
      query: "",
      filter: "all",
      sort: "recent_activity",
      referenceMs: BASE_MS,
    });
    expect(byRecent[0]?.threadId).toBe("thr-run");
    expect(byRecent[byRecent.length - 1]?.threadId).toBe("thr-settled-old");

    const byWait = filterAndSortDrawerThreads(threads, metaById, {
      query: "",
      filter: "all",
      sort: "waiting_longest",
      referenceMs: BASE_MS,
    });
    expect(byWait[0]?.threadId).toBe("thr-action");
    expect(byWait[1]?.threadId).toBe("thr-run");
  });

  it("renders 4 groups with archivable collapsed/dimmed, unified summary strip, search/filter empty state & clear action", async () => {
    setPlatformOs("web");
    const { bot, topology, fullThreads } = buildFixture();
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(async () => ({}) as never),
      fetchSnapshot: vi.fn(async () => ({}) as never),
      getBot: vi.fn(async () => ({
        found: true,
        summary: {
          hostId: "mac-studio-01",
          status: "needs_input" as const,
          unreadCount: 0,
          activeThreadCount: fullThreads.length,
          canEdit: true,
          threads: fullThreads,
          bot: { id: bot.botId, name: bot.name } as never,
        } as never,
      })),
      updateBotThread: vi.fn(async () => {
        throw new Error("unexpected");
      }),
      batchArchiveBotThreads: vi.fn(async () => {
        throw new Error("unexpected");
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      latestSnapshot: null,
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topology}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ compact: false, platform: "web" }}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });

    // Unified summary strip
    const summaryText = collectText(
      findByTestId(tree.root, "bot-graph-drawer-bot-threads-summary"),
    ).join("");
    expect(summaryText).toContain("待处理 1 · 可归档 3");

    // 4 groups exist; archivable is collapsed by default with >48h hint
    expect(findByTestId(tree.root, "bot-graph-drawer-threads-group-action_needed")).toBeDefined();
    expect(findByTestId(tree.root, "bot-graph-drawer-threads-group-running")).toBeDefined();
    expect(findByTestId(tree.root, "bot-graph-drawer-threads-group-archivable")).toBeDefined();
    expect(findByTestId(tree.root, "bot-graph-drawer-threads-group-other")).toBeDefined();
    expect(maybeFindByTestId(tree.root, "bot-graph-drawer-thread-row-thr-settled-old")).toBeNull();
    expect(
      collectText(findByTestId(tree.root, "bot-graph-drawer-threads-archivable-over48h-hint")).join(
        "",
      ),
    ).toContain("2 条 >48h");

    // Expand archivable -> dimmed style + >48h badge visible
    await act(async () => {
      findByTestId(tree.root, "bot-graph-drawer-threads-group-toggle-archivable").props.onPress();
      await flush();
    });
    const oldRow = findByTestId(tree.root, "bot-graph-drawer-thread-row-thr-settled-old");
    expect((StyleSheet.flatten(oldRow.props.style) as { opacity?: number }).opacity).toBeLessThan(
      1,
    );
    expect(
      findByTestId(tree.root, "bot-graph-drawer-thread-over48h-thr-settled-old"),
    ).toBeDefined();

    // Unmatched search -> empty state + clear button restores rows
    await act(async () => {
      findByTestId(tree.root, "bot-graph-drawer-threads-search").props.onChangeText(
        "no-such-thread",
      );
      await flush();
    });
    expect(findByTestId(tree.root, "bot-graph-drawer-threads-filter-empty")).toBeDefined();
    await act(async () => {
      findByTestId(tree.root, "bot-graph-drawer-threads-clear-filters").props.onPress();
      await flush();
    });
    expect(maybeFindByTestId(tree.root, "bot-graph-drawer-threads-filter-empty")).toBeNull();
    expect(findByTestId(tree.root, "bot-graph-drawer-thread-row-thr-action")).toBeDefined();
  });

  it("supports direct pin/unpin, nudge cooldown countdown, and all 4 confirm modals with exact copy & error refresh", async () => {
    setPlatformOs("web");
    const { bot, topology, fullThreads } = buildFixture();
    const onMutated = vi.fn();
    const updateBotThread = vi.fn(async (input) => ({
      ok: true,
      thread: fullThreads[0]!,
      activeThreads: fullThreads.map((thr) =>
        thr.threadId === input.threadId && input.pinned !== undefined
          ? { ...thr, pinnedAt: input.pinned ? BASE_ISO : null }
          : thr,
      ),
      archivedThreads: [],
    }));
    const batchArchiveBotThreads = vi.fn(async () => ({
      ok: true,
      archivedThreadIds: ["thr-settled-old", "thr-settled-fresh"],
      failed: [],
      activeThreads: fullThreads.filter(
        (thr) => thr.threadId !== "thr-settled-old" && thr.threadId !== "thr-settled-fresh",
      ),
      archivedThreads: [],
    }));
    const nudgeBotDelegation = vi.fn(async () => ({
      ok: true,
      found: true,
      delegation: null,
      action: "nudged" as const,
      retryAfterMs: 30_000,
      delivered: true,
    }));
    const cancelBotDelegation = vi.fn(async () => ({
      ok: true,
      found: true,
      delegation: null,
      canceled: true,
      alreadyTerminal: false,
    }));
    const getBotTask = vi.fn(async () => ({
      found: true,
      canEdit: true,
      detail: {
        task: {
          taskId: "tsk-ops-1",
          rootTaskId: "tsk-ops-1",
          title: "Rotate staging token",
          status: "blocked",
          ownerBotId: "acme-ops",
          createdAt: BASE_ISO,
          updatedAt: "2026-12-31T07:59:00.000Z",
        },
        events: [],
        links: [],
        childTasks: [],
        deliverables: [],
        completedItems: [],
        delegations: [],
        outboundDelegations: [],
        decisions: [],
      } as never,
    }));
    const taskAction = vi.fn(async () => ({
      ok: true,
      task: {} as never,
      action: "close" as const,
      previousStatus: "blocked" as const,
      previousOwnerBotId: "acme-ops",
      eventId: "evt-1",
      replayed: false,
    }));

    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(async () => ({}) as never),
      fetchSnapshot: vi.fn(async () => ({}) as never),
      getBot: vi.fn(async () => ({
        found: true,
        summary: {
          hostId: "mac-studio-01",
          status: "needs_input" as const,
          unreadCount: 0,
          activeThreadCount: fullThreads.length,
          canEdit: true,
          threads: fullThreads,
          bot: { id: bot.botId, name: bot.name } as never,
        } as never,
      })),
      updateBotThread,
      batchArchiveBotThreads,
      nudgeBotDelegation,
      cancelBotDelegation,
      getBotTask,
      taskAction,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      latestSnapshot: null,
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topology}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ compact: false, platform: "web" }}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={onMutated}
        />,
      );
      await flush();
    });

    // 1. Direct unpin (no modal)
    await act(async () => {
      findByTestId(tree.root, "bot-graph-drawer-pin-thread-thr-other-pinned").props.onPress();
      await flush();
    });
    expect(updateBotThread).toHaveBeenCalledWith({
      botId: "acme-ops",
      threadId: "thr-other-pinned",
      actorMemberId: "acme-owner",
      pinned: false,
    });
    expect(maybeFindByTestId(tree.root, "mock-modal")).toBeNull();

    // 2. Direct nudge -> shows cooldown countdown & disables button
    await act(async () => {
      findByTestId(tree.root, "bot-graph-drawer-nudge-thread-thr-run").props.onPress();
      await flush();
    });
    expect(nudgeBotDelegation).toHaveBeenCalledWith({
      delegationId: "del-run-1",
      actorMemberId: "acme-owner",
    });
    const nudgeBtn = findByTestId(tree.root, "bot-graph-drawer-nudge-thread-thr-run");
    expect(nudgeBtn.props.disabled).toBe(true);
    expect(collectText(nudgeBtn).join("")).toMatch(/\d+s 冷却/);
    expect(nudgeBtn.props.accessibilityLabel).toMatch(/催办冷却中，剩余 \d+ 秒/);

    // 3. Batch archive settled modal shows exact settled count (2) + extra non-delegation note (1)
    await act(async () => {
      findByTestId(tree.root, "bot-graph-drawer-batch-archive-btn").props.onPress();
      await flush();
    });
    const batchText = collectText(findByTestId(tree.root, "bot-graph-threads-confirm-text")).join(
      "",
    );
    expect(batchText).toContain("2 条已完结委派线程");
    expect(batchText).toContain("1 条非委派可归档线程");
    await act(async () => {
      findByTestId(tree.root, "bot-graph-threads-confirm-submit-btn").props.onPress();
      await flush();
    });
    expect(batchArchiveBotThreads).toHaveBeenCalledWith({
      botId: "acme-ops",
      actorMemberId: "acme-owner",
      mode: { kind: "settled" },
      reason: "user",
    });

    // 4. Close task modal passes expectedUpdatedAt from getBotTask
    await act(async () => {
      findByTestId(tree.root, "bot-graph-drawer-close-task-thr-action").props.onPress();
      await flush();
    });
    expect(
      collectText(findByTestId(tree.root, "bot-graph-threads-confirm-text")).join(""),
    ).toContain("Rotate staging token");
    await act(async () => {
      findByTestId(tree.root, "bot-graph-threads-confirm-submit-btn").props.onPress();
      await flush();
    });
    expect(taskAction).toHaveBeenCalledWith({
      actorMemberId: "acme-owner",
      taskId: "tsk-ops-1",
      action: "close",
      expectedUpdatedAt: "2026-12-31T07:59:00.000Z",
    });

    // 5. Cancel delegation modal
    await act(async () => {
      findByTestId(tree.root, "bot-graph-drawer-cancel-del-thr-run").props.onPress();
      await flush();
    });
    expect(
      collectText(findByTestId(tree.root, "bot-graph-threads-confirm-text")).join(""),
    ).toContain("Sync runner digests delegation");
    await act(async () => {
      findByTestId(tree.root, "bot-graph-threads-confirm-submit-btn").props.onPress();
      await flush();
    });
    expect(cancelBotDelegation).toHaveBeenCalledWith({
      delegationId: "del-run-1",
      actorMemberId: "acme-owner",
    });

    // 6. Single thread archive RPC conflict shows visible error and refreshes
    updateBotThread.mockRejectedValueOnce(new Error("CONFLICT_STALE_VERSION"));
    const mutatedBeforeErr = onMutated.mock.calls.length;
    await act(async () => {
      findByTestId(tree.root, "bot-graph-drawer-archive-thread-thr-other-pinned").props.onPress();
      await flush();
    });
    await act(async () => {
      findByTestId(tree.root, "bot-graph-threads-confirm-submit-btn").props.onPress();
      await flush();
    });
    expect(findByTestId(tree.root, "bot-graph-threads-confirm-error")).toBeDefined();
    expect(findByTestId(tree.root, "bot-graph-drawer-threads-error")).toBeDefined();
    expect(onMutated.mock.calls.length).toBeGreaterThan(mutatedBeforeErr);
  });

  it("shows honest transition banner & show-all action on edge drawer and keeps cc_v3 showcase 4-group coverage", async () => {
    setPlatformOs("web");
    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const opsBot = topo.bots.find((b) => b.botId === "acme-ops")!;
    const opsThreads = [...opsBot.threadSummaries, ...opsBot.extraThreads];
    const opsGroups = new Set(opsThreads.map((thr) => classifyDrawerThreadGroup(thr)));
    expect(opsGroups.has("action_needed")).toBe(true);
    expect(opsGroups.has("running")).toBe(true);
    expect(opsGroups.has("archivable")).toBe(true);
    expect(opsGroups.has("other")).toBe(true);

    const edge = topo.edges.find((e) => e.edgeKey === "e:coo->ops")!;
    expect(edge.items.length).toBeGreaterThan(0);

    const onClearEdgeFilter = vi.fn();
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "edge", edge }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topo}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ compact: false, platform: "web" }}
          onClose={() => {}}
          onClearEdgeFilter={onClearEdgeFilter}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });

    const notice = findByTestId(tree.root, "bot-graph-drawer-edge-only-notice");
    expect(collectText(notice).join("")).toContain("仅显示该连线派发项");
    await act(async () => {
      findByTestId(tree.root, "bot-graph-drawer-edge-show-all-btn").props.onPress();
    });
    expect(onClearEdgeFilter).toHaveBeenCalledTimes(1);
  });

  it("covers R1 #2/#3: excludes unsafe states & active delegations from settled count, counts outside-list settled threads, and treats needs_input/waiting_permission as active", async () => {
    expect(ACTIVE_DELEGATION_STATUSES.has("needs_input")).toBe(true);
    expect(ACTIVE_DELEGATION_STATUSES.has("waiting_permission")).toBe(true);

    const thrDelegWaiting = makeThread({
      threadId: "thr-dw",
      kind: "delegation",
      lifecycleState: "ready_to_archive",
      runtimeStatus: "delegation_waiting",
    });
    const thrNeedsInput = makeThread({
      threadId: "thr-ni",
      kind: "delegation",
      lifecycleState: "ready_to_archive",
      runtimeStatus: "needs_input",
      needsReply: true,
    });
    const thrError = makeThread({
      threadId: "thr-err",
      kind: "delegation",
      lifecycleState: "ready_to_archive",
      runtimeStatus: "error",
    });
    const thrClean = makeThread({
      threadId: "thr-clean",
      kind: "delegation",
      lifecycleState: "ready_to_archive",
      runtimeStatus: "idle",
    });
    const baseMeta: DrawerThreadMetadata = {
      pinnedAt: null,
      delegationSettledAt: pastIso(60),
      archivedAt: null,
      isPrimary: false,
      kind: "delegation",
    };

    expect(isThreadSettledDelegationCandidate(thrDelegWaiting, baseMeta)).toBe(false);
    expect(isThreadSettledDelegationCandidate(thrNeedsInput, baseMeta)).toBe(false);
    expect(isThreadSettledDelegationCandidate(thrError, baseMeta)).toBe(false);
    expect(isThreadSettledDelegationCandidate(thrClean, baseMeta, true)).toBe(false);
    expect(
      isThreadSettledDelegationCandidate(thrClean, { ...baseMeta, lastTurnAsksUser: true }),
    ).toBe(true);
    expect(isThreadSettledDelegationCandidate(thrClean, baseMeta)).toBe(true);

    // Extra settled delegation outside drawer slice is counted in settledBatchCount
    const counts = computeDrawerThreadCounts(
      [thrDelegWaiting, thrClean],
      {
        "thr-dw": baseMeta,
        "thr-clean": baseMeta,
        "thr-outside-51": { ...baseMeta, liveStatus: "idle" },
      },
      BASE_MS,
    );
    expect(counts.settledBatchCount).toBe(2);
    expect(counts.settledOutsideListCount).toBe(1);

    // Edge delegations with needs_input and waiting_permission render nudge/cancel buttons
    setPlatformOs("web");
    const { bot, topology, fullThreads } = buildFixture();
    const tPerm = makeThread({
      threadId: "thr-perm-del",
      title: "Permission delegation",
      kind: "delegation",
      runtimeStatus: "waiting_permission",
    });
    const tInput = makeThread({
      threadId: "thr-input-del",
      title: "Needs input delegation",
      kind: "delegation",
      runtimeStatus: "needs_input",
      needsReply: true,
    });
    const botWithDels: BotGraphTopologyBotNode = {
      ...bot,
      activeThreadCount: 2,
      threadSummaries: [tPerm, tInput],
      extraThreads: [],
    };
    const topoWithDels: BotGraphTopologyPayload = {
      ...topology,
      bots: [botWithDels],
      edges: [
        {
          edgeKey: "e:perm",
          kind: "delegation",
          layer: "active",
          fromNodeKey: "bot:acme-coo",
          toNodeKey: "thread:thr-perm-del",
          count: 1,
          severity: "danger",
          rootTaskIds: [],
          items: [
            {
              kind: "delegation",
              id: "del-perm",
              title: "Perm del",
              status: "waiting_permission",
              rootTaskId: null,
              createdAt: pastIso(5),
            },
          ],
        },
        {
          edgeKey: "e:input",
          kind: "delegation",
          layer: "active",
          fromNodeKey: "bot:acme-coo",
          toNodeKey: "thread:thr-input-del",
          count: 1,
          severity: "warning",
          rootTaskIds: [],
          items: [
            {
              kind: "delegation",
              id: "del-input",
              title: "Input del",
              status: "needs_input",
              rootTaskId: null,
              createdAt: pastIso(5),
            },
          ],
        },
      ],
    };

    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(async () => ({}) as never),
      fetchSnapshot: vi.fn(async () => ({}) as never),
      getBot: vi.fn(async () => ({
        found: true,
        summary: {
          hostId: "mac-studio-01",
          status: "needs_input" as const,
          unreadCount: 0,
          activeThreadCount: fullThreads.length + 1,
          canEdit: true,
          threads: [
            makeFullThreadMeta(tPerm),
            makeFullThreadMeta(tInput),
            makeFullThreadMeta(thrClean, { delegationSettledAt: pastIso(60) }),
          ],
          bot: { id: bot.botId, name: bot.name } as never,
        } as never,
      })),
      batchArchiveBotThreads: vi.fn(async () => ({
        ok: true,
        archivedThreadIds: [],
        failed: [],
        activeThreads: [makeFullThreadMeta(tPerm), makeFullThreadMeta(tInput)],
        archivedThreads: [],
      })),
      nudgeBotDelegation: vi.fn(async () => ({
        ok: true,
        found: true,
        delegation: null,
        action: "nudged" as const,
      })),
      cancelBotDelegation: vi.fn(async () => ({
        ok: true,
        found: true,
        delegation: null,
        canceled: true,
        alreadyTerminal: false,
      })),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      latestSnapshot: null,
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: botWithDels }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topoWithDels}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ compact: false, platform: "web" }}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });

    expect(findByTestId(tree.root, "bot-graph-drawer-nudge-thread-thr-perm-del")).toBeDefined();
    expect(findByTestId(tree.root, "bot-graph-drawer-cancel-del-thr-perm-del")).toBeDefined();
    expect(findByTestId(tree.root, "bot-graph-drawer-nudge-thread-thr-input-del")).toBeDefined();
    expect(findByTestId(tree.root, "bot-graph-drawer-cancel-del-thr-input-del")).toBeDefined();

    // Outside-list settled thread note shown in batch modal + empty batch result emits warn toast (not green)
    await act(async () => {
      findByTestId(tree.root, "bot-graph-drawer-batch-archive-btn").props.onPress();
      await flush();
    });
    expect(
      collectText(findByTestId(tree.root, "bot-graph-threads-confirm-text")).join(""),
    ).toContain("其中 1 条不在当前展示列表中");
    await act(async () => {
      findByTestId(tree.root, "bot-graph-threads-confirm-submit-btn").props.onPress();
      await flush();
    });
    expect(
      collectText(findByTestId(tree.root, "bot-graph-drawer-threads-error")).join(""),
    ).toContain("没有符合条件的已完结委派线程");
    expect(toastShowSpy).toHaveBeenCalledWith(
      "没有符合条件的已完结委派线程",
      expect.objectContaining({ variant: "warning" }),
    );
  });

  it("covers R1 #1/#4/#5: guards cross-bot async writes, avoids double archive deduction, and freezes expectedUpdatedAt on close_task open", async () => {
    setPlatformOs("web");
    const { bot, topology, fullThreads } = buildFixture();
    let resolveStalePin!: (val: unknown) => void;
    const stalePinPromise = new Promise((resolve) => {
      resolveStalePin = resolve;
    });

    const botB: BotGraphTopologyBotNode = {
      ...bot,
      nodeKey: "bot:acme-cto",
      botId: "acme-cto",
      name: "Acme CTO",
      activeThreadCount: 1,
      threadSummaries: [
        makeThread({
          threadId: "thr-cto-1",
          botId: "acme-cto",
          title: "CTO thread",
          isPrimary: true,
        }),
      ],
      extraThreads: [],
    };

    const updateBotThread = vi.fn(
      (input: { botId: string; threadId: string; pinned?: boolean }) => {
        if (input.botId === "acme-ops" && input.pinned !== undefined) {
          return stalePinPromise as never;
        }
        return Promise.resolve({
          ok: true,
          thread: fullThreads[0]!,
          activeThreads:
            input.botId === "acme-cto"
              ? [makeFullThreadMeta(botB.threadSummaries[0]!)]
              : fullThreads.filter((thr) => thr.threadId !== input.threadId),
          archivedThreads: [],
        });
      },
    );

    let getBotTaskCall = 0;
    const getBotTask = vi.fn(async () => {
      getBotTaskCall += 1;
      return {
        found: true,
        canEdit: true,
        detail: {
          task: {
            taskId: "tsk-ops-1",
            rootTaskId: "tsk-ops-1",
            title: "Rotate staging token",
            status: "blocked",
            ownerBotId: "acme-ops",
            createdAt: BASE_ISO,
            updatedAt:
              getBotTaskCall === 1 ? "2026-12-31T07:50:00.000Z" : "2026-12-31T07:59:00.000Z",
          },
          events: [],
          links: [],
          childTasks: [],
          deliverables: [],
          completedItems: [],
          delegations: [],
          outboundDelegations: [],
          decisions: [],
        } as never,
      };
    });
    const taskAction = vi.fn(async () => ({
      ok: true,
      task: {} as never,
      action: "close" as const,
      previousStatus: "blocked" as const,
      previousOwnerBotId: "acme-ops",
      eventId: "evt-1",
      replayed: false,
    }));

    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(async () => ({}) as never),
      fetchSnapshot: vi.fn(async () => ({}) as never),
      getBot: vi.fn(async (input) => ({
        found: true,
        summary: {
          hostId: "mac-studio-01",
          status: "idle" as const,
          unreadCount: 0,
          activeThreadCount: input.botId === "acme-cto" ? 1 : fullThreads.length,
          canEdit: true,
          threads:
            input.botId === "acme-cto"
              ? [makeFullThreadMeta(botB.threadSummaries[0]!)]
              : fullThreads,
          bot: { id: input.botId, name: input.botId } as never,
        } as never,
      })),
      updateBotThread,
      getBotTask,
      taskAction,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      latestSnapshot: null,
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topology}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ compact: false, platform: "web" }}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });

    // #5 Frozen expectedUpdatedAt: modal captures v1 even if backend moves to v2 before confirm submit
    await act(async () => {
      findByTestId(tree.root, "bot-graph-drawer-close-task-thr-action").props.onPress();
      await flush();
    });
    // Simulate backend update while modal is open
    await act(async () => {
      await getBotTask();
    });
    await act(async () => {
      findByTestId(tree.root, "bot-graph-threads-confirm-submit-btn").props.onPress();
      await flush();
    });
    expect(taskAction).toHaveBeenCalledWith({
      actorMemberId: "acme-owner",
      taskId: "tsk-ops-1",
      action: "close",
      expectedUpdatedAt: "2026-12-31T07:50:00.000Z",
    });

    // #4 No double deduction after snapshot updates with archived thread removed
    await act(async () => {
      findByTestId(tree.root, "bot-graph-drawer-archive-thread-thr-other-pinned").props.onPress();
      await flush();
    });
    await act(async () => {
      findByTestId(tree.root, "bot-graph-threads-confirm-submit-btn").props.onPress();
      await flush();
    });
    expect(
      collectText(findByTestId(tree.root, "bot-graph-drawer-bot-threads-count")).join(""),
    ).toBe("5");
    const nextBot: BotGraphTopologyBotNode = {
      ...bot,
      activeThreadCount: 5,
      threadSummaries: bot.threadSummaries.filter((t) => t.threadId !== "thr-other-pinned"),
      extraThreads: bot.extraThreads.filter((t) => t.threadId !== "thr-other-pinned"),
    };
    await act(async () => {
      tree.update(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: nextBot }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={{ ...topology, generatedAt: "2026-12-31T08:01:00.000Z", bots: [nextBot] }}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ compact: false, platform: "web" }}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    expect(
      collectText(findByTestId(tree.root, "bot-graph-drawer-bot-threads-count")).join(""),
    ).toBe("5");

    // #1 Stale async pin from Bot A must not emit toast or pollute Bot B after switching
    toastShowSpy.mockClear();
    await act(async () => {
      findByTestId(tree.root, "bot-graph-drawer-pin-thread-thr-action").props.onPress();
    });
    await act(async () => {
      tree.update(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: botB }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={{ ...topology, bots: [botB] }}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ compact: false, platform: "web" }}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });
    await act(async () => {
      resolveStalePin({
        ok: true,
        thread: fullThreads[0]!,
        activeThreads: fullThreads,
        archivedThreads: [],
      });
      await flush();
    });
    expect(toastShowSpy).not.toHaveBeenCalled();
    expect(findByTestId(tree.root, "bot-graph-drawer-pin-thread-thr-cto-1").props.disabled).toBe(
      false,
    );
  });

  it("covers R1 #6/#7: hides write actions when canEdit=false, hydrates >12 active task threads in waves, and disables group toggle under active filter", async () => {
    setPlatformOs("web");
    const { bot, topology, fullThreads } = buildFixture();

    // Read-only bot hides write buttons while preserving Open
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(async () => ({}) as never),
      fetchSnapshot: vi.fn(async () => ({}) as never),
      getBot: vi.fn(async () => ({
        found: true,
        summary: {
          hostId: "mac-studio-01",
          status: "needs_input" as const,
          unreadCount: 0,
          activeThreadCount: fullThreads.length,
          canEdit: false,
          threads: fullThreads,
          bot: { id: bot.botId, name: bot.name } as never,
        } as never,
      })),
      updateBotThread: vi.fn(async () => {
        throw new Error("should not call");
      }),
      batchArchiveBotThreads: vi.fn(async () => {
        throw new Error("should not call");
      }),
      nudgeBotDelegation: vi.fn(async () => {
        throw new Error("should not call");
      }),
      cancelBotDelegation: vi.fn(async () => {
        throw new Error("should not call");
      }),
      taskAction: vi.fn(async () => {
        throw new Error("should not call");
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      latestSnapshot: null,
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topology}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ compact: false, platform: "web" }}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });

    expect(findByTestId(tree.root, "bot-graph-drawer-open-bot-thread-thr-action")).toBeDefined();
    expect(maybeFindByTestId(tree.root, "bot-graph-drawer-batch-archive-btn")).toBeNull();
    expect(maybeFindByTestId(tree.root, "bot-graph-drawer-pin-thread-thr-action")).toBeNull();
    expect(maybeFindByTestId(tree.root, "bot-graph-drawer-nudge-thread-thr-run")).toBeNull();
    expect(maybeFindByTestId(tree.root, "bot-graph-drawer-cancel-del-thr-run")).toBeNull();
    expect(maybeFindByTestId(tree.root, "bot-graph-drawer-close-task-thr-action")).toBeNull();

    // #7 Group header toggle is disabled while filter is active
    await act(async () => {
      findByTestId(tree.root, "bot-graph-drawer-threads-filter-over_48h").props.onPress();
      await flush();
    });
    expect(
      findByTestId(tree.root, "bot-graph-drawer-threads-group-toggle-archivable").props.disabled,
    ).toBe(true);

    // #6 Wave hydration covers >12 active task threads (14 threads -> #13 and #14 hydrated)
    const manyThreads = Array.from({ length: 14 }, (_, idx) =>
      makeThread({
        threadId: `thr-many-${idx + 1}`,
        title: `Task thread ${idx + 1}`,
        runtimeStatus: "running",
      }),
    );
    const manyTasks = manyThreads.map((thr, idx) => ({
      nodeKey: `task:tsk-many-${idx + 1}`,
      taskId: `tsk-many-${idx + 1}`,
      rootTaskId: `tsk-many-${idx + 1}`,
      threadId: thr.threadId,
      ownerBotId: "acme-ops",
      title: `Task ${idx + 1}`,
      status: "in_progress" as const,
      driftState: "none" as const,
      executorKind: "bot" as const,
      delegationDepth: 0,
      delegationDepthLimitReached: false,
      delegationRunCount: 1,
      reopenCount: 0,
      isExpanded: true,
    }));
    const getBotTaskWave = vi.fn(async (input: { taskId: string }) => ({
      found: true,
      canEdit: true,
      detail: {
        task: {
          taskId: input.taskId,
          rootTaskId: input.taskId,
          title: input.taskId,
          status: "in_progress",
          ownerBotId: "acme-ops",
          createdAt: BASE_ISO,
          updatedAt: BASE_ISO,
        },
        events: [],
        links: [],
        childTasks: [],
        deliverables: [],
        completedItems: [],
        delegations: [
          {
            delegationId: `del-${input.taskId}`,
            callerAgentId: "ag-coo",
            botId: "acme-ops",
            botThreadId: input.taskId.replace("tsk-", "thr-"),
            botAgentId: "ag-ops",
            status: "running",
            attemptIndex: 1,
            callbackDelivered: false,
            createdAt: BASE_ISO,
            updatedAt: BASE_ISO,
          },
        ],
        outboundDelegations: [],
        decisions: [],
      } as never,
    }));

    resetTeamCollabHostRegistry();
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(async () => ({}) as never),
      fetchSnapshot: vi.fn(async () => ({}) as never),
      getBot: vi.fn(async () => ({
        found: true,
        summary: {
          hostId: "mac-studio-01",
          status: "running" as const,
          unreadCount: 0,
          activeThreadCount: 14,
          canEdit: true,
          threads: manyThreads.map((t) => makeFullThreadMeta(t)),
          bot: { id: "acme-ops", name: "Acme Release Ops" } as never,
        } as never,
      })),
      getBotTask: getBotTaskWave,
      nudgeBotDelegation: vi.fn(async () => ({
        ok: true,
        found: true,
        delegation: null,
        action: "nudged" as const,
      })),
      cancelBotDelegation: vi.fn(async () => ({
        ok: true,
        found: true,
        delegation: null,
        canceled: true,
        alreadyTerminal: false,
      })),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      latestSnapshot: null,
    });

    const waveBot: BotGraphTopologyBotNode = {
      ...bot,
      botId: "acme-ops",
      activeThreadCount: 14,
      threadSummaries: manyThreads.slice(0, 10),
      extraThreads: manyThreads.slice(10),
    };
    const waveTopo: BotGraphTopologyPayload = {
      ...topology,
      bots: [waveBot],
      edges: [],
      tasks: manyTasks,
    };

    let waveTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      waveTree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot: waveBot }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={waveTopo}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ compact: false, platform: "web" }}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
      await flush();
      await flush();
    });

    expect(getBotTaskWave).toHaveBeenCalledTimes(14);
    expect(findByTestId(waveTree.root, "bot-graph-drawer-nudge-thread-thr-many-14")).toBeDefined();
    expect(findByTestId(waveTree.root, "bot-graph-drawer-cancel-del-thr-many-14")).toBeDefined();
  });

  it("covers R2 #1/#2/#3: retries failed wave hydration, cancels slow loadingVersion modal safely, and avoids pre-getBot write flash", async () => {
    setPlatformOs("web");
    const { bot, topology, fullThreads } = buildFixture();

    // 1) Pre-getBot pending state hides write buttons (zero flash for read-only members)
    let resolveBot!: (val: unknown) => void;
    const pendingBotPromise = new Promise((resolve) => {
      resolveBot = resolve;
    });

    let resolveVersionFetch!: (val: unknown) => void;
    let firstTaskCall = true;
    const getBotTask = vi.fn(async (input: { taskId: string }) => {
      if (input.taskId === "tsk-ops-1" && firstTaskCall) {
        firstTaskCall = false;
        // Transient rejection during initial wave hydration must NOT permanently mark hydrated
        throw new Error("transient network error");
      }
      return await new Promise((resolve) => {
        resolveVersionFetch = resolve;
      });
    });

    resetTeamCollabHostRegistry();
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(async () => ({}) as never),
      fetchSnapshot: vi.fn(async () => ({}) as never),
      getBot: vi.fn(() => pendingBotPromise as never),
      getBotTask: getBotTask as never,
      updateBotThread: vi.fn(async () => {
        throw new Error("unexpected");
      }),
      batchArchiveBotThreads: vi.fn(async () => {
        throw new Error("unexpected");
      }),
      taskAction: vi.fn(async () => {
        throw new Error("unexpected");
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      latestSnapshot: null,
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "bot", bot }}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topology}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ compact: false, platform: "web" }}
          onClose={() => {}}
          onOpenTaskFlow={() => {}}
          onLocateInTopology={() => {}}
          onPermissionCompleted={() => {}}
        />,
      );
      await flush();
    });

    // Before getBot resolves, write controls stay hidden
    expect(maybeFindByTestId(tree.root, "bot-graph-drawer-batch-archive-btn")).toBeNull();
    expect(maybeFindByTestId(tree.root, "bot-graph-drawer-pin-thread-thr-action")).toBeNull();

    // Resolve getBot with canEdit=true
    await act(async () => {
      resolveBot({
        found: true,
        summary: {
          hostId: "mac-studio-01",
          status: "needs_input" as const,
          unreadCount: 0,
          activeThreadCount: fullThreads.length,
          canEdit: true,
          threads: fullThreads,
          bot: { id: bot.botId, name: bot.name } as never,
        },
      });
      await flush();
    });
    expect(findByTestId(tree.root, "bot-graph-drawer-batch-archive-btn")).toBeDefined();

    // Open close_task modal -> since initial wave rejected, it retries getBotTask cleanly
    await act(async () => {
      findByTestId(tree.root, "bot-graph-drawer-close-task-thr-action").props.onPress();
    });
    expect(findByTestId(tree.root, "bot-graph-threads-confirm-modal")).toBeDefined();
    expect(getBotTask).toHaveBeenCalledTimes(2);

    // Cancel while loadingVersion is in flight -> slow response MUST NOT reopen modal
    await act(async () => {
      findByTestId(tree.root, "bot-graph-threads-confirm-cancel-btn").props.onPress();
    });
    expect(maybeFindByTestId(tree.root, "bot-graph-threads-confirm-modal")).toBeNull();
    await act(async () => {
      resolveVersionFetch({
        found: true,
        canEdit: true,
        detail: {
          task: {
            taskId: "tsk-ops-1",
            rootTaskId: "tsk-ops-1",
            title: "Rotate staging token",
            status: "blocked",
            ownerBotId: "acme-ops",
            createdAt: BASE_ISO,
            updatedAt: BASE_ISO,
          },
          events: [],
          links: [],
          childTasks: [],
          deliverables: [],
          completedItems: [],
          delegations: [],
          outboundDelegations: [],
          decisions: [],
        },
      });
      await flush();
    });
    expect(maybeFindByTestId(tree.root, "bot-graph-threads-confirm-modal")).toBeNull();

    // Verify en singular grammar for other=1
    expect(enMessages.botGraph.botThreadsBatchArchiveOtherNoteOne).toBe(
      "{{other}} non-delegation archivable thread must be archived individually.",
    );
    expect(enMessages.botGraph.botThreadsBatchArchiveOtherNote).toBe(
      "{{other}} non-delegation archivable threads must be archived individually.",
    );
  });
});
