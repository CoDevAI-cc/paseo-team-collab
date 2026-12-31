import React, { act } from "react";
import { Platform, Text } from "react-native";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import zhCN from "../client/locales/zh-CN.json";
import enMessages from "../client/locales/en.json";
import { BOT_TASK_ICON_KEYS, type BotGraphTopologyPayload } from "../shared/contracts.js";
import {
  auditCommandCenterPaletteContrast,
  buildCommandCenterCssVars,
  buildCommandCenterPalette,
  resolveBotAvatarThemeAccent,
  resolveCommandCenterErrorMessageKey,
  resolveOwnerCenterRingTokens,
} from "../client/bot-command-center-theme.js";
import { BotCommandCenterDelegateModal } from "../client/bot-command-center-delegate-modal.js";
import { BotCommandCenterTaskPanel } from "../client/bot-command-center-task-panel.js";
import { BotGraphBlockedDrawerBody } from "../client/bot-graph-blocked-drawer-body.js";
import { getBotRuntimeStatusLabelKey } from "../client/bot-task-timeline-card.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { resetTeamCollabHostRegistry, registerTeamCollabHost } from "../client/host-registry.js";
import { subscribeWebKeyShortcut } from "../client/web.js";
import { buildShowcaseBotTopology } from "../preview/showcase.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
    Object.entries(params).forEach(([k, v]) => {
      text = text.replaceAll(`{{${k}}}`, String(v));
    });
  }
  return text;
}

const toastShowSpy = vi.fn();

vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: async () => {},
  useHosts: () => [{ serverId: "mac-studio-01", label: "Acme Studio", status: "online" }],
  useSettings: () => ({ status: "loading", values: undefined, revision: "0" }),
  useTranslation: () => ({
    locale: "zh-CN",
    t: (key: string, params?: Record<string, string | number>) =>
      lookupLocale(zhCN as Record<string, unknown>, key, params),
  }),
  defineTranslations: <T,>(cfg: T) => cfg,
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  return {
    Icon: ({ name }: { name?: string }) =>
      ReactMod.createElement(RnMod.View, { testID: `icon-${name ?? "svg"}` }),
    Loading: () => ReactMod.createElement(RnMod.View, { testID: "loading" }),
    ScrollView: ({ children, ...rest }: { children?: React.ReactNode }) =>
      ReactMod.createElement(RnMod.View, rest, children),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    Modal: Object.assign(
      ({
        open,
        children,
        title,
      }: {
        open?: boolean;
        onOpenChange?: (next: boolean) => void;
        title?: string;
        children?: React.ReactNode;
      }) =>
        open
          ? ReactMod.createElement(
              RnMod.View,
              { testID: "cc-mock-modal" },
              ReactMod.createElement(RnMod.Text, null, title ?? ""),
              children,
            )
          : null,
      {
        Content: ({ children, style }: { children?: React.ReactNode; style?: unknown }) =>
          ReactMod.createElement(RnMod.View, { style: style as never }, children),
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

const LIGHT_THEME: PluginTheme = {
  colors: {
    surface0: "#f4f6f9",
    surface1: "#ffffff",
    surface2: "#edf1f6",
    border: "#d5dde8",
    foreground: "#0f172a",
    foregroundMuted: "#475569",
    accent: "#1d4ed8",
    accentForeground: "#ffffff",
    statusSuccess: "#047857",
    statusWarning: "#92400e",
    statusDanger: "#b91c1c",
  },
} as PluginTheme;

function collectText(node: ReactTestInstance): string[] {
  const out: string[] = [];
  node.findAllByType(Text).forEach((el) => {
    const ch = el.props.children;
    if (typeof ch === "string" || typeof ch === "number") {
      out.push(String(ch));
    } else if (Array.isArray(ch)) {
      out.push(
        ch
          .map((part) => (typeof part === "string" || typeof part === "number" ? part : ""))
          .join(""),
      );
    }
  });
  return out;
}

function findByTestId(root: ReactTestInstance, id: string): ReactTestInstance {
  const matches = root.findAll((node) => node.props?.testID === id);
  if (matches.length === 0) {
    throw new Error(`Missing testID: ${id}`);
  }
  return matches[0]!;
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("command-center-v3 PR-3 shell", () => {
  beforeEach(() => {
    toastShowSpy.mockClear();
    resetTeamCollabHostRegistry();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enforces WCAG >= 4.5:1 contrast in dark & light palettes without invert filters", () => {
    const darkPalette = buildCommandCenterPalette(true);
    const lightPalette = buildCommandCenterPalette(false);

    auditCommandCenterPaletteContrast(darkPalette).forEach(({ pair, ratio }) => {
      expect(ratio, `dark ${pair}`).toBeGreaterThanOrEqual(4.5);
    });
    auditCommandCenterPaletteContrast(lightPalette).forEach(({ pair, ratio }) => {
      expect(ratio, `light ${pair}`).toBeGreaterThanOrEqual(4.5);
    });

    const vars = buildCommandCenterCssVars(lightPalette);
    expect(vars["--cc-bg"]).toBe(lightPalette.bg);
    expect(vars["--cc-ok"]).toBe(lightPalette.ok);
    expect(vars["--cc-run"]).toBe(lightPalette.run);
    expect(vars["--cc-warn"]).toBe(lightPalette.warn);
    expect(vars["--cc-bad"]).toBe(lightPalette.bad);
    Object.values(vars).forEach((v) => {
      expect(v.toLowerCase()).not.toContain("invert");
    });

    const ring = resolveOwnerCenterRingTokens(lightPalette);
    expect(ring.outerBorderColor).toBe(lightPalette.ownerRingStroke);
    const botAccent = resolveBotAvatarThemeAccent(
      { avatar: { kind: "lucide", iconName: "Cpu", color: "sky" } },
      false,
      lightPalette.surface1,
    );
    expect(botAccent.colorName).toBe("sky");
  });

  it("blocks shortcut N inside editable targets and IME composing state", () => {
    const originalOs = Platform.OS;
    (Platform as { OS: string }).OS = "web";
    const listeners: Array<(ev: unknown) => void> = [];
    const origWindow = (globalThis as { window?: unknown }).window;
    const origDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { window?: unknown }).window = {
      addEventListener: (_type: string, fn: (ev: unknown) => void) => listeners.push(fn),
      removeEventListener: (_type: string, fn: (ev: unknown) => void) => {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    };
    (globalThis as { document?: unknown }).document = { activeElement: null };

    try {
      const triggered = vi.fn();
      const unsub = subscribeWebKeyShortcut("n", triggered);
      const fire = (ev: Record<string, unknown>) => {
        const preventDefault = vi.fn();
        listeners.forEach((fn) => fn({ preventDefault, ...ev }));
        return preventDefault;
      };

      // IME composing / keyCode 229 must be ignored
      fire({ key: "n", isComposing: true });
      fire({ key: "n", keyCode: 229 });
      // Editable targets must be ignored
      fire({ key: "n", target: { tagName: "INPUT" } });
      fire({ key: "n", target: { tagName: "TEXTAREA" } });
      fire({ key: "n", target: { tagName: "SELECT" } });
      fire({ key: "n", target: { isContentEditable: true } });
      fire({
        key: "n",
        target: { getAttribute: (k: string) => (k === "role" ? "textbox" : null) },
      });
      // Modifier chords must be ignored
      fire({ key: "n", metaKey: true });
      fire({ key: "n", ctrlKey: true });
      fire({ key: "n", altKey: true });
      expect(triggered).not.toHaveBeenCalled();

      // Plain N outside inputs triggers
      const pd = fire({ key: "n", target: { tagName: "DIV" } });
      expect(triggered).toHaveBeenCalledTimes(1);
      expect(pd).toHaveBeenCalledTimes(1);

      unsub();
    } finally {
      (Platform as { OS: string }).OS = originalOs;
      (globalThis as { window?: unknown }).window = origWindow;
      (globalThis as { document?: unknown }).document = origDocument;
    }
  });

  it("renders 10-icon selector in delegate modal and invokes directDelegate with iconKey + idempotencyKey", async () => {
    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const directDelegate = vi.fn().mockResolvedValue({
      ok: true,
      taskId: "tsk_new_1",
      delegationId: "del_1",
      targetBotId: "acme-ops",
      iconKey: "shield",
      replayed: false,
      task: {},
    });
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      latestSnapshot: null,
      directDelegate,
    });
    const onDelegated = vi.fn();
    const onClose = vi.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotCommandCenterDelegateModal
          open
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          bots={topo.bots}
          workspaces={topo.workspaceGroups}
          palette={buildCommandCenterPalette(true)}
          theme={DARK_THEME}
          onClose={onClose}
          onDelegated={onDelegated}
        />,
      );
      await flush();
    });

    // All 10 allowlisted icons render
    BOT_TASK_ICON_KEYS.forEach((key) => {
      expect(findByTestId(tree.root, `cc-delegate-icon-${key}`)).toBeDefined();
    });

    // Empty title validation blocks RPC
    await act(async () => {
      findByTestId(tree.root, "cc-delegate-submit-btn").props.onPress();
      await flush();
    });
    expect(directDelegate).not.toHaveBeenCalled();
    expect(collectText(findByTestId(tree.root, "cc-delegate-error")).join(" ")).toContain(
      "请填写任务标题",
    );

    // Select target bot, iconKey=shield, fill title, submit
    await act(async () => {
      findByTestId(tree.root, "cc-delegate-target-acme-ops").props.onPress();
      findByTestId(tree.root, "cc-delegate-icon-shield").props.onPress();
      findByTestId(tree.root, "cc-delegate-title-input").props.onChangeText("Rotate staging token");
      await flush();
    });
    await act(async () => {
      findByTestId(tree.root, "cc-delegate-submit-btn").props.onPress();
      await flush();
    });

    expect(directDelegate).toHaveBeenCalledTimes(1);
    const callArg = directDelegate.mock.calls[0]![0];
    expect(callArg.targetBotId).toBe("acme-ops");
    expect(callArg.iconKey).toBe("shield");
    expect(callArg.title).toBe("Rotate staging token");
    expect(typeof callArg.idempotencyKey).toBe("string");
    expect(callArg.idempotencyKey.length).toBeGreaterThan(6);
    expect(onDelegated).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("submits threadReplyAndDispatch and surfaces plain Chinese message on CONFLICT_ALREADY_SETTLED", async () => {
    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const opsBot = topo.bots.find((b) => b.botId === "acme-ops")!;
    const threadReplyAndDispatch = vi
      .fn()
      .mockRejectedValueOnce(new Error("CONFLICT_ALREADY_SETTLED: thread already settled"))
      .mockRejectedValueOnce(new Error("CONFLICT_IDEMPOTENCY_MISMATCH"))
      .mockResolvedValueOnce({
        ok: true,
        threadId: "thr-cc-ops-2",
        sourceBotId: "acme-ops",
        targetBotId: "acme-ops",
        taskId: "tsk_reply_1",
        delegationId: "del_reply_1",
        settledAt: "2026-12-31T08:05:00.000Z",
        replayed: false,
      });
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      latestSnapshot: null,
      threadReplyAndDispatch,
    });
    const onTaskMutated = vi.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphBlockedDrawerBody
          bot={opsBot}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          topology={topo}
          theme={DARK_THEME}
          pendingBlockedRetries={{}}
          onChangePendingBlockedRetries={() => {}}
          dispatchedBlockedThreads={{}}
          onChangeDispatchedBlockedThreads={() => {}}
          resolveBotName={(id) => topo.bots.find((b) => b.botId === id)?.shortName ?? id}
          onOpenTaskFlow={() => {}}
          onTaskMutated={onTaskMutated}
        />,
      );
      await flush();
    });

    await act(async () => {
      findByTestId(tree.root, "cc-feedback-input-thr-cc-ops-1").props.onChangeText(
        "Approve token rotation after backup",
      );
      findByTestId(tree.root, "cc-feedback-target-thr-cc-ops-1-acme-cto").props.onPress();
      await flush();
    });
    // First click hits CONFLICT_ALREADY_SETTLED -> marks thread settled & refreshes
    await act(async () => {
      findByTestId(tree.root, "cc-feedback-submit-thr-cc-ops-1").props.onPress();
      await flush();
    });
    expect(onTaskMutated).toHaveBeenCalledTimes(1);
    expect(
      tree.root.findAll((n) => n.props?.testID === "cc-feedback-thread-thr-cc-ops-1"),
    ).toHaveLength(0);

    // Second thread tests empty-draft disable + CONFLICT_IDEMPOTENCY_MISMATCH key reset + success
    const submitBtn2 = findByTestId(tree.root, "cc-feedback-submit-thr-cc-ops-2");
    expect(submitBtn2.props.disabled).toBe(true);
    await act(async () => {
      findByTestId(tree.root, "cc-feedback-input-thr-cc-ops-2").props.onChangeText(
        "Suppress staging alert for 15m",
      );
      await flush();
    });
    await act(async () => {
      findByTestId(tree.root, "cc-feedback-submit-thr-cc-ops-2").props.onPress();
      await flush();
    });
    const firstKey = threadReplyAndDispatch.mock.calls[1]![0].idempotencyKey;
    expect(
      collectText(findByTestId(tree.root, "cc-feedback-error-thr-cc-ops-2")).join(" "),
    ).toContain("重复提交的内容不一致");
    await act(async () => {
      findByTestId(tree.root, "cc-feedback-submit-thr-cc-ops-2").props.onPress();
      await flush();
    });
    const secondKey = threadReplyAndDispatch.mock.calls[2]![0].idempotencyKey;
    expect(secondKey).not.toBe(firstKey);
    expect(onTaskMutated).toHaveBeenCalledTimes(2);
    expect(toastShowSpy).toHaveBeenCalled();
  });

  it("supports accept, close, transfer and CONFLICT_STALE_VERSION refresh in full-height task panel", async () => {
    const baseTopo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const topo: BotGraphTopologyPayload = {
      ...baseTopo,
      threads: (baseTopo.threads ?? []).map((thr) =>
        (thr.relatedRootTaskIds ?? []).includes("tsk_cc_01")
          ? { ...thr, needsReply: false, runtimeStatus: "idle" }
          : thr,
      ),
      rootTaskChoices: baseTopo.rootTaskChoices.map((rc) =>
        rc.rootTaskId === "tsk_cc_01"
          ? {
              ...rc,
              status: "waiting",
              blockedTasks: 0,
              progress: rc.progress?.subtree
                ? {
                    ...rc.progress,
                    subtree: { ...rc.progress.subtree, blocked: 0, failed: 0, stuck: false },
                  }
                : rc.progress,
            }
          : rc,
      ),
    };
    const taskAction = vi
      .fn()
      .mockRejectedValueOnce(new Error("CONFLICT_STALE_VERSION"))
      .mockResolvedValueOnce({ ok: true, action: "accept", task: {} })
      .mockResolvedValueOnce({ ok: true, action: "transfer", task: {} });
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      latestSnapshot: null,
      taskAction,
    });
    const onTaskMutated = vi.fn();
    const onToast = vi.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotCommandCenterTaskPanel
          topology={topo}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          palette={buildCommandCenterPalette(false)}
          theme={LIGHT_THEME}
          onOpenRootTask={() => {}}
          onTaskMutated={onTaskMutated}
          onToast={onToast}
        />,
      );
      await flush();
    });

    // Shows global commandCenterSummary root/subtask ratio
    expect(collectText(findByTestId(tree.root, "cc-task-panel-summary")).join(" ")).toContain(
      "根线程可归档 9/12 · 子任务 31/43 已结束",
    );

    // First accept triggers CONFLICT_STALE_VERSION
    await act(async () => {
      findByTestId(tree.root, "cc-task-accept-tsk_cc_01").props.onPress();
      await flush();
    });
    expect(collectText(findByTestId(tree.root, "cc-task-error-tsk_cc_01")).join(" ")).toContain(
      "请先刷新后再试",
    );
    expect(findByTestId(tree.root, "cc-task-refresh-tsk_cc_01")).toBeDefined();

    // Retry accept succeeds
    await act(async () => {
      findByTestId(tree.root, "cc-task-accept-tsk_cc_01").props.onPress();
      await flush();
    });
    expect(taskAction.mock.calls[1]![0].action).toBe("accept");
    expect(taskAction.mock.calls[1]![0].expectedUpdatedAt).toBeTruthy();
    expect(onTaskMutated).toHaveBeenCalledTimes(1);

    // Expand subtasks
    await act(async () => {
      findByTestId(tree.root, "cc-task-expand-tsk_cc_01").props.onPress();
      await flush();
    });
    expect(findByTestId(tree.root, "cc-task-subtasks-tsk_cc_01")).toBeDefined();

    // Transfer flow
    await act(async () => {
      findByTestId(tree.root, "cc-task-transfer-tsk_cc_01").props.onPress();
      await flush();
    });
    await act(async () => {
      findByTestId(tree.root, "cc-task-transfer-opt-tsk_cc_01-acme-cto").props.onPress();
      await flush();
    });
    await act(async () => {
      findByTestId(tree.root, "cc-task-transfer-confirm-tsk_cc_01").props.onPress();
      await flush();
    });
    expect(taskAction.mock.calls[2]![0].action).toBe("transfer");
    expect(taskAction.mock.calls[2]![0].targetBotId).toBe("acme-cto");
  });

  it("switches alert CTA to 去处理待回复 when 0 blocked tasks exist, and renders accurate droppedCounts copy", async () => {
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const zeroBlockedTopo: BotGraphTopologyPayload = {
      ...base,
      tasks: (base.tasks ?? []).map((tk) =>
        tk.status === "blocked" ? { ...tk, status: "waiting" } : tk,
      ),
      rootTaskChoices: base.rootTaskChoices.map((rc) =>
        rc.status === "blocked" ? { ...rc, status: "waiting", blockedTasks: 0 } : rc,
      ),
    };
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      latestSnapshot: null,
      getBotTopology: vi.fn().mockResolvedValue(zeroBlockedTopo),
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphScreen
          theme={DARK_THEME}
          host={{ id: "mac-studio-01", label: "Acme Studio" } as never}
          layout={{ compact: false, width: 1440, height: 900 } as never}
          params={{ hostId: "mac-studio-01" }}
          navigation={{} as never}
        />,
      );
      await flush();
      await flush();
    });

    expect(collectText(findByTestId(tree.root, "cc-alert-primary-action-btn")).join(" ")).toContain(
      "去处理待回复",
    );

    // Truncated pill says "3 类历史数据达上限", not misleading "已截断 3 项"
    const truncPillText = collectText(findByTestId(tree.root, "bot-graph-truncated-pill")).join(
      " ",
    );
    expect(truncPillText).toContain("3 类历史数据达上限");
    expect(truncPillText).not.toContain("已截断 3 项");

    // Open popover and verify exact dropped counts
    await act(async () => {
      findByTestId(tree.root, "bot-graph-truncated-pill").props.onPress();
      await flush();
    });
    const popText = collectText(findByTestId(tree.root, "bot-graph-truncated-popover")).join(" ");
    expect(popText).toContain("已省略 42 条");
    expect(popText).toContain("已省略 128 条");
    expect(popText).toContain("已省略 315 条");
  });

  it("validates cc_v3 realistic scale preview fixture, #218 status keys, and error code mapping", () => {
    const full = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "full" });
    expect(full.bots.length).toBeGreaterThanOrEqual(5);
    const projects = new Set(full.workspaceGroups.map((ws) => ws.projectName));
    expect(projects.size).toBeGreaterThanOrEqual(6);
    expect(full.workspaceGroups.length).toBeGreaterThanOrEqual(13);
    const totalAgents = full.workspaceGroups.reduce((sum, ws) => sum + ws.activeAgents.length, 0);
    expect(totalAgents).toBeGreaterThanOrEqual(30);
    expect(full.rootTaskChoices.length).toBeGreaterThanOrEqual(16);
    const seenIcons = new Set((full.tasks ?? []).map((t) => t.iconKey).filter(Boolean));
    expect(seenIcons.size).toBe(BOT_TASK_ICON_KEYS.length);
    expect(full.droppedActiveCount).toBe(0);
    expect(full.triggerRunSummary?.total).toBeGreaterThan(0);
    expect(full.commandCenterSummary?.rootThreads.total).toBeGreaterThan(0);

    // #218 status semantics compatibility
    expect(getBotRuntimeStatusLabelKey("delegation_waiting")).toBe(
      "botGraph.runtimeStatusDelegationWaiting",
    );
    expect(getBotRuntimeStatusLabelKey("needs_input")).toBe("botGraph.runtimeStatusNeedsInput");
    expect(resolveCommandCenterErrorMessageKey(new Error("PERMISSION_DENIED"))).toBe(
      "botGraph.errPermissionDenied",
    );

    // English locale contains zero CJK characters in newly added botGraph keys
    const enBotGraph = enMessages.botGraph as Record<string, string>;
    Object.entries(enBotGraph).forEach(([k, v]) => {
      if (typeof v === "string") {
        expect(/[\u4e00-\u9fff]/.test(v), `en botGraph.${k} leaked CJK`).toBe(false);
      }
    });
  });

  it("reuses idempotencyKey on network retry, isolates per-task busy locks, excludes self in transfer picker, and clamps terminal badge to Done (H1/L6/P1-3)", async () => {
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const topoWithStaleSubtree: BotGraphTopologyPayload = {
      ...base,
      threads: (base.threads ?? []).map((thr) =>
        (thr.relatedRootTaskIds ?? []).includes("tsk_cc_09")
          ? { ...thr, needsReply: false, runtimeStatus: "idle" }
          : thr,
      ),
      rootTaskChoices: base.rootTaskChoices.map((rc) => {
        if (rc.rootTaskId === "tsk_cc_01") {
          return {
            ...rc,
            status: "done",
            blockedTasks: 0,
            progress: rc.progress?.subtree
              ? {
                  ...rc.progress,
                  subtree: { ...rc.progress.subtree, blocked: 1, stuck: true },
                }
              : rc.progress,
          };
        }
        if (rc.rootTaskId === "tsk_cc_09") {
          return {
            ...rc,
            status: "waiting",
            blockedTasks: 0,
            progress: rc.progress?.subtree
              ? {
                  ...rc.progress,
                  subtree: { ...rc.progress.subtree, blocked: 0, failed: 0, stuck: false },
                }
              : rc.progress,
          };
        }
        return rc;
      }),
    };
    let resolveTaskA!: () => void;
    let resolveTaskB!: () => void;
    const taskAction = vi.fn().mockImplementation((input: { taskId: string }) => {
      if (input.taskId === "tsk_cc_05") {
        return new Promise((resolve) => {
          resolveTaskA = () => resolve({ ok: true, action: "accept", task: {} });
        });
      }
      if (input.taskId === "tsk_cc_06") {
        return new Promise((resolve) => {
          resolveTaskB = () => resolve({ ok: true, action: "accept", task: {} });
        });
      }
      return Promise.reject(new Error("Network timeout"));
    });
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      latestSnapshot: null,
      taskAction,
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotCommandCenterTaskPanel
          topology={topoWithStaleSubtree}
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          palette={buildCommandCenterPalette(false)}
          theme={LIGHT_THEME}
          width={372}
          onOpenRootTask={() => {}}
          onTaskMutated={() => {}}
        />,
      );
      await flush();
    });

    // Terminal root task must display settled/done label, never Blocked (P1-3)
    expect(collectText(findByTestId(tree.root, "bot-live-root-stage-tsk_cc_01")).join(" ")).toBe(
      "已停稳",
    );

    // Network retry reuses same idempotencyKey (H1)
    await act(async () => {
      findByTestId(tree.root, "cc-task-accept-tsk_cc_09").props.onPress();
      await flush();
    });
    await act(async () => {
      findByTestId(tree.root, "cc-task-accept-tsk_cc_09").props.onPress();
      await flush();
    });
    expect(taskAction.mock.calls[0]![0].idempotencyKey).toBe(
      taskAction.mock.calls[1]![0].idempotencyKey,
    );

    // Concurrent task A + B locks stay independent (H1)
    await act(async () => {
      findByTestId(tree.root, "cc-task-accept-tsk_cc_05").props.onPress();
      findByTestId(tree.root, "cc-task-accept-tsk_cc_06").props.onPress();
      await flush();
    });
    expect(findByTestId(tree.root, "cc-task-accept-tsk_cc_05").props.disabled).toBe(true);
    expect(findByTestId(tree.root, "cc-task-accept-tsk_cc_06").props.disabled).toBe(true);
    await act(async () => {
      resolveTaskA();
      await flush();
    });
    expect(findByTestId(tree.root, "cc-task-accept-tsk_cc_05").props.disabled).toBe(false);
    expect(findByTestId(tree.root, "cc-task-accept-tsk_cc_06").props.disabled).toBe(true);
    await act(async () => {
      resolveTaskB();
      await flush();
    });

    // Transfer picker excludes current owner bot (L6)
    await act(async () => {
      findByTestId(tree.root, "cc-task-transfer-tsk_cc_09").props.onPress();
      await flush();
    });
    expect(
      tree.root.findAll((n) => n.props?.testID === "cc-task-transfer-opt-tsk_cc_09-acme-ops"),
    ).toHaveLength(0);
    expect(findByTestId(tree.root, "cc-task-transfer-opt-tsk_cc_09-acme-cto")).toBeDefined();
  });

  it("verifies light ok/okSoft@bg >= 5.0:1, H2 liveP0-only alert strip, and compact alert CTA", async () => {
    const light = buildCommandCenterPalette(false);
    const audits = auditCommandCenterPaletteContrast(light);
    const okSoftAudit = audits.find((a) => a.pair === "ok/okSoft@bg");
    expect(okSoftAudit).toBeDefined();
    expect(okSoftAudit!.ratio).toBeGreaterThanOrEqual(5.0);

    // H2: liveP0Items > 0 with 0 blocked tasks & 0 needs-reply threads must NOT show "0 条待回复"
    const base = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    const permOnlyTopo: BotGraphTopologyPayload = {
      ...base,
      needsReplyBotCount: 0,
      needsReplyThreadCount: 0,
      threads: [],
      tasks: (base.tasks ?? []).map((tk) => ({ ...tk, status: "in_progress" })),
      rootTaskChoices: base.rootTaskChoices.map((rc) => ({
        ...rc,
        status: "in_progress",
        blockedTasks: 0,
      })),
      bots: base.bots.map((b) =>
        b.botId === "acme-ops"
          ? {
              ...b,
              status: "waiting_permission",
              waitingPermissionCount: 1,
              needsReplyThreadCount: 0,
            }
          : { ...b, status: "idle", waitingPermissionCount: 0, needsReplyThreadCount: 0 },
      ),
    };
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      latestSnapshot: null,
      getBotTopology: vi.fn().mockResolvedValue(permOnlyTopo),
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphScreen
          theme={LIGHT_THEME}
          host={{ id: "mac-studio-01", label: "Acme Studio" } as never}
          layout={{ compact: false, width: 1440, height: 900 } as never}
          params={{ hostId: "mac-studio-01" }}
          navigation={{} as never}
        />,
      );
      await flush();
      await flush();
    });

    const stripText = collectText(findByTestId(tree.root, "bot-graph-p0-strip")).join(" ");
    expect(stripText).not.toContain("0 条待回复");
    expect(
      tree.root.findAll((n) => n.props?.testID === "cc-alert-primary-action-btn"),
    ).toHaveLength(0);

    // Compact layout with blocked tasks must render cc-alert-primary-action-btn
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      latestSnapshot: null,
      getBotTopology: vi.fn().mockResolvedValue(base),
    });
    let compactTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      compactTree = TestRenderer.create(
        <BotGraphScreen
          theme={DARK_THEME}
          host={{ id: "mac-studio-01", label: "Acme Studio" } as never}
          layout={{ compact: true, width: 390, height: 844 } as never}
          params={{ hostId: "mac-studio-01" }}
          navigation={{} as never}
        />,
      );
      await flush();
      await flush();
    });
    expect(findByTestId(compactTree.root, "cc-alert-primary-action-btn")).toBeDefined();
  });

  it("enforces synchronous double-click lock and CONFLICT_IDEMPOTENCY_MISMATCH reset in delegate modal (M4)", async () => {
    const topo = buildShowcaseBotTopology("mac-studio-01", { density: "cc_v3", mode: "live" });
    let calls = 0;
    const directDelegate = vi.fn().mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error("CONFLICT_IDEMPOTENCY_MISMATCH");
      }
      return {
        ok: true,
        taskId: "tsk_m4",
        delegationId: "del_m4",
        targetBotId: "acme-ops",
        iconKey: "rocket",
        replayed: false,
        task: {},
      };
    });
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      latestSnapshot: null,
      directDelegate,
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotCommandCenterDelegateModal
          open
          hostId="mac-studio-01"
          actorMemberId="acme-owner"
          bots={topo.bots}
          workspaces={topo.workspaceGroups}
          palette={buildCommandCenterPalette(true)}
          theme={DARK_THEME}
          onClose={() => {}}
          onDelegated={() => {}}
        />,
      );
      await flush();
    });

    await act(async () => {
      findByTestId(tree.root, "cc-delegate-title-input").props.onChangeText("Sync test");
      await flush();
    });
    // Synchronous double press fires only once
    await act(async () => {
      const btn = findByTestId(tree.root, "cc-delegate-submit-btn");
      btn.props.onPress();
      btn.props.onPress();
      await flush();
    });
    expect(directDelegate).toHaveBeenCalledTimes(1);
    const firstKey = directDelegate.mock.calls[0]![0].idempotencyKey;

    // Retry after CONFLICT_IDEMPOTENCY_MISMATCH uses a brand new key
    await act(async () => {
      findByTestId(tree.root, "cc-delegate-submit-btn").props.onPress();
      await flush();
    });
    expect(directDelegate).toHaveBeenCalledTimes(2);
    expect(directDelegate.mock.calls[1]![0].idempotencyKey).not.toBe(firstKey);
  });
});
