import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { Text } from "react-native";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCNMessages from "../client/locales/zh-CN.json";
import * as previewHost from "../preview/host.js";
import { SHOWCASE_DELEGATION_CARD_SCENARIOS } from "../preview/showcase.js";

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

const mocks = vi.hoisted(() => ({
  openExternalUrl: vi.fn(async () => {}),
  toastShow: vi.fn(),
  toastError: vi.fn(),
  getPaseoClient: vi.fn(() => null),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: <T,>(config: T) => config,
  getPaseoClient: mocks.getPaseoClient,
  openExternalUrl: mocks.openExternalUrl,
  useSettings: () => [{ status: "missing", values: {} }, () => {}],
  useTranslation: () => ({ t: lookupLocaleMessage, locale: "en" }),
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  return {
    Icon: ({ name }: { name?: string }) =>
      ReactMod.createElement(RnMod.View, { accessibilityLabel: `icon:${name ?? "unknown"}` }),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement(RnMod.View, props),
    useToast: () => ({ show: mocks.toastShow, error: mocks.toastError }),
  };
});

import {
  BotDelegationTimelineCard,
  type DelegationTaskEventListener,
} from "../client/bot-delegation-timeline-card.js";
import { resetTeamCollabHostRegistry } from "../client/host-registry.js";
import type { BotTaskChangeEvent, BotTaskDetail } from "../shared/bot-tasks.js";
import {
  buildDelegationCardViewModel,
  DELEGATION_STALL_THRESHOLD_MS,
  formatDelegationElapsed,
  isDelegationCardTerminalStatus,
  parseDelegationToolCall,
  sanitizeSafeHttpUrl,
  TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
  TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
  TEAM_COLLAB_DELEGATION_CARD_TRANSFORMER_ID,
  transformDelegationToolCallItem,
  type DelegationCardTimelineData,
} from "../shared/delegation-card-model.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONTRIBUTION_ID_RE = /^[a-z][a-z0-9-]*$/;

function textOf(node: ReactTestInstance): string {
  return node
    .findAllByType(Text)
    .map((t) => {
      const ch = t.props.children;
      if (Array.isArray(ch)) return ch.map(String).join("");
      return ch == null ? "" : String(ch);
    })
    .join(" ");
}

function makeFakeDocument(initialState: "visible" | "hidden" = "visible") {
  let state = initialState;
  const listeners = new Set<() => void>();
  return {
    get visibilityState() {
      return state;
    },
    setVisibility(next: "visible" | "hidden") {
      state = next;
      listeners.forEach((fn) => fn());
    },
    addEventListener(name: string, fn: () => void) {
      if (name === "visibilitychange") listeners.add(fn);
    },
    removeEventListener(name: string, fn: () => void) {
      if (name === "visibilitychange") listeners.delete(fn);
    },
    hasFocus: () => state === "visible",
    listenerCount: () => listeners.size,
  };
}

function makeBaseTaskDetail(overrides?: {
  status?: BotTaskDetail["task"]["status"];
  delegationStatus?:
    | "running"
    | "waiting_permission"
    | "needs_input"
    | "completed"
    | "failed"
    | "canceled";
  taskId?: string;
  delegationId?: string;
}): BotTaskDetail {
  const base = SHOWCASE_DELEGATION_CARD_SCENARIOS[0]!.detail!;
  const taskId = overrides?.taskId ?? base.task.taskId;
  const delegationId = overrides?.delegationId ?? "del_acme_run_01";
  const status = overrides?.status ?? base.task.status;
  const delegationStatus = overrides?.delegationStatus ?? "running";
  return {
    ...base,
    task: {
      ...base.task,
      taskId,
      rootTaskId: taskId,
      status,
    },
    delegations: (base.delegations ?? []).map((run) => ({
      ...run,
      taskId,
      delegationId,
      status: delegationStatus,
    })),
  };
}

describe("shared/delegation-card-model", () => {
  it("keeps contribution IDs within Paseo strict regex", () => {
    expect(CONTRIBUTION_ID_RE.test(TEAM_COLLAB_DELEGATION_CARD_TRANSFORMER_ID)).toBe(true);
    expect(CONTRIBUTION_ID_RE.test(TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND)).toBe(true);
    expect(TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION).toBe(1);
  });

  it("parses direct team_bot_delegate call with structuredContent", () => {
    const parsed = parseDelegationToolCall({
      type: "tool_call",
      callId: "call_1",
      name: "team_bot_delegate",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {
          botId: "release-conductor",
          title: "Verify checkout canary",
          intent: "review_changes",
          mode: "async",
        },
        output: {
          structuredContent: {
            delegationId: "del_1",
            taskId: "tsk_1",
            botId: "release-conductor",
            botName: "Release Conductor",
            threadId: "thr_1",
            threadTitle: "Verify checkout canary",
            intent: "review_changes",
            mode: "async",
            status: "running",
          },
        },
      },
    });

    expect(parsed).not.toBeNull();
    expect(parsed?.delegationId).toBe("del_1");
    expect(parsed?.taskId).toBe("tsk_1");
    expect(parsed?.botId).toBe("release-conductor");
    expect(parsed?.botName).toBe("Release Conductor");
    expect(parsed?.threadId).toBe("thr_1");
    expect(parsed?.intent).toBe("review_changes");
    expect(parsed?.initialStatus).toBe("running");
  });

  it("parses call_mcp_tool wrapped team_bot_delegate call and redacts secrets", () => {
    const parsed = parseDelegationToolCall({
      type: "tool_call",
      callId: "call_mcp_1",
      name: "call_mcp_tool",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {
          ServerName: "paseo",
          ToolName: "team_bot_delegate",
          Arguments: {
            botId: "qa-sentinel",
            title: "Run smoke suite",
            task: "Check token sk-1234567890abcdefghijklmnop",
          },
        },
        output: {
          content: [
            {
              type: "text",
              text: "Delegated task to QA Sentinel (qa-sentinel) in thread 'Run smoke suite' (delegationId=del_mcp_1, taskId=tsk_mcp_1, intent=task). Running asynchronously.",
            },
          ],
        },
      },
    });

    expect(parsed).not.toBeNull();
    expect(parsed?.toolName).toBe("team_bot_delegate");
    expect(parsed?.delegationId).toBe("del_mcp_1");
    expect(parsed?.taskId).toBe("tsk_mcp_1");
    expect(parsed?.botName).toBe("QA Sentinel");
    expect(parsed?.rawCallJson).not.toContain("sk-1234567890abcdefghijklmnop");
  });

  it("parses [Bot Result ...] and paused/fallback text output formats", () => {
    const terminal = parseDelegationToolCall({
      type: "tool_call",
      callId: "call_term",
      name: "mcp__paseo__team_bot_delegate",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { botId: "code-reviewer" },
        output:
          "[Bot Result · Code Reviewer (code-reviewer) · Task ID: tsk_term_1 · status=completed · verdict=approve]\nAll checks passed for https://git.acme.example/acme/app/pull/77",
      },
    });
    expect(terminal?.taskId).toBe("tsk_term_1");
    expect(terminal?.initialStatus).toBe("completed");
    expect(terminal?.verdict).toBe("approve");
    expect(terminal?.resultSummary).toContain("All checks passed");

    const paused = parseDelegationToolCall({
      type: "tool_call",
      callId: "call_pause",
      name: "team_bot_delegate",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { botId: "billing-steward" },
        output:
          "Bot Billing Steward (billing-steward) is currently waiting for user approval in thread 'DB migrate' (delegationId=del_p_1, taskId=tsk_p_1).\nBot note: Ready to apply index.",
      },
    });
    expect(paused?.initialStatus).toBe("waiting_permission");
    expect(paused?.delegationId).toBe("del_p_1");
    expect(paused?.taskId).toBe("tsk_p_1");
  });

  it("passes through non-target tools and degrades safely on missing fields", () => {
    expect(
      transformDelegationToolCallItem({
        type: "tool_call",
        callId: "call_other",
        name: "read_file",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: { Path: "/tmp/a" }, output: "ok" },
      }),
    ).toBeUndefined();

    expect(
      transformDelegationToolCallItem({
        type: "tool_call",
        callId: "call_mcp_other",
        name: "call_mcp_tool",
        status: "completed",
        error: null,
        detail: {
          type: "unknown",
          input: { ToolName: "team_bot_list", Arguments: {} },
          output: {},
        },
      }),
    ).toBeUndefined();

    expect(
      transformDelegationToolCallItem({
        type: "tool_call",
        callId: "call_empty",
        name: "team_bot_delegate",
        status: "running",
        error: null,
        detail: { type: "unknown", input: {}, output: null },
      }),
    ).toBeUndefined();

    const circular: Record<string, unknown> = { botId: "alpha", title: "Circular test" };
    circular.self = circular;
    const safe = parseDelegationToolCall({
      type: "tool_call",
      callId: "call_circ",
      name: "team_bot_delegate",
      status: "running",
      error: null,
      detail: { type: "unknown", input: circular, output: null },
    });
    expect(safe?.botId).toBe("alpha");
    expect(safe?.rawCallJson).toContain("[Circular]");
  });

  it("validates safe HTTP(S) PR URLs, terminal statuses, and elapsed formatting", () => {
    expect(sanitizeSafeHttpUrl("https://git.acme.example/acme/app/pull/42")).toBe(
      "https://git.acme.example/acme/app/pull/42",
    );
    expect(sanitizeSafeHttpUrl("http://git.acme.example/acme/app/pull/42")).toBe(
      "http://git.acme.example/acme/app/pull/42",
    );
    expect(sanitizeSafeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeSafeHttpUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeSafeHttpUrl("https://user:pass@git.acme.example/acme/app/pull/42")).toBeNull();

    expect(isDelegationCardTerminalStatus("completed")).toBe(true);
    expect(isDelegationCardTerminalStatus("failed")).toBe(true);
    expect(isDelegationCardTerminalStatus("cancelled")).toBe(true);
    expect(isDelegationCardTerminalStatus("running")).toBe(false);
    expect(isDelegationCardTerminalStatus("waiting_approval")).toBe(false);

    expect(formatDelegationElapsed(5_000)).toBe("5s");
    expect(formatDelegationElapsed(65_000)).toBe("1m 05s");
    expect(formatDelegationElapsed(3_720_000)).toBe("1h 02m");
    expect(formatDelegationElapsed(-10)).toBeNull();
  });

  it("rejects unsafe PR URLs when building view model", () => {
    const data: DelegationCardTimelineData = {
      ...SHOWCASE_DELEGATION_CARD_SCENARIOS[0]!.data,
      resultSummary: "Check javascript:alert(1)",
    };
    const baseDetail = makeBaseTaskDetail();
    const detail: BotTaskDetail = {
      ...baseDetail,
      task: {
        ...baseDetail.task,
        deliverables: [
          {
            deliverableId: "d_bad",
            taskId: baseDetail.task.taskId,
            kind: "pr",
            label: "Bad PR",
            ref: "javascript:alert(1)",
            createdBy: "bot",
            createdAt: new Date().toISOString(),
          },
        ],
      },
    };
    const vm = buildDelegationCardViewModel(data, detail, { nowMs: Date.now() });
    expect(vm.prLink).toBeNull();
  });

  it("parses real Paseo host ACP/Antigravity, Codex, and content-array tool_call shapes", () => {
    const acpPlainText = parseDelegationToolCall({
      type: "tool_call",
      callId: "call_acp_1",
      name: "other",
      mcp: { server: "paseo", tool: "team_bot_delegate" },
      status: "completed",
      error: null,
      detail: {
        type: "plain_text",
        label: "paseo.team_bot_delegate",
        text: "Delegated task to Release Conductor (release-conductor) in thread 'Canary verify' (delegationId=del_acp_1, taskId=tsk_acp_1, intent=task). Running asynchronously.",
        icon: "wrench",
      },
      metadata: {
        kind: "other",
        title: "paseo.team_bot_delegate",
      },
    });
    expect(acpPlainText).not.toBeNull();
    expect(acpPlainText?.toolName).toBe("team_bot_delegate");
    expect(acpPlainText?.delegationId).toBe("del_acp_1");
    expect(acpPlainText?.taskId).toBe("tsk_acp_1");
    expect(acpPlainText?.threadTitle).toBe("Canary verify");

    const acpMetaTitle = parseDelegationToolCall({
      type: "tool_call",
      callId: "call_acp_2",
      name: "other",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {
          ServerName: "paseo",
          ToolName: "team_bot_delegate",
          Arguments: { botId: "qa-sentinel", title: "ACP wrapped run" },
        },
        output: [
          {
            type: "text",
            text: "Delegated task to QA Sentinel (qa-sentinel) in thread 'ACP wrapped run' (delegationId=del_acp_2, taskId=tsk_acp_2, intent=task).",
          },
        ],
      },
      metadata: { kind: "other", title: "call_mcp_tool" },
    });
    expect(acpMetaTitle?.delegationId).toBe("del_acp_2");
    expect(acpMetaTitle?.taskId).toBe("tsk_acp_2");

    const codexShape = parseDelegationToolCall({
      type: "tool_call",
      callId: "call_codex_1",
      name: "paseo.team_bot_delegate",
      mcp: { server: "paseo", tool: "team_bot_delegate" },
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { botId: "code-reviewer", title: "Codex review" },
        output: {
          structuredContent: {
            delegationId: "del_codex_1",
            taskId: "tsk_codex_1",
            botId: "code-reviewer",
            status: "running",
          },
        },
      },
    });
    expect(codexShape?.delegationId).toBe("del_codex_1");
    expect(codexShape?.taskId).toBe("tsk_codex_1");
  });

  it("derives 4-state health transitions and omits L-1 dead fields", () => {
    const baseData = SHOWCASE_DELEGATION_CARD_SCENARIOS[0]!.data;
    const baseNow = Date.parse("2026-12-29T05:00:00.000Z");
    const agoIso = (ms: number) => new Date(baseNow - ms).toISOString();

    const activeDetail = makeBaseTaskDetail({ status: "in_progress", delegationStatus: "running" });
    activeDetail.task.progress = undefined;
    activeDetail.task.updatedAt = agoIso(DELEGATION_STALL_THRESHOLD_MS - 1_000);
    activeDetail.task.executionSummary.links = [
      {
        ...activeDetail.task.executionSummary.links[0]!,
        lastActivityAt: agoIso(DELEGATION_STALL_THRESHOLD_MS - 1_000),
      },
    ];
    activeDetail.delegations = activeDetail.delegations?.map((d) => ({
      ...d,
      updatedAt: agoIso(DELEGATION_STALL_THRESHOLD_MS - 1_000),
    }));

    const normalVm = buildDelegationCardViewModel(baseData, activeDetail, { nowMs: baseNow });
    expect(normalVm.healthState).toBe("normal");
    expect(normalVm.stalledMinutes).toBeNull();
    expect("pendingPermissionCount" in normalVm).toBe(false);
    expect("canApproveInPlace" in normalVm).toBe(false);

    const stalledDetail = makeBaseTaskDetail({
      status: "in_progress",
      delegationStatus: "running",
    });
    stalledDetail.task.progress = undefined;
    stalledDetail.task.updatedAt = agoIso(DELEGATION_STALL_THRESHOLD_MS);
    stalledDetail.task.executionSummary.links = [
      {
        ...stalledDetail.task.executionSummary.links[0]!,
        lastActivityAt: agoIso(DELEGATION_STALL_THRESHOLD_MS),
      },
    ];
    stalledDetail.delegations = stalledDetail.delegations?.map((d) => ({
      ...d,
      updatedAt: agoIso(DELEGATION_STALL_THRESHOLD_MS),
    }));
    const stalledVm = buildDelegationCardViewModel(baseData, stalledDetail, { nowMs: baseNow });
    expect(stalledVm.healthState).toBe("stalled");
    expect(stalledVm.stalledMinutes).toBe(5);

    const waitDetail = makeBaseTaskDetail({
      status: "waiting",
      delegationStatus: "waiting_permission",
    });
    const waitVm = buildDelegationCardViewModel(baseData, waitDetail, { nowMs: baseNow });
    expect(waitVm.healthState).toBe("waiting");

    // Permanent callback failure keeps terminal delegation in callback_failed state.
    const cbFailScenario = SHOWCASE_DELEGATION_CARD_SCENARIOS.find(
      (s) => s.id === "callback-failed",
    )!;
    const cbFailVm = buildDelegationCardViewModel(cbFailScenario.data, cbFailScenario.detail, {
      nowMs: Date.now(),
    });
    expect(cbFailVm.healthState).toBe("callback_failed");
    expect(cbFailVm.callbackAttempts).toBe(3);
    expect(cbFailVm.callbackRetryability).toBe("permanent");

    // Retryable error with scheduled nextRetryAt is NOT treated as callback_failed.
    const retryingDetail = makeBaseTaskDetail({ status: "done", delegationStatus: "completed" });
    retryingDetail.task.executionSummary.links = [
      {
        linkId: "lnk_retry",
        kind: "delegation",
        targetId: "del_acme_run_01",
        relation: "executes",
        targetBotId: "release-conductor",
        workspaceId: "ws-apple-pay",
        label: "Release Conductor",
        runtimeStatus: "completed",
        pendingPermissions: 0,
        callbackDelivered: false,
        callbackAttempts: 1,
        callbackLastError: "Transient timeout",
        callbackRetryability: "retryable",
        callbackNextRetryAt: new Date(baseNow + 30_000).toISOString(),
      },
    ];
    const retryingVm = buildDelegationCardViewModel(baseData, retryingDetail, { nowMs: baseNow });
    expect(retryingVm.healthState).toBe("terminal");

    // Delivered callback ignores stale lastError.
    const deliveredDetail = makeBaseTaskDetail({ status: "done", delegationStatus: "completed" });
    deliveredDetail.task.executionSummary.links = [
      {
        ...retryingDetail.task.executionSummary.links[0]!,
        callbackDelivered: true,
        callbackAttempts: 4,
        callbackRetryability: "permanent",
      },
    ];
    const deliveredVm = buildDelegationCardViewModel(baseData, deliveredDetail, { nowMs: baseNow });
    expect(deliveredVm.healthState).toBe("terminal");
  });

  it("keeps zh-CN and en delegationCard locale keys symmetrical", () => {
    expect(Object.keys(zhCNMessages.delegationCard).sort()).toEqual(
      Object.keys(enMessages.delegationCard).sort(),
    );
  });
});

