import React, { act } from "react";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotGraphDetailDrawer } from "../client/bot-graph-detail-drawer.js";
import { BotGraphLiveView } from "../client/bot-graph-live-view.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import enMessages from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
import { buildShowcaseBotTopology } from "../preview/showcase.js";
import type {
  TeamCollabWorkspacesAgentCancelInput,
  TeamCollabWorkspacesAgentCancelOutput,
} from "../shared/contracts.js";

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

describe("PR-E3 workspace agent cancel UI", () => {
  beforeEach(() => {
    localeBox.current = "zh-CN";
    resetTeamCollabHostRegistry();
  });

  afterEach(() => {
    resetTeamCollabHostRegistry();
  });

  it("opens normal confirmation modal, accepts reason, sends expectedTurnId + idempotencyKey, and refreshes on success", async () => {
    const calls: TeamCollabWorkspacesAgentCancelInput[] = [];
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async () => ({ ok: true }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      cancelWorkspaceAgent: async (input) => {
        calls.push(input);
        return {
          ok: true,
          workspaceId: input.workspaceId,
          agentId: input.agentId,
          serverId: input.serverId ?? "mac-studio-01",
          cancelledTurnId: input.expectedTurnId,
          replayed: false,
          code: "ok",
        } satisfies TeamCollabWorkspacesAgentCancelOutput;
      },
    });

    const topo = buildShowcaseBotTopology("mac-studio-01", {
      density: "cc_v3",
      mode: "live",
    });
    const baseCleanWs = topo.workspaceGroups.find((w) => w.isDirty === false)!;
    const runningAg = {
      ...baseCleanWs.activeAgents[0]!,
      runtimeStatus: "running" as const,
      activeTurnId: "turn-clean-1",
      canCancel: true,
      cancelDisabledReason: null,
      serverId: "mac-studio-01",
    };
    const cleanWs = {
      ...baseCleanWs,
      activeAgents: [runningAg],
    };
    const onRefresh = vi.fn();
    const onToast = vi.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "workspace", workspace: cleanWs }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topo}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ width: 1440, height: 900, platform: "web" } as never}
          onClose={vi.fn()}
          onOpenTaskFlow={vi.fn()}
          onLocateInTopology={vi.fn()}
          onPermissionCompleted={onRefresh}
          onToast={onToast}
        />,
      );
    });

    const btn = findByTestId(tree.root, `ws-agent-cancel-btn-${runningAg.agentId}`);
    expect(btn.props.disabled).toBe(false);

    await act(async () => {
      btn.props.onPress();
    });

    const modalText = collectText(findByTestId(tree.root, "ws-agent-cancel-modal-body"));
    expect(modalText).toContain("仅中断当前回合，保留代理与会话历史");

    const reasonInput = findByTestId(tree.root, "ws-agent-cancel-reason-input");
    await act(async () => {
      reasonInput.props.onChangeText("测试中断原因");
    });

    const confirmBtn = findByTestId(tree.root, "ws-agent-cancel-confirm-btn");
    await act(async () => {
      confirmBtn.props.onPress();
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      workspaceId: cleanWs.workspaceId,
      agentId: runningAg.agentId,
      actorMemberId: "alice",
      expectedTurnId: runningAg.activeTurnId,
      confirmDirty: false,
      reason: "测试中断原因",
    });
    expect(calls[0]!.idempotencyKey.length).toBeGreaterThan(5);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledWith(expect.objectContaining({ tone: "ok" }));
  });

  it("handles dirty_confirmation_required (and unknown dirty) with fresh idempotencyKey and explicit ack", async () => {
    const calls: TeamCollabWorkspacesAgentCancelInput[] = [];
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async () => ({ ok: true }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      cancelWorkspaceAgent: async (input) => {
        calls.push(input);
        if (!input.confirmDirty) {
          return {
            ok: false,
            workspaceId: input.workspaceId,
            agentId: input.agentId,
            serverId: "mac-studio-01",
            cancelledTurnId: "",
            replayed: false,
            code: "dirty_confirmation_required",
            isDirty: null,
            dirtyUnknown: true,
            dirtyFileCount: null,
            dirtyFiles: [],
            dirtyReason: "probe_timeout_or_unavailable",
          };
        }
        return {
          ok: true,
          workspaceId: input.workspaceId,
          agentId: input.agentId,
          serverId: "mac-studio-01",
          cancelledTurnId: input.expectedTurnId,
          replayed: false,
          code: "ok",
        };
      },
    });

    const topo = buildShowcaseBotTopology("mac-studio-01", {
      density: "cc_v3",
      mode: "live",
    });
    const unknownWs = {
      ...topo.workspaceGroups.find((w) => w.workspaceId === "ws-cc-01")!,
      isDirty: undefined,
    };
    const runningAg = unknownWs.activeAgents[0]!;
    const readyAg = {
      ...runningAg,
      runtimeStatus: "running" as const,
      canCancel: true,
      cancelDisabledReason: null,
      activeTurnId: "turn-unk-1",
    };
    const ws = { ...unknownWs, activeAgents: [readyAg] };

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "workspace", workspace: ws }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topo}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ width: 1440, height: 900, platform: "web" } as never}
          onClose={vi.fn()}
          onOpenTaskFlow={vi.fn()}
          onLocateInTopology={vi.fn()}
          onPermissionCompleted={vi.fn()}
        />,
      );
    });

    await act(async () => {
      findByTestId(tree.root, `ws-agent-cancel-btn-${readyAg.agentId}`).props.onPress();
    });
    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.onPress();
    });

    // Server returned dirty_unknown warning — confirm button must be disabled until ack toggled
    expect(findByTestId(tree.root, "ws-agent-cancel-dirty-unknown-banner")).toBeTruthy();
    expect(findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.disabled).toBe(true);

    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-dirty-ack-toggle").props.onPress();
    });
    expect(findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.disabled).toBe(false);

    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.onPress();
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.confirmDirty).toBe(false);
    expect(calls[1]!.confirmDirty).toBe(true);
    expect(calls[1]!.idempotencyKey).not.toBe(calls[0]!.idempotencyKey);
  });

  it("disables cancel button for host_offline, permission_denied, and internal_bot_protected, and surfaces turn_conflict error", async () => {
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async () => ({ ok: true }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      cancelWorkspaceAgent: async () => ({
        ok: false,
        workspaceId: "ws-conflict",
        agentId: "ag-conflict",
        serverId: "mac-studio-01",
        cancelledTurnId: "",
        replayed: false,
        code: "turn_conflict",
        currentTurnId: "turn-new",
      }),
    });

    const topo = buildShowcaseBotTopology("mac-studio-01", {
      density: "cc_v3",
      mode: "live",
    });
    const baseWs = topo.workspaceGroups[0]!;
    const baseAg = baseWs.activeAgents[0]!;
    const mixedWs = {
      ...baseWs,
      isDirty: false,
      activeAgents: [
        {
          ...baseAg,
          agentId: "ag-offline",
          runtimeStatus: "running" as const,
          activeTurnId: "t1",
          canCancel: false,
          cancelDisabledReason: "host_offline" as const,
        },
        {
          ...baseAg,
          agentId: "ag-perm",
          runtimeStatus: "running" as const,
          activeTurnId: "t2",
          canCancel: false,
          cancelDisabledReason: "permission_denied" as const,
        },
        {
          ...baseAg,
          agentId: "ag-internal",
          runtimeStatus: "running" as const,
          activeTurnId: "t3",
          canCancel: false,
          cancelDisabledReason: "internal_bot_protected" as const,
        },
        {
          ...baseAg,
          agentId: "ag-conflict",
          runtimeStatus: "running" as const,
          activeTurnId: "t-old",
          canCancel: true,
          cancelDisabledReason: null,
        },
      ],
    };

    const onRefresh = vi.fn();
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "workspace", workspace: mixedWs }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topo}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ width: 1440, height: 900, platform: "web" } as never}
          onClose={vi.fn()}
          onOpenTaskFlow={vi.fn()}
          onLocateInTopology={vi.fn()}
          onPermissionCompleted={onRefresh}
        />,
      );
    });

    expect(findByTestId(tree.root, "ws-agent-cancel-btn-ag-offline").props.disabled).toBe(true);
    expect(findByTestId(tree.root, "ws-agent-cancel-btn-ag-perm").props.disabled).toBe(true);
    expect(findByTestId(tree.root, "ws-agent-cancel-btn-ag-internal").props.disabled).toBe(true);

    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-btn-ag-conflict").props.onPress();
    });
    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.onPress();
    });

    const errBanner = collectText(findByTestId(tree.root, "ws-agent-cancel-error-banner"));
    expect(errBanner).toContain("代理已进入新回合，请刷新后重试");
    expect(findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.disabled).toBe(true);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("rotates idempotencyKey after non-ok response and reason edits, handles replayed/error codes, and guards onOpenChange", async () => {
    const calls: TeamCollabWorkspacesAgentCancelInput[] = [];
    const responses: TeamCollabWorkspacesAgentCancelOutput[] = [
      {
        ok: false,
        workspaceId: "ws-err",
        agentId: "ag-err",
        serverId: "mac-studio-01",
        cancelledTurnId: "",
        replayed: false,
        code: "host_offline",
      },
      {
        ok: false,
        workspaceId: "ws-err",
        agentId: "ag-err",
        serverId: "mac-studio-01",
        cancelledTurnId: "",
        replayed: false,
        code: "permission_denied",
      },
      {
        ok: false,
        workspaceId: "ws-err",
        agentId: "ag-err",
        serverId: "mac-studio-01",
        cancelledTurnId: "",
        replayed: false,
        code: "internal_bot_protected",
      },
      {
        ok: true,
        workspaceId: "ws-err",
        agentId: "ag-err",
        serverId: "mac-studio-01",
        cancelledTurnId: "turn-e1",
        replayed: true,
        code: "ok",
      },
    ];
    let respIdx = 0;
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async () => ({ ok: true }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      cancelWorkspaceAgent: async (input) => {
        calls.push(input);
        return responses[respIdx++]!;
      },
    });

    const topo = buildShowcaseBotTopology("mac-studio-01", {
      density: "cc_v3",
      mode: "live",
    });
    const baseWs = topo.workspaceGroups.find((w) => w.isDirty === false)!;
    const targetAg = {
      ...baseWs.activeAgents[0]!,
      agentId: "ag-err",
      runtimeStatus: "running" as const,
      activeTurnId: "turn-e1",
      canCancel: true,
      cancelDisabledReason: null,
    };
    const ws = { ...baseWs, nodeKey: "ws:ws-err", workspaceId: "ws-err", activeAgents: [targetAg] };
    const onOpenChange = vi.fn();
    const onToast = vi.fn();
    const onRefresh = vi.fn();
    const onConsume = vi.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "workspace", workspace: ws }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topo}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ width: 1440, height: 900, platform: "web" } as never}
          onClose={vi.fn()}
          onOpenTaskFlow={vi.fn()}
          onLocateInTopology={vi.fn()}
          onPermissionCompleted={onRefresh}
          onConfirmModalOpenChange={onOpenChange}
          onToast={onToast}
          pendingCancelTarget={{ workspace: ws, agent: targetAg }}
          onConsumePendingCancelTarget={onConsume}
        />,
      );
    });

    // pendingCancelTarget consumed and modal opened once
    expect(onConsume).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(true);

    // 1. host_offline
    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.onPress();
    });
    expect(collectText(findByTestId(tree.root, "ws-agent-cancel-error-banner"))).toContain(
      "目标主机离线或不可达，未执行中断，请恢复连接后重试",
    );

    // 2. reason change rotates key + permission_denied
    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-reason-input").props.onChangeText("updated reason");
    });
    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.onPress();
    });
    expect(collectText(findByTestId(tree.root, "ws-agent-cancel-error-banner"))).toContain(
      "无权中断该工作区的代理回合",
    );

    // 3. internal_bot_protected
    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.onPress();
    });
    expect(collectText(findByTestId(tree.root, "ws-agent-cancel-error-banner"))).toContain(
      "受管团队助手暂不支持在此中断",
    );

    // 4. replayed toast
    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.onPress();
    });
    expect(onToast).toHaveBeenCalledWith(
      expect.objectContaining({
        tone: "ok",
        message: "该中断请求已处理过，未重复执行",
      }),
    );
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(new Set(calls.map((c) => c.idempotencyKey)).size).toBe(4);
  });

  it("handles not_found by disabling confirm and requesting refresh, and avoids calling onOpenChange on closed mount", async () => {
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async () => ({ ok: true }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      cancelWorkspaceAgent: async () => ({
        ok: false,
        workspaceId: "ws-nf",
        agentId: "ag-nf",
        serverId: "mac-studio-01",
        cancelledTurnId: "",
        replayed: false,
        code: "not_found",
      }),
    });

    const topo = buildShowcaseBotTopology("mac-studio-01", {
      density: "cc_v3",
      mode: "live",
    });
    const baseWs = topo.workspaceGroups.find((w) => w.isDirty === false)!;
    const targetAg = {
      ...baseWs.activeAgents[0]!,
      agentId: "ag-nf",
      runtimeStatus: "running" as const,
      activeTurnId: "turn-nf",
      canCancel: true,
      cancelDisabledReason: null,
    };
    const ws = { ...baseWs, nodeKey: "ws:ws-nf", workspaceId: "ws-nf", activeAgents: [targetAg] };
    const onOpenChange = vi.fn();
    const onRefresh = vi.fn();

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "workspace", workspace: ws }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topo}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ width: 1440, height: 900, platform: "web" } as never}
          onClose={vi.fn()}
          onOpenTaskFlow={vi.fn()}
          onLocateInTopology={vi.fn()}
          onPermissionCompleted={onRefresh}
          onConfirmModalOpenChange={onOpenChange}
        />,
      );
    });
    expect(onOpenChange).not.toHaveBeenCalled();

    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-btn-ag-nf").props.onPress();
    });
    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.onPress();
    });
    expect(collectText(findByTestId(tree.root, "ws-agent-cancel-error-banner"))).toContain(
      "未找到目标代理，可能已关闭或移除，请刷新后重试",
    );
    expect(findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.disabled).toBe(true);
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // Switching selection resets cancelTarget and closes modal
    await act(async () => {
      tree.update(
        <BotGraphDetailDrawer
          selection={{ kind: "workspace", workspace: baseWs }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topo}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ width: 1440, height: 900, platform: "web" } as never}
          onClose={vi.fn()}
          onOpenTaskFlow={vi.fn()}
          onLocateInTopology={vi.fn()}
          onPermissionCompleted={onRefresh}
          onConfirmModalOpenChange={onOpenChange}
        />,
      );
    });
    expect(tree.root.findAll((n) => n.props?.testID === "ws-agent-cancel-modal-body")).toHaveLength(
      0,
    );
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it("aligns BotGraphLiveView card cancel guards with host API, workspaceId, and cancelDisabledReason", async () => {
    const topo = buildShowcaseBotTopology("mac-studio-01", {
      density: "cc_v3",
      mode: "live",
    });
    const baseWs = topo.workspaceGroups.find((w) => w.workspaceId === "ws-cc-05")!;
    const okAgent = {
      ...baseWs.activeAgents[1]!,
      runtimeStatus: "running" as const,
      activeTurnId: "turn-card-1",
      canCancel: true,
      cancelDisabledReason: null,
    };
    const missingTurnWs = {
      ...topo.workspaceGroups.find((w) => w.workspaceId === "ws-cc-02")!,
      activeAgents: [
        {
          ...baseWs.activeAgents[1]!,
          agentId: "ag-missing-turn",
          runtimeStatus: "running" as const,
          activeTurnId: undefined,
          canCancel: true,
          cancelDisabledReason: null,
        },
      ],
    };
    const cardTopo = {
      ...topo,
      workspaceGroups: [{ ...baseWs, activeAgents: [okAgent] }, missingTurnWs],
    };
    const onRequestCancel = vi.fn();

    // Without host cancelWorkspaceAgent API, button stays disabled
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphLiveView
          topology={cardTopo}
          hostId="mac-studio-01"
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          onToggle30dOverlay={vi.fn()}
          onToggleIdleBots={vi.fn()}
          onSelect={vi.fn()}
          onOpenBotSchedules={vi.fn()}
          onRequestCancelAgent={onRequestCancel}
          onOpenRootTask={vi.fn()}
          onJumpToTriggers={vi.fn()}
          onJumpToArchivedWorkspaces={vi.fn()}
        />,
      );
    });
    expect(findByTestId(tree.root, "bot-live-ws-cancel-ws-cc-05").props.disabled).toBe(true);
    expect(
      findByTestId(tree.root, "bot-live-ws-cancel-ws-cc-02").props.accessibilityLabel,
    ).toContain("暂未获取到当前回合信息");

    // Once host exposes cancelWorkspaceAgent, ws-cc-05 becomes enabled and invokes callback
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async () => ({ ok: true }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      cancelWorkspaceAgent: async () => ({
        ok: true,
        workspaceId: "ws-cc-05",
        agentId: okAgent.agentId,
        serverId: "mac-studio-01",
        cancelledTurnId: "turn-card-1",
        replayed: false,
        code: "ok",
      }),
    });
    await act(async () => {
      tree.update(
        <BotGraphLiveView
          topology={{ ...cardTopo }}
          hostId="mac-studio-01"
          show30dOverlay={false}
          showIdleBots={false}
          selectedKey={null}
          containerWidth={1440}
          theme={DARK_THEME}
          onToggle30dOverlay={vi.fn()}
          onToggleIdleBots={vi.fn()}
          onSelect={vi.fn()}
          onOpenBotSchedules={vi.fn()}
          onRequestCancelAgent={onRequestCancel}
          onOpenRootTask={vi.fn()}
          onJumpToTriggers={vi.fn()}
          onJumpToArchivedWorkspaces={vi.fn()}
        />,
      );
    });
    const enabledBtn = findByTestId(tree.root, "bot-live-ws-cancel-ws-cc-05");
    expect(enabledBtn.props.disabled).toBe(false);
    await act(async () => {
      enabledBtn.props.onPress();
    });
    expect(onRequestCancel).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-cc-05" }),
      expect.objectContaining({ agentId: okAgent.agentId }),
    );
  });

  it("uses neutral unknown-outcome copy on in-flight cancel timeout/disconnect while preserving explicit pre-cancel host_offline copy", async () => {
    let mode:
      | "offline"
      | "offline_network_hostname"
      | "timeout_res"
      | "cancel_failed_timeout"
      | "cancel_failed_plain"
      | "timeout_throw" = "offline";
    const onRefresh = vi.fn();
    registerTeamCollabHost({
      hostId: "mac-studio-01",
      assignWorkspace: async () => ({ ok: true }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      cancelWorkspaceAgent: async () => {
        if (mode === "timeout_throw") {
          throw new Error("Request timed out after 10000ms");
        }
        if (mode === "cancel_failed_timeout") {
          return {
            ok: false,
            workspaceId: "ws-unk",
            agentId: "ag-unk",
            serverId: "mac-studio-01",
            cancelledTurnId: "",
            replayed: false,
            code: "cancel_failed",
            message: "request timed out",
          };
        }
        if (mode === "cancel_failed_plain") {
          return {
            ok: false,
            workspaceId: "ws-unk",
            agentId: "ag-unk",
            serverId: "mac-studio-01",
            cancelledTurnId: "",
            replayed: false,
            code: "cancel_failed",
            message: "permission revoked mid-call",
          };
        }
        let message = "Target host 'remote-1' is offline (offline).";
        if (mode === "offline_network_hostname") {
          message = "Target host 'network-dev1' is offline (offline).";
        } else if (mode === "timeout_res") {
          message = "Target host timed out or disconnected while cancelling turn.";
        }
        return {
          ok: false,
          workspaceId: "ws-unk",
          agentId: "ag-unk",
          serverId: "mac-studio-01",
          cancelledTurnId: "",
          replayed: false,
          code: "host_offline",
          message,
        };
      },
    });

    const topo = buildShowcaseBotTopology("mac-studio-01", {
      density: "cc_v3",
      mode: "live",
    });
    const baseWs = topo.workspaceGroups.find((w) => w.isDirty === false)!;
    const targetAg = {
      ...baseWs.activeAgents[0]!,
      agentId: "ag-unk",
      runtimeStatus: "running" as const,
      activeTurnId: "turn-unk-copy",
      canCancel: true,
      cancelDisabledReason: null,
    };
    const ws = { ...baseWs, nodeKey: "ws:ws-unk", workspaceId: "ws-unk", activeAgents: [targetAg] };

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGraphDetailDrawer
          selection={{ kind: "workspace", workspace: ws }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topo}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ width: 1440, height: 900, platform: "web" } as never}
          onClose={vi.fn()}
          onOpenTaskFlow={vi.fn()}
          onLocateInTopology={vi.fn()}
          onPermissionCompleted={onRefresh}
        />,
      );
    });

    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-btn-ag-unk").props.onPress();
    });

    // 1. Explicit pre-cancel offline keeps "未执行中断"
    mode = "offline";
    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.onPress();
    });
    expect(collectText(findByTestId(tree.root, "ws-agent-cancel-error-banner"))).toContain(
      "目标主机离线或不可达，未执行中断，请恢复连接后重试",
    );

    // 1b. Pre-cancel offline whose serverId contains "network" still shows explicit host_offline copy
    mode = "offline_network_hostname";
    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.onPress();
    });
    expect(collectText(findByTestId(tree.root, "ws-agent-cancel-error-banner"))).toContain(
      "目标主机离线或不可达，未执行中断，请恢复连接后重试",
    );

    // 2. Server-side 10s cancel timeout/disconnect ("while cancelling") shows neutral copy and refreshes
    mode = "timeout_res";
    const refreshBeforeWhileCancelling = onRefresh.mock.calls.length;
    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.onPress();
    });
    const zhTimeoutText = collectText(findByTestId(tree.root, "ws-agent-cancel-error-banner"));
    expect(zhTimeoutText).toContain("连接中断或超时，未能确认中断结果，请刷新查看状态");
    expect(zhTimeoutText).not.toContain("未执行中断");
    expect(onRefresh.mock.calls.length).toBe(refreshBeforeWhileCancelling + 1);

    // 2b. cancel_failed carrying timeout text shows neutral unknown-outcome copy and refreshes
    mode = "cancel_failed_timeout";
    const refreshBeforeCancelFailedTimeout = onRefresh.mock.calls.length;
    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.onPress();
    });
    expect(collectText(findByTestId(tree.root, "ws-agent-cancel-error-banner"))).toContain(
      "连接中断或超时，未能确认中断结果，请刷新查看状态",
    );
    expect(onRefresh.mock.calls.length).toBe(refreshBeforeCancelFailedTimeout + 1);

    // 2c. Non-timeout cancel_failed keeps generic error message without triggering refresh
    mode = "cancel_failed_plain";
    const refreshBeforePlainFail = onRefresh.mock.calls.length;
    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.onPress();
    });
    expect(collectText(findByTestId(tree.root, "ws-agent-cancel-error-banner"))).toContain(
      "permission revoked mid-call",
    );
    expect(onRefresh.mock.calls.length).toBe(refreshBeforePlainFail);

    // 3. Thrown RPC timeout in EN shows neutral English copy and triggers refresh
    localeBox.current = "en";
    await act(async () => {
      tree.update(
        <BotGraphDetailDrawer
          selection={{ kind: "workspace", workspace: { ...ws } }}
          hostId="mac-studio-01"
          actorMemberId="alice"
          topology={topo}
          flow={null}
          wideDesktop
          theme={DARK_THEME}
          layout={{ width: 1440, height: 900, platform: "web" } as never}
          onClose={vi.fn()}
          onOpenTaskFlow={vi.fn()}
          onLocateInTopology={vi.fn()}
          onPermissionCompleted={onRefresh}
        />,
      );
    });
    mode = "timeout_throw";
    const refreshBeforeThrow = onRefresh.mock.calls.length;
    await act(async () => {
      findByTestId(tree.root, "ws-agent-cancel-confirm-btn").props.onPress();
    });
    const enTimeoutText = collectText(findByTestId(tree.root, "ws-agent-cancel-error-banner"));
    expect(enTimeoutText).toContain(
      "Connection lost or timed out. Could not confirm whether the turn was interrupted; refresh to verify.",
    );
    expect(enTimeoutText).not.toContain("Nothing was interrupted");
    expect(onRefresh.mock.calls.length).toBe(refreshBeforeThrow + 1);
    localeBox.current = "zh-CN";
  });
});
