import React, { act } from "react";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
import { BotGraphDetailDrawer } from "../client/bot-graph-detail-drawer.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { buildShowcaseBotTopology } from "../preview/showcase.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const localeBox = vi.hoisted(() => ({ current: "zh-CN" as "en" | "zh-CN" }));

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
  return {
    Icon: ({ name }: { name?: string }) =>
      ReactMod.createElement(RnMod.View, { testID: `icon-${name ?? "svg"}` }),
    Loading: () => ReactMod.createElement(RnMod.View, { testID: "loading" }),
    ScrollView: ({ children, ...rest }: Record<string, unknown> & { children?: React.ReactNode }) =>
      ReactMod.createElement("MockScrollView", rest, children),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    Modal: Object.assign(
      ({ children, open }: { open?: boolean; children?: React.ReactNode }) =>
        open ? ReactMod.createElement(RnMod.View, { testID: "mock-modal" }, children) : null,
      {
        Content: ({ children, ...rest }: { children?: React.ReactNode }) =>
          ReactMod.createElement(RnMod.View, rest, children),
      },
    ),
    copyText: () => {},
    useToast: () => ({ show: vi.fn() }),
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

function collectText(node: ReactTestInstance): string {
  return node
    .findAll((n) => typeof n.type === "string" || n.children.length === 0)
    .flatMap((n) => n.children)
    .filter((c): c is string => typeof c === "string")
    .join(" ");
}

function findByTestId(root: ReactTestInstance, testID: string): ReactTestInstance {
  const match = root.findAll((n) => n.props?.testID === testID)[0];
  if (!match) throw new Error(`Missing testID: ${testID}`);
  return match;
}

describe("PR-E2 drawer 定时 Tab UI & showcase coverage", () => {
  beforeEach(() => {
    localeBox.current = "zh-CN";
    resetTeamCollabHostRegistry();
  });

  afterEach(() => {
    resetTeamCollabHostRegistry();
    vi.useRealTimers();
  });

  it("showcase cc_v3 covers enabled, paused, failed rerunnable, cooldown, non-schedule failed, and read-only bot", () => {
    const topo = buildShowcaseBotTopology("mac-studio-01", {
      density: "cc_v3",
      mode: "triggers",
    });
    const opsTriggers = topo.triggers.filter((tr) => tr.botId === "acme-ops");
    expect(
      opsTriggers.some((tr) => tr.isSchedule && tr.enabled && tr.lastRunStatus === "completed"),
    ).toBe(true);
    expect(
      topo.triggers.some(
        (tr) =>
          tr.botId === "acme-cto" &&
          tr.triggerId === "sch_cc_cto_nightly_smoke" &&
          tr.isSchedule &&
          !tr.enabled &&
          tr.status === "paused",
      ),
    ).toBe(true);
    expect(
      opsTriggers.some(
        (tr) =>
          tr.isSchedule &&
          tr.lastRunStatus === "failed" &&
          tr.lastRunSource === "schedule" &&
          !tr.cooldownUntil,
      ),
    ).toBe(true);
    expect(
      opsTriggers.some(
        (tr) =>
          tr.isSchedule &&
          tr.lastRunStatus === "failed" &&
          tr.lastRunSource === "schedule" &&
          Boolean(tr.cooldownUntil),
      ),
    ).toBe(true);
    expect(
      opsTriggers.some(
        (tr) => !tr.isSchedule && tr.lastRunStatus === "failed" && tr.lastRunSource === "event",
      ),
    ).toBe(true);
    expect(topo.bots.find((b) => b.botId === "acme-ops")?.canEdit).toBe(true);
    expect(topo.bots.find((b) => b.botId === "acme-curator")?.canEdit).toBe(false);
  });

  it("renders non-interruption notice, no delete button, toggle with expectedUpdatedAt, conflict refresh prompt, confirm rerun + cooldown, and hides rerun on non-schedule failures", async () => {
    const toggleBotSchedule = vi.fn(async (input) => ({
      ok: true,
      botId: input.botId,
      scheduleId: input.scheduleId,
      enabled: input.enabled,
      updatedAt: "2027-01-01T01:00:00.000Z",
      note: "in_flight_not_interrupted" as const,
    }));
    const rerunBotSchedule = vi.fn(async (input) => ({
      ok: true,
      botId: input.botId,
      scheduleId: "sch_cc_ops_canary_alert",
      sourceTriggerRunId: input.triggerRunId,
      run: {
        runId: "run_new_1",
        botId: input.botId,
        source: "schedule" as const,
        triggerId: "sch_cc_ops_canary_alert",
        status: "queued" as const,
        summary: "Queued",
        createdAt: new Date().toISOString(),
      },
      cooldownUntil: new Date(Date.now() + 28_000).toISOString(),
      replayed: false,
    }));
    const onPermissionCompleted = vi.fn();

    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async () => ({ ok: true }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      toggleBotSchedule,
      rerunBotSchedule,
    });

    const topo = buildShowcaseBotTopology("mac-studio-01", {
      density: "cc_v3",
      mode: "triggers",
    });
    const opsBot = topo.bots.find((b) => b.botId === "acme-ops")!;

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotGraphDetailDrawer, {
          selection: { kind: "bot_schedules", bot: opsBot },
          hostId: "mac-studio-01",
          actorMemberId: "acme-owner",
          topology: topo,
          flow: null,
          wideDesktop: true,
          theme: DARK_THEME,
          layout: { width: 1280, height: 800, isMobile: false } as never,
          onClose: () => {},
          onOpenTaskFlow: () => {},
          onLocateInTopology: () => {},
          onPermissionCompleted,
        }),
      );
    });

    const fullText = collectText(renderer.root);
    expect(fullText).toContain("暂停仅停止后续触发，不影响运行中的实例");
    // No delete schedule button anywhere
    expect(
      renderer.root.findAll((n) => String(n.props?.testID ?? "").includes("delete-schedule")),
    ).toHaveLength(0);
    expect(fullText).not.toContain("删除");

    // Non-schedule failed trigger has NO rerun button
    expect(
      renderer.root.findAll(
        (n) => n.props?.testID === "bot-graph-schedule-rerun-evt_cc_ops_deploy_failed",
      ),
    ).toHaveLength(0);

    // Cooldown trigger shows countdown and is disabled
    const cooldownBtn = findByTestId(
      renderer.root,
      "bot-graph-schedule-rerun-sch_cc_ops_release_freeze",
    );
    expect(cooldownBtn.props.disabled).toBe(true);
    expect(collectText(cooldownBtn)).toMatch(/重跑 \(\d+s\)/);

    // Toggle sends expectedUpdatedAt
    const toggleBtn = findByTestId(renderer.root, "bot-graph-schedule-toggle-sch_cc_ops_guard");
    await act(async () => {
      toggleBtn.props.onPress();
    });
    expect(toggleBotSchedule).toHaveBeenCalledWith({
      botId: "acme-ops",
      actorMemberId: "acme-owner",
      scheduleId: "sch_cc_ops_guard",
      enabled: false,
      expectedUpdatedAt: opsBot.updatedAt,
    });
    expect(onPermissionCompleted).toHaveBeenCalledTimes(1);

    // Two-step confirm rerun sends idempotencyKey and enters cooldown
    const rerunBtn = findByTestId(
      renderer.root,
      "bot-graph-schedule-rerun-sch_cc_ops_canary_alert",
    );
    await act(async () => {
      rerunBtn.props.onPress();
    });
    const confirmBtn = findByTestId(
      renderer.root,
      "bot-graph-schedule-rerun-confirm-sch_cc_ops_canary_alert",
    );
    await act(async () => {
      confirmBtn.props.onPress();
    });
    expect(rerunBotSchedule).toHaveBeenCalledTimes(1);
    expect(rerunBotSchedule.mock.calls[0]?.[0]?.idempotencyKey).toMatch(/^sch_rerun_/);

    // Conflict stale version displays refresh prompt & button
    toggleBotSchedule.mockRejectedValueOnce(new Error("CONFLICT_STALE_VERSION: stale"));
    const secondToggle = findByTestId(
      renderer.root,
      "bot-graph-schedule-toggle-sch_cc_ops_cert_failover",
    );
    await act(async () => {
      secondToggle.props.onPress();
    });
    expect(collectText(renderer.root)).toContain("配置已在别处更新，请刷新后重试");
    expect(findByTestId(renderer.root, "bot-graph-schedules-refresh-btn-acme-ops")).toBeTruthy();

    await act(async () => {
      renderer.unmount();
    });
  });

  it("handles res.ok === false guardrail block with warn toast and error banner instead of success toast", async () => {
    const onToast = vi.fn();
    const onPermissionCompleted = vi.fn();
    const rerunBotSchedule = vi.fn(async (input) => ({
      ok: false,
      botId: input.botId,
      scheduleId: "sch_cc_ops_canary_alert",
      sourceTriggerRunId: input.triggerRunId,
      run: {
        runId: "run_blocked_1",
        botId: input.botId,
        source: "schedule" as const,
        triggerId: "sch_cc_ops_canary_alert",
        status: "blocked_paused" as const,
        summary: "Daily budget exceeded",
        createdAt: new Date().toISOString(),
      },
      cooldownUntil: new Date(Date.now() + 30_000).toISOString(),
      replayed: false,
    }));

    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async () => ({ ok: true }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      toggleBotSchedule: vi.fn(),
      rerunBotSchedule,
    });

    const topo = buildShowcaseBotTopology("mac-studio-01", {
      density: "cc_v3",
      mode: "triggers",
    });
    const opsBot = topo.bots.find((b) => b.botId === "acme-ops")!;

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotGraphDetailDrawer, {
          selection: { kind: "bot_schedules", bot: opsBot },
          hostId: "mac-studio-01",
          actorMemberId: "acme-owner",
          topology: topo,
          flow: null,
          wideDesktop: true,
          theme: DARK_THEME,
          layout: { width: 1280, height: 800, isMobile: false } as never,
          onClose: () => {},
          onOpenTaskFlow: () => {},
          onLocateInTopology: () => {},
          onPermissionCompleted,
          onToast,
        }),
      );
    });

    await act(async () => {
      findByTestId(
        renderer.root,
        "bot-graph-schedule-rerun-sch_cc_ops_canary_alert",
      ).props.onPress();
    });
    await act(async () => {
      findByTestId(
        renderer.root,
        "bot-graph-schedule-rerun-confirm-sch_cc_ops_canary_alert",
      ).props.onPress();
    });

    expect(onToast).toHaveBeenCalledWith(
      expect.objectContaining({
        tone: "warn",
        message: expect.stringContaining("Daily budget exceeded"),
      }),
    );
    expect(onToast).not.toHaveBeenCalledWith(expect.objectContaining({ tone: "ok" }));
    expect(collectText(renderer.root)).toContain("Daily budget exceeded");
    expect(onPermissionCompleted).toHaveBeenCalledTimes(1);
    const blockedRerunBtn = findByTestId(
      renderer.root,
      "bot-graph-schedule-rerun-sch_cc_ops_canary_alert",
    );
    expect(blockedRerunBtn.props.disabled).toBe(true);

    await act(async () => {
      renderer.unmount();
    });
  });

  it("disables all toggle buttons on the same bot while one toggle is in flight", async () => {
    let resolveToggle!: (v: unknown) => void;
    const toggleBotSchedule = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveToggle = resolve;
        }),
    );
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async () => ({ ok: true }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      toggleBotSchedule: toggleBotSchedule as never,
      rerunBotSchedule: vi.fn(),
    });
    const topo = buildShowcaseBotTopology("mac-studio-01", {
      density: "cc_v3",
      mode: "triggers",
    });
    const opsBot = topo.bots.find((b) => b.botId === "acme-ops")!;

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotGraphDetailDrawer, {
          selection: { kind: "bot_schedules", bot: opsBot },
          hostId: "mac-studio-01",
          actorMemberId: "acme-owner",
          topology: topo,
          flow: null,
          wideDesktop: true,
          theme: DARK_THEME,
          layout: { width: 1280, height: 800, isMobile: false } as never,
          onClose: () => {},
          onOpenTaskFlow: () => {},
          onLocateInTopology: () => {},
          onPermissionCompleted: () => {},
        }),
      );
    });

    await act(async () => {
      findByTestId(renderer.root, "bot-graph-schedule-toggle-sch_cc_ops_guard").props.onPress();
    });

    const allToggleButtons = renderer.root.findAll(
      (n) =>
        n.props?.accessibilityRole === "button" &&
        String(n.props?.testID ?? "").startsWith("bot-graph-schedule-toggle-"),
    );
    expect(allToggleButtons.length).toBeGreaterThan(1);
    for (const btn of allToggleButtons) {
      expect(btn.props.disabled === true || btn.props.accessibilityState?.disabled === true).toBe(
        true,
      );
    }

    await act(async () => {
      resolveToggle({
        ok: true,
        botId: "acme-ops",
        scheduleId: "sch_cc_ops_guard",
        enabled: false,
        updatedAt: "2027-01-01T02:00:00.000Z",
        note: "in_flight_not_interrupted",
      });
    });

    await act(async () => {
      renderer.unmount();
    });
  });

  it("renders fallbackTriggers in live mode and decrements cooldown countdown to zero with timer cleanup", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-01T00:00:00.000Z"));
    const clearSpy = vi.spyOn(globalThis, "clearInterval");

    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async () => ({ ok: true }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      toggleBotSchedule: vi.fn(),
      rerunBotSchedule: vi.fn(),
    });

    const triggersTopo = buildShowcaseBotTopology("mac-studio-01", {
      density: "cc_v3",
      mode: "triggers",
    });
    const liveTopo = {
      ...triggersTopo,
      mode: "live" as const,
      triggers: [],
    };
    const opsBot = liveTopo.bots.find((b) => b.botId === "acme-ops")!;
    const fallbackTriggers = triggersTopo.triggers.map((tr) =>
      tr.triggerId === "sch_cc_ops_release_freeze"
        ? { ...tr, cooldownUntil: "2027-01-01T00:00:03.000Z" }
        : tr,
    );

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotGraphDetailDrawer, {
          selection: { kind: "bot_schedules", bot: opsBot },
          hostId: "mac-studio-01",
          actorMemberId: "acme-owner",
          topology: liveTopo,
          fallbackTriggers,
          flow: null,
          wideDesktop: true,
          theme: DARK_THEME,
          layout: { width: 1280, height: 800, isMobile: false } as never,
          onClose: () => {},
          onOpenTaskFlow: () => {},
          onLocateInTopology: () => {},
          onPermissionCompleted: () => {},
        }),
      );
    });

    const btnInitial = findByTestId(
      renderer.root,
      "bot-graph-schedule-rerun-sch_cc_ops_release_freeze",
    );
    expect(btnInitial.props.disabled).toBe(true);
    expect(collectText(btnInitial)).toContain("重跑 (3s)");

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(
      collectText(
        findByTestId(renderer.root, "bot-graph-schedule-rerun-sch_cc_ops_release_freeze"),
      ),
    ).toContain("重跑 (2s)");

    await act(async () => {
      vi.advanceTimersByTime(2500);
    });
    const btnDone = findByTestId(
      renderer.root,
      "bot-graph-schedule-rerun-sch_cc_ops_release_freeze",
    );
    expect(btnDone.props.disabled).toBe(false);
    expect(collectText(btnDone)).toBe("重跑");

    await act(async () => {
      renderer.unmount();
    });
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });

  it("disables schedule controls and rerun on failed schedule when canEdit is false", async () => {
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async () => ({ ok: true }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      toggleBotSchedule: vi.fn(),
      rerunBotSchedule: vi.fn(),
    });
    const topo = buildShowcaseBotTopology("mac-studio-01", {
      density: "cc_v3",
      mode: "triggers",
    });
    const opsReadOnly = { ...topo.bots.find((b) => b.botId === "acme-ops")!, canEdit: false };

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotGraphDetailDrawer, {
          selection: { kind: "bot_schedules", bot: opsReadOnly },
          hostId: "mac-studio-01",
          actorMemberId: "viewer",
          topology: topo,
          flow: null,
          wideDesktop: true,
          theme: DARK_THEME,
          layout: { width: 1280, height: 800, isMobile: false } as never,
          onClose: () => {},
          onOpenTaskFlow: () => {},
          onLocateInTopology: () => {},
          onPermissionCompleted: () => {},
        }),
      );
    });

    expect(findByTestId(renderer.root, "bot-graph-schedules-readonly-hint-acme-ops")).toBeTruthy();
    expect(collectText(renderer.root)).toContain("只读权限，无法启停或重跑定时任务");
    const toggleButtons = renderer.root.findAll(
      (n) =>
        n.props?.accessibilityRole === "button" &&
        String(n.props?.testID ?? "").startsWith("bot-graph-schedule-toggle-"),
    );
    expect(toggleButtons.length).toBeGreaterThan(0);
    for (const btn of toggleButtons) {
      expect(btn.props.disabled === true || btn.props.accessibilityState?.disabled === true).toBe(
        true,
      );
    }
    const rerunButtons = renderer.root.findAll(
      (n) =>
        n.props?.accessibilityRole === "button" &&
        String(n.props?.testID ?? "").startsWith("bot-graph-schedule-rerun-"),
    );
    expect(rerunButtons.length).toBeGreaterThan(0);
    for (const btn of rerunButtons) {
      expect(btn.props.disabled === true || btn.props.accessibilityState?.disabled === true).toBe(
        true,
      );
    }

    await act(async () => {
      renderer.unmount();
    });
  });

  it("renders readable cron, raw cron tooltip/fallback, and enabled/paused badge on upcomingSchedules cards", async () => {
    const toggleBotSchedule = vi.fn(
      async (input: { botId: string; scheduleId: string; enabled: boolean }) => ({
        ok: true,
        botId: input.botId,
        scheduleId: input.scheduleId,
        enabled: input.enabled,
        updatedAt: "2026-12-31T08:05:00.000Z",
        note: "in_flight_not_interrupted" as const,
      }),
    );
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async () => ({ ok: true }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      toggleBotSchedule,
    });
    const topo = buildShowcaseBotTopology("mac-studio-01", {
      density: "cc_v3",
      mode: "live",
    });
    const coo = topo.bots.find((b) => b.botId === "acme-coo")!;

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotGraphDetailDrawer, {
          selection: { kind: "bot_schedules", bot: coo },
          hostId: "mac-studio-01",
          actorMemberId: "alice",
          topology: topo,
          flow: null,
          wideDesktop: true,
          theme: DARK_THEME,
          layout: { width: 1280, height: 800, isMobile: false } as never,
          onClose: () => {},
          onOpenTaskFlow: () => {},
          onLocateInTopology: () => {},
          onPermissionCompleted: () => {},
        }),
      );
    });

    // Common weekday cron renders readable ZH text + quiet raw cron + Enabled badge
    expect(
      collectText(findByTestId(renderer.root, "bot-graph-schedule-cron-sch_cc_coo_digest")),
    ).toContain("工作日 09:00");
    expect(
      collectText(findByTestId(renderer.root, "bot-graph-schedule-raw-cron-sch_cc_coo_digest")),
    ).toContain("0 9 * * 1-5");
    expect(
      collectText(findByTestId(renderer.root, "bot-graph-schedule-status-sch_cc_coo_digest")),
    ).toContain("已启用");

    // Complex cron falls back cleanly to raw cron without duplicate raw span
    expect(
      collectText(findByTestId(renderer.root, "bot-graph-schedule-cron-sch_cc_coo_monthly_audit")),
    ).toContain("0 8 1 * *");
    expect(
      renderer.root.findAll(
        (n) => n.props?.testID === "bot-graph-schedule-raw-cron-sch_cc_coo_monthly_audit",
      ),
    ).toHaveLength(0);

    // Toggling pause updates status badge to Paused
    await act(async () => {
      findByTestId(renderer.root, "bot-graph-schedule-toggle-sch_cc_coo_digest").props.onPress();
    });
    expect(
      collectText(findByTestId(renderer.root, "bot-graph-schedule-status-sch_cc_coo_digest")),
    ).toContain("已暂停");

    // EN locale renders English human-readable cron and status badge
    localeBox.current = "en";
    await act(async () => {
      renderer.update(
        React.createElement(BotGraphDetailDrawer, {
          selection: { kind: "bot_schedules", bot: { ...coo } },
          hostId: "mac-studio-01",
          actorMemberId: "alice",
          topology: topo,
          flow: null,
          wideDesktop: true,
          theme: DARK_THEME,
          layout: { width: 1280, height: 800, isMobile: false } as never,
          onClose: () => {},
          onOpenTaskFlow: () => {},
          onLocateInTopology: () => {},
          onPermissionCompleted: () => {},
        }),
      );
    });
    expect(
      collectText(findByTestId(renderer.root, "bot-graph-schedule-cron-sch_cc_coo_digest")),
    ).toContain("Weekdays 09:00");
    expect(
      collectText(findByTestId(renderer.root, "bot-graph-schedule-status-sch_cc_coo_digest")),
    ).toContain("Paused");
    expect(
      collectText(
        findByTestId(renderer.root, "bot-graph-schedule-status-sch_cc_coo_monthly_audit"),
      ),
    ).toContain("Enabled");

    await act(async () => {
      renderer.unmount();
    });
    localeBox.current = "zh-CN";
  });
});