describe("BotDelegationTimelineCard", () => {
  const theme = previewHost.getPreviewTheme();
  const layout = { compact: false, platform: "web" as const };
  const host = { id: "mac-studio-01", label: "mac-studio-01" };
  let originalDocument: unknown;

  beforeEach(() => {
    vi.useFakeTimers();
    originalDocument = (globalThis as { document?: unknown }).document;
    mocks.openExternalUrl.mockClear();
    mocks.toastShow.mockClear();
    mocks.toastError.mockClear();
    mocks.getPaseoClient.mockReturnValue(null);
    resetTeamCollabHostRegistry();
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as { document?: unknown }).document = originalDocument;
  });

  it("renders running state with child steps, lastNote, safe PR link, and raw call toggle", async () => {
    const scenario = SHOWCASE_DELEGATION_CARD_SCENARIOS[0]!;
    const onOpenThread = vi.fn();
    const onOpenTask = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;

    await act(async () => {
      renderer = TestRenderer.create(
        <BotDelegationTimelineCard
          theme={theme}
          layout={layout}
          host={host}
          agentId="ag-acme-main"
          hostId="mac-studio-01"
          actorMemberId="alice"
          timestamp={new Date()}
          onOpenThread={onOpenThread}
          onOpenTask={onOpenTask}
          initialTaskDetail={scenario.detail}
          item={{
            type: "plugin",
            kind: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
            version: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
            data: scenario.data,
          }}
        />,
      );
    });

    const cardId = `bot-delegation-card-${scenario.data.delegationId}`;
    const card = renderer.root.findByProps({ testID: cardId });
    const fullText = textOf(card);
    expect(fullText).toContain("Release Conductor");
    expect(fullText).toContain("Steps 2/3");
    expect(fullText).toContain("PR #418");

    const prBtn = renderer.root.findByProps({ testID: `${cardId}-pr-link` });
    await act(async () => {
      prBtn.props.onPress();
    });
    expect(mocks.openExternalUrl).toHaveBeenCalledWith(
      "https://git.acme.example/acme/checkout/pull/418",
    );

    expect(renderer.root.findAllByProps({ testID: `${cardId}-raw-call` })).toHaveLength(0);
    const rawBtn = renderer.root
      .findAll((n) => n.props?.accessibilityLabel === "View raw call")
      .find((n) => typeof n.props?.onPress === "function");
    expect(rawBtn).toBeTruthy();
    await act(async () => {
      rawBtn!.props.onPress();
    });
    expect(renderer.root.findAllByProps({ testID: `${cardId}-raw-call` })).toHaveLength(1);
    await act(async () => {
      renderer.unmount();
    });
  });

  it("renders InPlacePermissionPanel when waiting for approval", async () => {
    const scenario = SHOWCASE_DELEGATION_CARD_SCENARIOS[1]!;
    let renderer!: TestRenderer.ReactTestRenderer;

    await act(async () => {
      renderer = TestRenderer.create(
        <BotDelegationTimelineCard
          theme={theme}
          layout={layout}
          host={host}
          agentId="ag-acme-main"
          hostId="mac-studio-01"
          actorMemberId="alice"
          timestamp={new Date()}
          initialTaskDetail={scenario.detail}
          initialPermission={scenario.permission}
          initialOwner={scenario.owner}
          item={{
            type: "plugin",
            kind: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
            version: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
            data: scenario.data,
          }}
        />,
      );
    });

    const content = textOf(renderer.root);
    expect(content).toContain("Needs approval");
    expect(content).toContain("acme-db migrate --env=staging --target=billing_invoices_idx_v4");
    await act(async () => {
      renderer.unmount();
    });
  });

  it("auto-collapses terminal cards and supports manual expansion", async () => {
    const scenario = SHOWCASE_DELEGATION_CARD_SCENARIOS[2]!;
    const unsubscribe = vi.fn();
    const subscribeTaskEvents = vi.fn(() => unsubscribe);
    let renderer!: TestRenderer.ReactTestRenderer;

    await act(async () => {
      renderer = TestRenderer.create(
        <BotDelegationTimelineCard
          theme={theme}
          layout={layout}
          host={host}
          agentId="ag-acme-main"
          hostId="mac-studio-01"
          actorMemberId="alice"
          timestamp={new Date()}
          initialTaskDetail={scenario.detail}
          subscribeTaskEvents={subscribeTaskEvents}
          item={{
            type: "plugin",
            kind: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
            version: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
            data: scenario.data,
          }}
        />,
      );
    });

    const cardId = `bot-delegation-card-${scenario.data.delegationId}`;
    expect(renderer.root.findAllByProps({ testID: `${cardId}-body` })).toHaveLength(0);
    expect(subscribeTaskEvents).not.toHaveBeenCalled();

    const toggle = renderer.root.findByProps({ testID: `${cardId}-toggle` });
    await act(async () => {
      toggle.props.onPress();
    });
    expect(renderer.root.findAllByProps({ testID: `${cardId}-body` })).toHaveLength(1);
    await act(async () => {
      renderer.unmount();
    });
  });

  it("debounces matching task events by 400ms, ignores other taskIds, and unsubscribes on terminal transition", async () => {
    const fakeDoc = makeFakeDocument("visible");
    (globalThis as { document?: unknown }).document = fakeDoc;

    const scenario = SHOWCASE_DELEGATION_CARD_SCENARIOS[0]!;
    let listener: DelegationTaskEventListener | null = null;
    const unsubscribe = vi.fn();
    const subscribeTaskEvents = vi.fn((cb: DelegationTaskEventListener) => {
      listener = cb;
      return unsubscribe;
    });
    const getBotTask = vi
      .fn()
      .mockResolvedValueOnce({
        found: true,
        detail: makeBaseTaskDetail({ status: "in_progress", delegationStatus: "running" }),
        canEdit: true,
      })
      .mockResolvedValueOnce({
        found: true,
        detail: makeBaseTaskDetail({ status: "done", delegationStatus: "completed" }),
        canEdit: true,
      });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotDelegationTimelineCard
          theme={theme}
          layout={layout}
          host={host}
          agentId="ag-acme-main"
          hostId="mac-studio-01"
          actorMemberId="alice"
          timestamp={new Date()}
          getBotTask={getBotTask}
          subscribeTaskEvents={subscribeTaskEvents}
          item={{
            type: "plugin",
            kind: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
            version: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
            data: scenario.data,
          }}
        />,
      );
    });

    expect(getBotTask).toHaveBeenCalledTimes(1);
    expect(listener).not.toBeNull();

    const makeEvent = (taskId: string): BotTaskChangeEvent => ({
      revision: 1,
      hostId: "mac-studio-01",
      botIds: ["release-conductor"],
      taskId,
      eventKind: "updated",
      updatedAt: new Date().toISOString(),
    });

    await act(async () => {
      listener!(makeEvent("tsk_other_99"));
      vi.advanceTimersByTime(500);
    });
    expect(getBotTask).toHaveBeenCalledTimes(1);

    await act(async () => {
      listener!(makeEvent(scenario.data.taskId!));
      listener!(makeEvent(scenario.data.taskId!));
      listener!(makeEvent(scenario.data.taskId!));
      vi.advanceTimersByTime(399);
    });
    expect(getBotTask).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(getBotTask).toHaveBeenCalledTimes(2);
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    const cardId = `bot-delegation-card-${scenario.data.delegationId}`;
    expect(renderer.root.findAllByProps({ testID: `${cardId}-body` })).toHaveLength(0);
    await act(async () => {
      renderer.unmount();
    });
  });

  it("pauses fetching while document is hidden and refetches once when returning visible", async () => {
    const fakeDoc = makeFakeDocument("hidden");
    (globalThis as { document?: unknown }).document = fakeDoc;

    const scenario = SHOWCASE_DELEGATION_CARD_SCENARIOS[0]!;
    let listener: DelegationTaskEventListener | null = null;
    const getBotTask = vi.fn().mockResolvedValue({
      found: true,
      detail: makeBaseTaskDetail({ status: "in_progress", delegationStatus: "running" }),
      canEdit: true,
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotDelegationTimelineCard
          theme={theme}
          layout={layout}
          host={host}
          agentId="ag-acme-main"
          hostId="mac-studio-01"
          actorMemberId="alice"
          timestamp={new Date()}
          getBotTask={getBotTask}
          subscribeTaskEvents={(cb) => {
            listener = cb;
            return () => {};
          }}
          item={{
            type: "plugin",
            kind: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
            version: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
            data: scenario.data,
          }}
        />,
      );
    });

    // Hidden on mount: initial fetch paused.
    expect(getBotTask).toHaveBeenCalledTimes(0);

    await act(async () => {
      listener!({
        revision: 2,
        hostId: "mac-studio-01",
        botIds: ["release-conductor"],
        taskId: scenario.data.taskId!,
        eventKind: "updated",
        updatedAt: new Date().toISOString(),
      });
      vi.advanceTimersByTime(1000);
    });
    expect(getBotTask).toHaveBeenCalledTimes(0);

    await act(async () => {
      fakeDoc.setVisibility("visible");
      await Promise.resolve();
    });
    expect(getBotTask).toHaveBeenCalledTimes(1);
    await act(async () => {
      renderer.unmount();
    });
  });

  it("displays fallback notice when degraded (fetch error or missing taskId)", async () => {
    const scenario = SHOWCASE_DELEGATION_CARD_SCENARIOS[3]!;
    let renderer!: TestRenderer.ReactTestRenderer;

    await act(async () => {
      renderer = TestRenderer.create(
        <BotDelegationTimelineCard
          theme={theme}
          layout={layout}
          host={host}
          agentId="ag-acme-main"
          hostId="mac-studio-01"
          actorMemberId="alice"
          timestamp={new Date()}
          initialFetchError
          item={{
            type: "plugin",
            kind: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
            version: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
            data: scenario.data,
          }}
        />,
      );
    });

    const cardId = `bot-delegation-card-${scenario.data.delegationId}`;
    const degraded = renderer.root.findByProps({ testID: `${cardId}-degraded` });
    expect(textOf(degraded)).toContain("Status not synced");
    await act(async () => {
      renderer.unmount();
    });
  });

  it("treats waiting_approval as running for InPlaceQuickReplyPanel steer/queue semantics", async () => {
    const scenario = SHOWCASE_DELEGATION_CARD_SCENARIOS[1]!;
    let renderer!: TestRenderer.ReactTestRenderer;

    await act(async () => {
      renderer = TestRenderer.create(
        <BotDelegationTimelineCard
          theme={theme}
          layout={layout}
          host={host}
          agentId="ag-acme-main"
          hostId="mac-studio-01"
          actorMemberId="alice"
          timestamp={new Date()}
          initialTaskDetail={scenario.detail}
          initialPermission={scenario.permission}
          initialOwner={scenario.owner}
          item={{
            type: "plugin",
            kind: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
            version: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
            data: scenario.data,
          }}
        />,
      );
    });

    const quickReplyBtn = renderer.root
      .findAll((n) => n.props?.accessibilityLabel === enMessages.delegationCard.quickReplyAction)
      .find((n) => typeof n.props?.onPress === "function");
    expect(quickReplyBtn).toBeTruthy();
    await act(async () => {
      quickReplyBtn!.props.onPress();
    });

    const inlineReplyBtn = renderer.root
      .findAll((n) => n.props?.accessibilityLabel === enMessages.inPlace.inlineReplyAction)
      .find((n) => typeof n.props?.onPress === "function");
    expect(inlineReplyBtn).toBeTruthy();
    await act(async () => {
      inlineReplyBtn!.props.onPress();
    });

    const renderedText = textOf(renderer.root);
    expect(renderedText).toContain(enMessages.inPlace.behaviorSteer);
    expect(renderedText).toContain(enMessages.inPlace.behaviorQueue);
    await act(async () => {
      renderer.unmount();
    });
  });

  it("refetches the next pending permission after completing the first instead of showing fallback hint", async () => {
    const scenario = SHOWCASE_DELEGATION_CARD_SCENARIOS[1]!;
    const perm1 = {
      id: "perm_seq_1",
      kind: "tool",
      name: "Bash",
      title: "First migration step",
      description: "Run preflight check",
      detail: { type: "shell", command: "echo step-one" },
      actions: [
        { id: "allow_once", label: "Allow once", behavior: "allow" as const, isPersistent: false },
        { id: "deny", label: "Deny", behavior: "deny" as const, isPersistent: false },
      ],
    };
    const perm2 = {
      id: "perm_seq_2",
      kind: "tool",
      name: "Bash",
      title: "Second migration step",
      description: "Apply schema index",
      detail: { type: "shell", command: "echo step-two" },
      actions: [
        { id: "allow_once", label: "Allow once", behavior: "allow" as const, isPersistent: false },
        { id: "deny", label: "Deny", behavior: "deny" as const, isPersistent: false },
      ],
    };
    let pending = [perm1, perm2];
    const respondToPermission = vi.fn(async ({ requestId }: { requestId: string }) => {
      pending = pending.filter((req) => req.id !== requestId);
    });
    const refresh = vi.fn(async () => ({
      agent: {
        id: "ag-acme-bot-wait",
        cwd: "/tmp/acme",
        lastUserMessageAt: null,
        activeTurn: { id: "turn_1" },
        pendingPermissions: pending,
      },
    }));
    (mocks.getPaseoClient as ReturnType<typeof vi.fn>).mockReturnValue({
      agents: {
        ref: () => ({
          refresh,
          respondToPermission,
          send: vi.fn(async () => {}),
        }),
      },
    });

    const flush = async () => {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotDelegationTimelineCard
          theme={theme}
          layout={layout}
          host={host}
          agentId="ag-acme-main"
          hostId="mac-studio-01"
          actorMemberId="alice"
          timestamp={new Date()}
          initialTaskDetail={scenario.detail}
          initialOwner={scenario.owner}
          item={{
            type: "plugin",
            kind: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
            version: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
            data: scenario.data,
          }}
        />,
      );
    });
    await flush();

    expect(textOf(renderer.root)).toContain("echo step-one");

    const allowBtn = renderer.root
      .findAll((n) => n.props?.accessibilityLabel === "Allow once")
      .find((n) => typeof n.props?.onPress === "function");
    expect(allowBtn).toBeTruthy();
    await act(async () => {
      await allowBtn!.props.onPress();
    });
    await flush();

    expect(respondToPermission).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: "perm_seq_1" }),
    );
    const updatedText = textOf(renderer.root);
    expect(updatedText).toContain("echo step-two");
    expect(updatedText).not.toContain(enMessages.delegationCard.approvalFallbackHint);

    await act(async () => {
      renderer.unmount();
    });
  });

  it("keeps callback_failed terminal cards expanded and wires manual fetch", async () => {
    const scenario = SHOWCASE_DELEGATION_CARD_SCENARIOS.find((s) => s.id === "callback-failed")!;
    const cardId = `bot-delegation-card-${scenario.data.delegationId}`;
    const fetchDelegation = vi
      .fn()
      .mockResolvedValueOnce({
        found: true,
        delegation: {
          ...scenario.detail!.delegations![0]!,
          callbackDelivered: true,
        },
        task: null,
        canEdit: true,
        canCancel: false,
        canNudge: false,
      })
      .mockRejectedValueOnce(new Error("network offline token sk-secret123456789012345678"));
    const getBotTask = vi.fn().mockResolvedValue({
      found: true,
      detail: scenario.detail,
      canEdit: true,
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotDelegationTimelineCard
          theme={theme}
          layout={layout}
          host={host}
          agentId="ag-acme-main"
          hostId="mac-studio-01"
          actorMemberId="alice"
          timestamp={new Date()}
          initialTaskDetail={scenario.detail}
          getBotTask={getBotTask}
          fetchDelegation={fetchDelegation}
          item={{
            type: "plugin",
            kind: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
            version: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
            data: scenario.data,
          }}
        />,
      );
    });

    expect(renderer.root.findAllByProps({ testID: `${cardId}-body` })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ testID: `${cardId}-anomaly` })).toHaveLength(1);

    const fetchBtn = renderer.root.findByProps({ testID: `${cardId}-fetch` });
    await act(async () => {
      await fetchBtn.props.onPress();
    });
    expect(fetchDelegation).toHaveBeenCalledWith({
      delegationId: scenario.data.delegationId,
      actorMemberId: "alice",
    });
    expect(textOf(renderer.root)).toContain(enMessages.delegationCard.fetchSyncedNotice);
    expect(getBotTask).toHaveBeenCalledTimes(1);

    await act(async () => {
      await renderer.root.findByProps({ testID: `${cardId}-fetch` }).props.onPress();
    });
    const feedback = textOf(renderer.root.findByProps({ testID: `${cardId}-action-feedback` }));
    expect(feedback).toContain("Failed to fetch delegation");
    expect(feedback).not.toContain("sk-secret123456789012345678");

    await act(async () => {
      renderer.unmount();
    });
  });

  it("handles nudge cooldown countdown, terminal response, and inline error feedback", async () => {
    const scenario = SHOWCASE_DELEGATION_CARD_SCENARIOS.find((s) => s.id === "stalled")!;
    const cardId = `bot-delegation-card-${scenario.data.delegationId}`;
    const nudgeDelegation = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        found: true,
        delegation: null,
        action: "cooldown",
        retryAfterMs: 3_000,
      })
      .mockResolvedValueOnce({
        ok: false,
        found: true,
        delegation: null,
        action: "already_terminal",
      });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotDelegationTimelineCard
          theme={theme}
          layout={layout}
          host={host}
          agentId="ag-acme-main"
          hostId="mac-studio-01"
          actorMemberId="alice"
          timestamp={new Date()}
          initialTaskDetail={scenario.detail}
          nudgeDelegation={nudgeDelegation}
          item={{
            type: "plugin",
            kind: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
            version: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
            data: scenario.data,
          }}
        />,
      );
    });

    await act(async () => {
      await renderer.root.findByProps({ testID: `${cardId}-nudge` }).props.onPress();
    });
    expect(renderer.root.findByProps({ testID: `${cardId}-nudge` }).props.disabled).toBe(true);
    expect(textOf(renderer.root)).toContain("Nudge (3s)");

    await act(async () => {
      vi.advanceTimersByTime(3_000);
    });
    expect(renderer.root.findByProps({ testID: `${cardId}-nudge` }).props.disabled).toBe(false);

    await act(async () => {
      await renderer.root.findByProps({ testID: `${cardId}-nudge` }).props.onPress();
    });
    expect(textOf(renderer.root)).toContain(enMessages.delegationCard.nudgeAlreadyTerminalNotice);
    expect(renderer.root.findAllByProps({ testID: `${cardId}-nudge` })).toHaveLength(0);

    await act(async () => {
      renderer.unmount();
    });
  });

  it("requires inline two-step cancel confirmation and collapses card on success", async () => {
    const scenario = SHOWCASE_DELEGATION_CARD_SCENARIOS[0]!;
    const cardId = `bot-delegation-card-${scenario.data.delegationId}`;
    const cancelDelegation = vi.fn().mockResolvedValue({
      ok: true,
      found: true,
      delegation: {
        ...scenario.detail!.delegations![0]!,
        status: "canceled",
        completedAt: new Date().toISOString(),
      },
      canceled: true,
      alreadyTerminal: false,
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotDelegationTimelineCard
          theme={theme}
          layout={layout}
          host={host}
          agentId="ag-acme-main"
          hostId="mac-studio-01"
          actorMemberId="alice"
          timestamp={new Date()}
          initialTaskDetail={scenario.detail}
          cancelDelegation={cancelDelegation}
          item={{
            type: "plugin",
            kind: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
            version: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
            data: scenario.data,
          }}
        />,
      );
    });

    // Clicking Cancel expands inline confirmation without calling RPC yet.
    await act(async () => {
      renderer.root.findByProps({ testID: `${cardId}-cancel` }).props.onPress();
    });
    expect(cancelDelegation).not.toHaveBeenCalled();
    expect(renderer.root.findAllByProps({ testID: `${cardId}-cancel-confirm` })).toHaveLength(1);

    // Clicking Keep dismisses confirmation without calling RPC.
    await act(async () => {
      renderer.root.findByProps({ testID: `${cardId}-cancel-confirm-no` }).props.onPress();
    });
    expect(cancelDelegation).not.toHaveBeenCalled();
    expect(renderer.root.findAllByProps({ testID: `${cardId}-cancel-confirm` })).toHaveLength(0);

    // Confirming invokes RPC and collapses card.
    await act(async () => {
      renderer.root.findByProps({ testID: `${cardId}-cancel` }).props.onPress();
    });
    await act(async () => {
      await renderer.root.findByProps({ testID: `${cardId}-cancel-confirm-yes` }).props.onPress();
    });
    expect(cancelDelegation).toHaveBeenCalledWith({
      delegationId: scenario.data.delegationId,
      actorMemberId: "alice",
    });
    expect(renderer.root.findAllByProps({ testID: `${cardId}-body` })).toHaveLength(0);

    await act(async () => {
      renderer.unmount();
    });
  });
});

describe("Hermes safety static guard", () => {
  it("forbids for/for-of/for-in loops in delegation card modules", () => {
    const files = [
      "shared/delegation-card-model.ts",
      "client/use-delegation-task-live-state.ts",
      "client/bot-delegation-timeline-card.tsx",
    ];
    for (const rel of files) {
      const source = readFileSync(path.join(repoRoot, rel), "utf8");
      expect(source, rel).not.toMatch(/\bfor\s*\(/);
    }
  });
});
