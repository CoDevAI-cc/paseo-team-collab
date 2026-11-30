import React, { act } from "react";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostNavigationActions, PluginHostProps } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import type {
  HandoffAnnotation,
  TeamCollabHandoffAnnotateInput,
  TeamCollabHandoffClaimInput,
  TeamCollabHandoffCreateInput,
  TeamCollabHandoffCrossHostPreflightInput,
  TeamCollabHandoffCrossHostPreflightOutput,
  TeamCollabHandoffCrossHostProbeOutput,
  TeamCollabHandoffCrossHostUnlockInput,
  TeamCollabHandoffCrossHostUnlockOutput,
  TeamCollabHandoffDetailOutput,
  TeamCollabHandoffResolveAnnotationInput,
  TeamMemberProfile,
} from "../shared/contracts.js";
import type {
  ExecuteCrossHostHandoffInput,
  ExecuteCrossHostHandoffResult,
} from "../client/cross-host-handoff.js";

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

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (config: unknown) => config,
  getPaseoClient: () => null,
  useRpc: () => vi.fn(async () => ({})),
  useSettings: undefined,
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) => lookupLocaleMessage(key, params),
    locale: "en",
  }),
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  return {
    Icon: ({ name }: { name: string }) =>
      ReactMod.createElement(RnMod.View, { accessibilityLabel: `icon:${name}` }),
    ScrollView: ({ children, ...rest }: { children?: React.ReactNode }) =>
      ReactMod.createElement(RnMod.View, rest, children),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    useToast: () => toastMocks,
  };
});

import {
  buildAgentReworkPrompt,
  HandoffPanel,
  parseHandoffSlashArgs,
} from "../client/handoff-panel.js";

const MOCK_THEME = {
  colors: {
    surface0: "#0f1115",
    surface1: "#161922",
    surface2: "#1f2430",
    surface3: "#2a3140",
    foreground: "#f2f4f8",
    foregroundMuted: "#9aa4b2",
    border: "#2e3545",
    primary: "#3b82f6",
    primaryForeground: "#ffffff",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
    statusInfo: "#38bdf8",
  },
} as unknown as PluginTheme;

const DESKTOP_LAYOUT: PluginHostProps["layout"] = {
  compact: false,
  platform: "web",
  width: 1280,
  height: 800,
} as PluginHostProps["layout"];

const ROSTER_MEMBERS: TeamMemberProfile[] = [
  { id: "alice", name: "Alice", email: "alice@team.local", enabled: true, teams: ["fe"] },
  { id: "bob", name: "Bob", email: "bob@team.local", enabled: true, teams: ["qa"] },
  { id: "carol", name: "Carol", email: "carol@team.local", enabled: true, teams: ["be"] },
];

function makeInitialDetail(): TeamCollabHandoffDetailOutput {
  return {
    workspaceId: "ws_auth",
    owner: null,
    pendingTeam: {
      teamId: "qa",
      handoffId: "ho_1",
      status: "handed_off",
      fromOwnerId: "alice",
      fromOwnerName: "Alice",
      fromTeamId: "fe",
      assignedAt: "2026-11-29T08:00:00.000Z",
    },
    brief: {
      workspaceId: "ws_auth",
      previousOwnerId: "alice",
      previousOwnerName: "Alice",
      currentOwnerId: null,
      currentOwnerName: null,
      assignedAt: "2026-11-29T08:00:00.000Z",
      branch: "feat/oauth-handoff",
      isDirty: true,
      dirtyFileCount: 2,
      lastTurnAt: "2026-11-29T07:55:00.000Z",
      lastTurnOwnerName: "Alice",
      promptPreview: "Implement PKCE callback flow",
      resultSummary: "Implemented PKCE callback flow and unit tests.",
      changedFiles: {
        files: ["src/auth/pkce.ts", "src/ui/LoginView.tsx"],
        totalFiles: 2,
        editCount: 2,
        shellCount: 0,
      },
      toolCallCount: 6,
      prUrl: null,
      stopKind: "completed",
      asksUser: false,
      blockingSummary: "Needs QA verification on Safari",
      handoffId: "ho_1",
      status: "handed_off",
      pendingTeamId: "qa",
      pendingTeamStatus: "handed_off",
      fromTeamId: "fe",
      toTeamId: "qa",
      note: "Verify OAuth redirect edge cases",
      openAnnotationCount: 1,
      openActionRequiredCount: 1,
      hopCount: 1,
    },
    events: [
      {
        handoffId: "ho_1",
        workspaceId: "ws_auth",
        seq: 1,
        actionKind: "handoff",
        status: "handed_off",
        fromOwnerId: "alice",
        fromOwnerName: "Alice",
        fromTeamId: "fe",
        toTargetKind: "team",
        toMemberId: null,
        toMemberName: null,
        toTeamId: "qa",
        note: "Verify OAuth redirect edge cases",
        checklist: [{ id: "chk_1", text: "Test Safari redirect", done: false }],
        gitBranch: "feat/oauth-handoff",
        isDirty: true,
        dirtyFileCount: 2,
        prUrl: null,
        resultSummarySnapshot: "Implemented PKCE callback flow and unit tests.",
        changedFiles: ["src/auth/pkce.ts", "src/ui/LoginView.tsx"],
        createdAt: "2026-11-29T08:00:00.000Z",
      },
    ],
    annotations: [
      {
        annotationId: "ann_open_1",
        workspaceId: "ws_auth",
        handoffId: "ho_1",
        anchorType: "file",
        anchorKey: "src/auth/pkce.ts",
        kind: "action_required",
        status: "open",
        authorId: "bob",
        authorName: "Bob",
        authorTeamId: "qa",
        body: "Handle expired state nonce without throwing",
        resolutionNote: null,
        resolvedById: null,
        resolvedByName: null,
        createdAt: "2026-11-29T08:10:00.000Z",
        resolvedAt: null,
      },
      {
        annotationId: "ann_resolved_1",
        workspaceId: "ws_auth",
        handoffId: "ho_1",
        anchorType: "section",
        anchorKey: "summary",
        kind: "note",
        status: "resolved",
        authorId: "bob",
        authorName: "Bob",
        authorTeamId: "qa",
        body: "Looks good overall",
        resolutionNote: null,
        resolvedById: "alice",
        resolvedByName: "Alice",
        createdAt: "2026-11-29T08:05:00.000Z",
        resolvedAt: "2026-11-29T08:12:00.000Z",
      },
    ],
    suggestedReturnTarget: {
      targetKind: "member",
      memberId: "alice",
      memberName: "Alice",
      teamId: null,
      sourceHandoffId: "ho_1",
    },
    mirrorRelativePath: ".paseo/HANDOFF.md",
    changedFiles: ["src/auth/pkce.ts", "src/ui/LoginView.tsx"],
    openAnnotationCount: 1,
    openActionRequiredCount: 1,
  };
}

function collectText(node: ReactTestInstance): string {
  const pieces: string[] = [];
  const visit = (cur: ReactTestInstance | string) => {
    if (typeof cur === "string") {
      pieces.push(cur);
      return;
    }
    for (const child of cur.children) {
      visit(child);
    }
  };
  visit(node);
  return pieces.join(" ");
}

function findPressableByText(root: ReactTestInstance, substring: string): ReactTestInstance {
  const candidates = root.findAll(
    (inst) =>
      typeof inst.props?.onPress === "function" &&
      (collectText(inst).includes(substring) ||
        String(inst.props?.accessibilityLabel ?? "").includes(substring)),
  );
  if (candidates.length === 0) {
    throw new Error(`No Pressable found containing "${substring}"`);
  }
  return candidates[0];
}

describe("handoff-panel helpers and HandoffPanel interactions", () => {
  const origConsoleError = console.error;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;

  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      const first = typeof args[0] === "string" ? args[0] : "";
      if (first.includes("react-test-renderer is deprecated")) {
        return;
      }
      origConsoleError(...args);
    });
  });

  afterEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    errorSpy.mockRestore();
  });

  it("parses /handoff slash arguments for open_panel, @team:<slug>, and @member targets", () => {
    expect(parseHandoffSlashArgs("")).toEqual({ kind: "open_panel" });
    expect(parseHandoffSlashArgs("   ")).toEqual({ kind: "open_panel" });
    expect(parseHandoffSlashArgs("@team:QA check login flow")).toEqual({
      kind: "team",
      teamId: "qa",
      note: "check login flow",
    });
    expect(parseHandoffSlashArgs("team:be")).toEqual({
      kind: "team",
      teamId: "be",
      note: null,
    });
    expect(parseHandoffSlashArgs("@alice please review")).toEqual({
      kind: "member",
      memberId: "alice",
      note: "please review",
    });
  });

  it("builds Agent rework prompt with .paseo/HANDOFF.md and open annotations prioritized by severity", () => {
    const detail = makeInitialDetail();
    detail.annotations.push({
      annotationId: "ann_q_1",
      workspaceId: "ws_auth",
      handoffId: "ho_1",
      anchorType: "general",
      anchorKey: "general",
      kind: "question",
      status: "open",
      authorId: "bob",
      authorName: "Bob",
      authorTeamId: "qa",
      body: "Should retry use exponential backoff?",
      resolutionNote: null,
      resolvedById: null,
      resolvedByName: null,
      createdAt: "2026-11-29T08:08:00.000Z",
      resolvedAt: null,
    });

    const prompt = buildAgentReworkPrompt(detail);
    expect(prompt).toContain(".paseo/HANDOFF.md");
    expect(prompt).toContain("Open annotations (2):");
    expect(prompt).toContain("[ACTION_REQUIRED]");
    expect(prompt).toContain("@bob");
    expect(prompt).toContain("Handle expired state nonce without throwing");
    expect(prompt).toContain("[QUESTION]");
    expect(prompt).not.toContain("Looks good overall");
    expect(prompt.indexOf("[ACTION_REQUIRED]")).toBeLessThan(prompt.indexOf("[QUESTION]"));
  });

  it("handles claiming @team:qa handoff, adding & resolving anchored annotations, and dual-mode Agent dispatch", async () => {
    const claimCalls: TeamCollabHandoffClaimInput[] = [];
    const annotateCalls: TeamCollabHandoffAnnotateInput[] = [];
    const resolveCalls: TeamCollabHandoffResolveAnnotationInput[] = [];
    const currentSessionPrompts: string[] = [];
    const newSessionPrompts: string[] = [];

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(HandoffPanel, {
          workspaceId: "ws_auth",
          hostId: "srv_local",
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          initialDetail: makeInitialDetail(),
          rosterMembersOverride: ROSTER_MEMBERS,
          actingMemberIdOverride: "bob",
          onClaimHandoff: async (input) => {
            claimCalls.push(input);
            return {
              workspaceId: input.workspaceId,
              claimed: true,
              event: null,
              owner: {
                id: "bob",
                name: "Bob",
                email: "bob@team.local",
                kind: "member",
                assignedAt: "2026-11-29T08:20:00.000Z",
              },
              pendingTeam: null,
              brief: makeInitialDetail().brief,
              gitConfigured: true,
              isWorktree: true,
              mirrorSynced: true,
              mirrorPath: ".paseo/HANDOFF.md",
              conflict: null,
            };
          },
          onAddAnnotation: async (input) => {
            annotateCalls.push(input);
            const created: HandoffAnnotation = {
              annotationId: "ann_new_1",
              workspaceId: input.workspaceId,
              handoffId: "ho_1",
              anchorType: input.anchorType,
              anchorKey: input.anchorKey,
              kind: input.kind ?? "note",
              status: "open",
              authorId: input.authorId,
              authorName: input.authorName ?? "Bob",
              authorTeamId: input.authorTeamId ?? "qa",
              body: input.body,
              resolutionNote: null,
              resolvedById: null,
              resolvedByName: null,
              createdAt: "2026-11-29T08:22:00.000Z",
              resolvedAt: null,
            };
            return {
              workspaceId: input.workspaceId,
              annotation: created,
              openAnnotationCount: 2,
              openActionRequiredCount: 1,
              mirrorSynced: true,
            };
          },
          onResolveAnnotation: async (input) => {
            resolveCalls.push(input);
            return {
              workspaceId: input.workspaceId,
              annotation: {
                annotationId: input.annotationId,
                workspaceId: input.workspaceId,
                handoffId: "ho_1",
                anchorType: "file",
                anchorKey: "src/auth/pkce.ts",
                kind: "action_required",
                status: input.status,
                authorId: "bob",
                authorName: "Bob",
                authorTeamId: "qa",
                body: "Handle expired state nonce without throwing",
                resolutionNote: null,
                resolvedById: input.status === "resolved" ? input.actorId : null,
                resolvedByName: input.status === "resolved" ? "Bob" : null,
                createdAt: "2026-11-29T08:10:00.000Z",
                resolvedAt: input.status === "resolved" ? "2026-11-29T08:25:00.000Z" : null,
              },
              openAnnotationCount: 0,
              openActionRequiredCount: 0,
              mirrorSynced: true,
            };
          },
          onDispatchCurrentSession: async (prompt) => {
            currentSessionPrompts.push(prompt);
          },
          onDispatchNewSession: async (prompt) => {
            newSessionPrompts.push(prompt);
          },
        }),
      );
    });

    const fullTextBefore = collectText(renderer.root);
    expect(fullTextBefore).toContain("@team:qa");
    expect(fullTextBefore).toContain("src/auth/pkce.ts");
    expect(fullTextBefore).toContain("Handle expired state nonce without throwing");

    // 1. Claim handoff
    const claimBtn = findPressableByText(renderer.root, "Claim workspace");
    await act(async () => {
      await claimBtn.props.onPress();
    });
    expect(claimCalls).toEqual([
      { workspaceId: "ws_auth", memberId: "bob", expectedHandoffId: "ho_1" },
    ]);

    // 2. Dual-mode Agent dispatch
    const currentBtn = findPressableByText(renderer.root, "Send annotations to current session");
    await act(async () => {
      await currentBtn.props.onPress();
    });
    expect(currentSessionPrompts).toHaveLength(1);
    expect(currentSessionPrompts[0]).toContain(".paseo/HANDOFF.md");
    expect(currentSessionPrompts[0]).toContain("Handle expired state nonce without throwing");

    const newBtn = findPressableByText(renderer.root, "Start new session for annotations");
    await act(async () => {
      await newBtn.props.onPress();
    });
    expect(newSessionPrompts).toHaveLength(1);
    expect(newSessionPrompts[0]).toContain(".paseo/HANDOFF.md");

    // 3. Add anchored annotation on a section
    const addButtons = renderer.root.findAll(
      (inst) =>
        typeof inst.props?.onPress === "function" && collectText(inst).includes("+ Annotate"),
    );
    expect(addButtons.length).toBeGreaterThan(0);
    await act(async () => {
      addButtons[0].props.onPress();
    });

    const inputs = renderer.root.findAll((node) => String(node.type) === "MockTextInput");
    const annInput = inputs.find((inp) =>
      String(inp.props.placeholder ?? "").includes("Add a requested change"),
    );
    expect(annInput).toBeDefined();
    await act(async () => {
      annInput!.props.onChangeText("Please add timeout test");
    });

    const saveAnnBtn = findPressableByText(renderer.root, "Add annotation");
    await act(async () => {
      await saveAnnBtn.props.onPress();
    });
    expect(annotateCalls).toHaveLength(1);
    expect(annotateCalls[0].body).toBe("Please add timeout test");

    // 4. Resolve the newly created open annotation rendered in the section
    const resolveBtn = findPressableByText(renderer.root, "Mark resolved");
    await act(async () => {
      await resolveBtn.props.onPress();
    });
    expect(resolveCalls).toHaveLength(1);
    expect(resolveCalls[0]).toMatchObject({
      workspaceId: "ws_auth",
      annotationId: "ann_new_1",
      status: "resolved",
      actorId: "bob",
    });

    await act(async () => {
      renderer.unmount();
    });
  });

  it("handles return_changes to suggestedReturnTarget and blockedByRunningAgents inline confirmation", async () => {
    const createCalls: TeamCollabHandoffCreateInput[] = [];
    let attempt = 0;

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(HandoffPanel, {
          workspaceId: "ws_auth",
          hostId: "srv_local",
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          initialDetail: makeInitialDetail(),
          rosterMembersOverride: ROSTER_MEMBERS,
          actingMemberIdOverride: "bob",
          onCreateHandoff: async (input) => {
            createCalls.push(input);
            attempt += 1;
            if (attempt === 1) {
              return {
                workspaceId: input.workspaceId,
                ok: false,
                owner: null,
                pendingTeam: null,
                event: null,
                brief: makeInitialDetail().brief,
                gitConfigured: true,
                isWorktree: true,
                mirrorSynced: false,
                mirrorPath: null,
                blockedByRunningAgents: [{ agentId: "ag_running_1", title: "OAuth Refactor" }],
                conflict: null,
              };
            }
            return {
              workspaceId: input.workspaceId,
              ok: true,
              owner: {
                id: "alice",
                name: "Alice",
                email: "alice@team.local",
                kind: "member",
                assignedAt: "2026-11-29T08:30:00.000Z",
              },
              pendingTeam: null,
              event: {
                handoffId: "ho_2",
                workspaceId: input.workspaceId,
                seq: 2,
                actionKind: "return_changes",
                status: "changes_requested",
                fromOwnerId: "bob",
                fromOwnerName: "Bob",
                fromTeamId: "qa",
                toTargetKind: "member",
                toMemberId: "alice",
                toMemberName: "Alice",
                toTeamId: null,
                note: input.note ?? null,
                checklist: [],
                gitBranch: "feat/oauth-handoff",
                isDirty: true,
                dirtyFileCount: 2,
                prUrl: null,
                resultSummarySnapshot: null,
                changedFiles: [],
                createdAt: "2026-11-29T08:30:00.000Z",
              },
              brief: makeInitialDetail().brief,
              gitConfigured: true,
              isWorktree: true,
              mirrorSynced: true,
              mirrorPath: ".paseo/HANDOFF.md",
              blockedByRunningAgents: [],
              conflict: null,
            };
          },
        }),
      );
    });

    const returnBtn = findPressableByText(renderer.root, "Return to Alice (@alice)");
    await act(async () => {
      await returnBtn.props.onPress();
    });

    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]).toMatchObject({
      workspaceId: "ws_auth",
      targetKind: "member",
      targetMemberId: "alice",
      actionKind: "return_changes",
      interruptRunning: false,
    });

    // Inline confirmation banner appears for running agents
    expect(collectText(renderer.root)).toContain("OAuth Refactor");
    const interruptBtn = findPressableByText(renderer.root, "Interrupt turn and hand off");
    await act(async () => {
      await interruptBtn.props.onPress();
    });

    expect(createCalls).toHaveLength(2);
    expect(createCalls[1].interruptRunning).toBe(true);

    await act(async () => {
      renderer.unmount();
    });
  });

  it("renders read-only legacy notice and hides write actions when remote host lacks handoff RPCs", async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(HandoffPanel, {
          workspaceId: "ws_legacy",
          hostId: "srv_old",
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          initialReadOnlyLegacy: true,
          initialReadOnlyBrief: makeInitialDetail().brief,
          rosterMembersOverride: ROSTER_MEMBERS,
          actingMemberIdOverride: "bob",
        }),
      );
    });

    const text = collectText(renderer.root);
    expect(text).toContain("read-only handoff briefs");
    expect(text).toContain("Implemented PKCE callback flow");
    expect(text).not.toContain("+ Annotate");
    expect(text).not.toContain("Return to");

    await act(async () => {
      renderer.unmount();
    });
  });

  it("passes expectedHandoffId: null when pendingTeam is null despite historical events, and shows localized conflict messages", async () => {
    const claimCalls: TeamCollabHandoffClaimInput[] = [];
    const detailWithoutPending = {
      ...makeInitialDetail(),
      owner: null,
      pendingTeam: null,
    };

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(HandoffPanel, {
          workspaceId: "ws_auth",
          hostId: "srv_local",
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          initialDetail: detailWithoutPending,
          rosterMembersOverride: ROSTER_MEMBERS,
          actingMemberIdOverride: "bob",
          onFetchDetail: async () => detailWithoutPending,
          onClaimHandoff: async (input) => {
            claimCalls.push(input);
            return {
              workspaceId: input.workspaceId,
              claimed: false,
              event: null,
              owner: null,
              pendingTeam: null,
              brief: detailWithoutPending.brief,
              gitConfigured: true,
              isWorktree: true,
              mirrorSynced: false,
              mirrorPath: null,
              conflict: {
                reason: "already_claimed",
                currentHandoffId: "ho_1",
                currentOwner: {
                  id: "carol",
                  name: "Carol",
                  email: "carol@team.local",
                  kind: "member",
                  assignedAt: "2026-11-29T08:30:00.000Z",
                },
                currentPendingTeam: null,
                message: "RAW_ENGLISH_SERVER_MESSAGE_SHOULD_NOT_SHOW",
              },
            };
          },
        }),
      );
    });

    const claimBtn = findPressableByText(renderer.root, "Claim workspace");
    await act(async () => {
      await claimBtn.props.onPress();
    });

    expect(claimCalls).toEqual([
      { workspaceId: "ws_auth", memberId: "bob", expectedHandoffId: null },
    ]);
    expect(toastMocks.show).toHaveBeenCalledWith(
      expect.stringContaining("Carol (@carol)"),
      expect.objectContaining({ variant: "warning" }),
    );
    expect(toastMocks.show).not.toHaveBeenCalledWith(
      expect.stringContaining("RAW_ENGLISH_SERVER_MESSAGE_SHOULD_NOT_SHOW"),
      expect.anything(),
    );

    await act(async () => {
      renderer.unmount();
    });
  });

  it("discards stale out-of-order loadDetail responses when a newer request resolves first", async () => {
    let resolveFirst!: (val: TeamCollabHandoffDetailOutput) => void;
    let resolveSecond!: (val: TeamCollabHandoffDetailOutput) => void;
    let callCount = 0;

    const firstDetail: TeamCollabHandoffDetailOutput = {
      ...makeInitialDetail(),
      brief: {
        ...makeInitialDetail().brief!,
        resultSummary: "STALE_RESPONSE_SUMMARY",
      },
    };
    const secondDetail: TeamCollabHandoffDetailOutput = {
      ...makeInitialDetail(),
      brief: {
        ...makeInitialDetail().brief!,
        resultSummary: "FRESH_RESPONSE_SUMMARY",
      },
    };

    const onFetchDetail = vi.fn(
      () =>
        new Promise<TeamCollabHandoffDetailOutput>((resolve) => {
          callCount += 1;
          if (callCount === 1) {
            resolveFirst = resolve;
          } else {
            resolveSecond = resolve;
          }
        }),
    );

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(HandoffPanel, {
          workspaceId: "ws_race",
          hostId: "srv_local",
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          rosterMembersOverride: ROSTER_MEMBERS,
          actingMemberIdOverride: "bob",
          onFetchDetail,
        }),
      );
    });

    // Trigger a second refresh while the first request is still in flight
    const refreshBtn = findPressableByText(renderer.root, "Refresh");
    await act(async () => {
      refreshBtn.props.onPress();
    });
    expect(callCount).toBe(2);

    // Resolve the second (newer) request first, then resolve the first (stale) request
    await act(async () => {
      resolveSecond(secondDetail);
    });
    expect(collectText(renderer.root)).toContain("FRESH_RESPONSE_SUMMARY");

    await act(async () => {
      resolveFirst(firstDetail);
    });
    expect(collectText(renderer.root)).toContain("FRESH_RESPONSE_SUMMARY");
    expect(collectText(renderer.root)).not.toContain("STALE_RESPONSE_SUMMARY");

    await act(async () => {
      renderer.unmount();
    });
  });

  it("renders migrated-out read-only banner, opens target workspace, and supports 2-step force unlock", async () => {
    const openWorkspace = vi.fn();
    const navigation: PluginHostNavigationActions = {
      openAgent: () => {},
      openWorkspace,
    };
    const unlockCalls: TeamCollabHandoffCrossHostUnlockInput[] = [];
    let isMigrated = true;

    const baseDetail = makeInitialDetail();
    const onFetchDetail = vi.fn(async () => ({
      ...baseDetail,
      workspaceId: "ws_migrated",
      brief: {
        ...baseDetail.brief!,
        migratedTo: isMigrated
          ? {
              targetHostId: "srv_nuc",
              targetHostLabel: "Linux NUC",
              targetWorkspaceId: "ws_nuc_1",
              targetBranch: "feat/cross-handoff",
              targetCommitSha: "deadbeef1234",
              lineageId: "lin_banner_1",
              migratedAt: "2026-11-30T04:00:00.000Z",
              transferId: "xfer_banner_1",
            }
          : null,
      },
    }));

    const onUnlockCrossHost = vi.fn(
      async (
        input: TeamCollabHandoffCrossHostUnlockInput,
      ): Promise<TeamCollabHandoffCrossHostUnlockOutput> => {
        unlockCalls.push(input);
        isMigrated = false;
        return {
          ok: true,
          workspaceId: input.workspaceId,
          unlocked: true,
          previousMigratedTo: null,
          errorCode: null,
          message: null,
        };
      },
    );

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(HandoffPanel, {
          workspaceId: "ws_migrated",
          hostId: "srv_local",
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          navigation,
          rosterMembersOverride: ROSTER_MEMBERS,
          actingMemberIdOverride: "bob",
          onFetchDetail,
          onUnlockCrossHost,
        }),
      );
    });

    const text = collectText(renderer.root);
    expect(text).toContain("Moved to Linux NUC");
    expect(text).toContain("feat/cross-handoff");
    expect(text).toContain("This workspace has moved");
    // Normal handoff submit button is suppressed while migrated out
    const handoffButtons = renderer.root.findAll(
      (inst) =>
        typeof inst.props?.onPress === "function" && collectText(inst).trim() === "Hand off",
    );
    expect(handoffButtons).toHaveLength(0);

    await act(async () => {
      await findPressableByText(renderer.root, "Open target workspace").props.onPress();
    });
    expect(openWorkspace).toHaveBeenCalledWith({
      serverId: "srv_nuc",
      workspaceId: "ws_nuc_1",
      focusHost: true,
    });

    // 2-step force unlock
    await act(async () => {
      findPressableByText(renderer.root, "Force unlock locally").props.onPress();
    });
    expect(collectText(renderer.root)).toContain("Unlock this workspace locally?");
    expect(unlockCalls).toHaveLength(0);

    await act(async () => {
      await findPressableByText(renderer.root, "Confirm unlock").props.onPress();
    });
    expect(unlockCalls).toEqual([{ workspaceId: "ws_migrated", actorMemberId: "bob" }]);
    expect(collectText(renderer.root)).not.toContain("Moved to Linux NUC");

    await act(async () => {
      renderer.unmount();
    });
  });

  it("progressively shows target host selector, runs preflight, edits new project path, and executes cross-host transfer", async () => {
    const eligibleProbe: TeamCollabHandoffCrossHostProbeOutput = {
      ok: true,
      supported: true,
      protocolVersion: 1,
      hostId: "srv_local",
      hostLabel: "Local Mac",
      maxArchiveBytes: 100 * 1024 * 1024,
      maxLocalRepoArchiveBytes: 250 * 1024 * 1024,
      chunkSizeBytes: 2 * 1024 * 1024,
      supportsBinaryPayloads: true,
      connectedHostIds: ["srv_nuc"],
      workspaceId: "ws_auth",
      eligible: true,
      isMainCheckout: false,
      errorCode: null,
      message: null,
      fingerprint: {
        normalizedRemoteUrls: ["https://github.com/acme/paseo.git"],
        rootCommitSha: "0000root",
        headSha: "def5678",
        currentBranch: "feat/cross-handoff",
        relativeSubdir: "",
        isWorktree: true,
      },
      sourceDigest: null,
      lineageId: "lin_test_1",
      migratedTo: null,
    };

    const makePreflightOutput = (
      newPath?: string | null,
    ): TeamCollabHandoffCrossHostPreflightOutput => ({
      ok: true,
      errorCode: null,
      message: null,
      matchedProjects: [
        {
          projectId: "proj_nuc_1",
          projectName: "paseo",
          rootPath: "/home/nuc/code/paseo",
          matchKind: "exact",
          matchedRemoteUrls: ["https://github.com/acme/paseo.git"],
          rootCommitMatched: true,
        },
      ],
      recommendedProjectId: "proj_nuc_1",
      suggestedNewProjectPath: "/home/nuc/code/paseo-new",
      newProjectPathConflict: newPath === "/home/nuc/code/existing-conflict",
      branchPlan: {
        resolution: "create",
        requestedBranch: "feat/cross-handoff",
        resolvedBranch: "feat/cross-handoff",
        reusedWorkspaceId: null,
        reusedWorkspacePath: null,
        reason: null,
      },
      targetKnownBranchShas: ["sha_known_1"],
      targetHeadSha: "sha_head_1",
      targetMembers: [
        {
          id: "carol",
          name: "Carol",
          email: "carol@example.com",
          teams: ["qa"],
          enabled: true,
        },
      ],
      targetTeams: ["qa"],
      suggestedTargetMemberId: "carol",
    });

    const onProbeCrossHost = vi.fn(async () => eligibleProbe);
    const onPreflightCrossHost = vi.fn(
      async (_targetHostId: string, input: TeamCollabHandoffCrossHostPreflightInput) =>
        makePreflightOutput(input.newProjectPath),
    );
    const executedInputs: ExecuteCrossHostHandoffInput[] = [];
    const onExecuteCrossHostHandoff = vi.fn(
      async (params: ExecuteCrossHostHandoffInput): Promise<ExecuteCrossHostHandoffResult> => {
        executedInputs.push(params);
        return {
          ok: true,
          channel: "daemon_direct",
          transferId: "xfer_ui_1",
          lineageId: "lin_test_1",
          targetHostId: "srv_nuc",
          targetHostLabel: "Linux NUC",
          targetWorkspaceId: "ws_nuc_landed",
          targetBranch: "feat/cross-handoff",
          targetCommitSha: "def5678",
          branchResolution: "create",
          sourceCommitted: true,
          sourceArchived: Boolean(params.archiveSource),
          launchedAgentId: params.launchAgentPrompt ? "ag_target_1" : null,
          reconciledAfterDisconnect: false,
          migratedTo: {
            targetHostId: "srv_nuc",
            targetHostLabel: "Linux NUC",
            targetWorkspaceId: "ws_nuc_landed",
            targetBranch: "feat/cross-handoff",
            targetCommitSha: "def5678",
            lineageId: "lin_test_1",
            migratedAt: "2026-11-30T04:10:00.000Z",
            transferId: "xfer_ui_1",
          },
        };
      },
    );

    // Case 1: Only 1 host -> target host selector must stay hidden
    let singleRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      singleRenderer = TestRenderer.create(
        React.createElement(HandoffPanel, {
          workspaceId: "ws_auth",
          hostId: "srv_local",
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          initialDetail: makeInitialDetail(),
          initialProbe: eligibleProbe,
          compatibleHostsOverride: [{ hostId: "srv_local", hostLabel: "Local Mac" }],
          rosterMembersOverride: ROSTER_MEMBERS,
          actingMemberIdOverride: "bob",
        }),
      );
    });
    expect(collectText(singleRenderer.root)).not.toContain("Target host");
    await act(async () => {
      singleRenderer.unmount();
    });

    // Case 2: 2 compatible hosts & eligible repo -> full cross-host preflight + transfer
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(HandoffPanel, {
          workspaceId: "ws_auth",
          hostId: "srv_local",
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          initialDetail: makeInitialDetail(),
          initialProbe: eligibleProbe,
          compatibleHostsOverride: [
            { hostId: "srv_local", hostLabel: "Local Mac" },
            { hostId: "srv_nuc", hostLabel: "Linux NUC" },
          ],
          rosterMembersOverride: ROSTER_MEMBERS,
          actingMemberIdOverride: "bob",
          onProbeCrossHost,
          onPreflightCrossHost,
          onExecuteCrossHostHandoff,
        }),
      );
    });

    expect(collectText(renderer.root)).toContain("Target host");

    // Switch target host to Linux NUC
    await act(async () => {
      await findPressableByText(renderer.root, "Linux NUC").props.onPress();
    });

    expect(onPreflightCrossHost).toHaveBeenCalledTimes(1);
    const afterPreflightText = collectText(renderer.root);
    expect(afterPreflightText).toContain("Target project");
    expect(afterPreflightText).toContain("Exact match");
    expect(afterPreflightText).toContain("Branch plan");
    expect(afterPreflightText).toContain("Creates branch feat/cross-handoff");
    expect(afterPreflightText).toContain("Carol");
    expect(afterPreflightText).toContain("carol");

    // Switch to New project, trigger path conflict warning (250ms debounced preflight), then adjust path
    await act(async () => {
      findPressableByText(renderer.root, "New project").props.onPress();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });

    const pathInputs = renderer.root.findAll(
      (node) =>
        String(node.type) === "MockTextInput" && node.props?.value === "/home/nuc/code/paseo-new",
    );
    expect(pathInputs).toHaveLength(1);

    await act(async () => {
      pathInputs[0].props.onChangeText("/home/nuc/code/existing-conflict");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(collectText(renderer.root)).toContain(
      "Target path already exists and is not empty; adjust the directory path",
    );

    const updatedPathInput = renderer.root.findAll(
      (node) =>
        String(node.type) === "MockTextInput" &&
        node.props?.value === "/home/nuc/code/existing-conflict",
    )[0];
    await act(async () => {
      updatedPathInput.props.onChangeText("/home/nuc/code/paseo-clean");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });

    // Enable both default-OFF toggles and submit
    await act(async () => {
      findPressableByText(renderer.root, "Archive source workspace after transfer").props.onPress();
      findPressableByText(
        renderer.root,
        "Start Agent session on target after landing",
      ).props.onPress();
    });

    await act(async () => {
      await findPressableByText(renderer.root, "Transfer to host").props.onPress();
    });

    expect(executedInputs).toHaveLength(1);
    expect(executedInputs[0]).toMatchObject({
      sourceHostId: "srv_local",
      targetHostId: "srv_nuc",
      targetHostLabel: "Linux NUC",
      workspaceId: "ws_auth",
      targetMode: "new_project",
      newProjectPath: "/home/nuc/code/paseo-clean",
      targetKnownBranchShas: [],
      targetHeadSha: null,
      targetMemberId: "carol",
      archiveSource: true,
    });
    expect(executedInputs[0].launchAgentPrompt).toBeTruthy();
    expect(collectText(renderer.root)).toContain("Landed on Linux NUC (feat/cross-handoff)");

    await act(async () => {
      renderer.unmount();
    });
  });

  it("prefills cross-host return target host and member when suggestedReturnTarget points to another host", async () => {
    const eligibleProbe: TeamCollabHandoffCrossHostProbeOutput = {
      ok: true,
      supported: true,
      protocolVersion: 1,
      hostId: "srv_local",
      hostLabel: "Local Mac",
      maxArchiveBytes: 100 * 1024 * 1024,
      maxLocalRepoArchiveBytes: 250 * 1024 * 1024,
      chunkSizeBytes: 2 * 1024 * 1024,
      supportsBinaryPayloads: true,
      connectedHostIds: ["srv_mac_studio"],
      workspaceId: "ws_auth",
      eligible: true,
      isMainCheckout: false,
      errorCode: null,
      message: null,
      fingerprint: {
        normalizedRemoteUrls: ["https://github.com/acme/paseo.git"],
        rootCommitSha: "0000root",
        headSha: "def5678",
        currentBranch: "feat/cross-handoff",
        relativeSubdir: "",
        isWorktree: true,
      },
      sourceDigest: null,
      lineageId: "lin_ret_1",
      migratedTo: null,
    };

    const returnDetail: TeamCollabHandoffDetailOutput = {
      ...makeInitialDetail(),
      owner: {
        id: "bob",
        name: "Bob",
        email: "bob@example.com",
        kind: "member",
        assignedAt: "2026-11-30T02:00:00.000Z",
      },
      pendingTeam: null,
      suggestedReturnTarget: {
        targetKind: "member",
        memberId: "alice",
        memberName: "Alice",
        teamId: null,
        sourceHandoffId: "ho_1",
        hostId: "srv_mac_studio",
        hostLabel: "Mac Studio",
      },
    };

    const onPreflightCrossHost = vi.fn(
      async (): Promise<TeamCollabHandoffCrossHostPreflightOutput> => ({
        ok: true,
        errorCode: null,
        message: null,
        matchedProjects: [
          {
            projectId: "proj_mac_1",
            projectName: "paseo",
            rootPath: "/Users/alice/code/paseo",
            matchKind: "exact",
            matchedRemoteUrls: ["https://github.com/acme/paseo.git"],
            rootCommitMatched: true,
          },
        ],
        recommendedProjectId: "proj_mac_1",
        suggestedNewProjectPath: "/Users/alice/code/paseo-2",
        newProjectPathConflict: false,
        branchPlan: {
          resolution: "reuse_lineage",
          requestedBranch: "feat/cross-handoff",
          resolvedBranch: "feat/cross-handoff",
          reusedWorkspaceId: "ws_mac_origin",
          reusedWorkspacePath: "/Users/alice/code/paseo/.worktrees/cross",
          reason: null,
        },
        targetKnownBranchShas: ["sha_ret_known_1"],
        targetHeadSha: "sha_ret_head_1",
        targetMembers: [
          {
            id: "alice",
            name: "Alice",
            email: "alice@example.com",
            teams: ["backend"],
            enabled: true,
          },
        ],
        targetTeams: ["backend"],
        suggestedTargetMemberId: "alice",
      }),
    );

    const onExecuteCrossHostHandoff = vi.fn(
      async (): Promise<ExecuteCrossHostHandoffResult> => ({
        ok: true,
        channel: "app_relay",
        transferId: "xfer_ret_1",
        lineageId: "lin_ret_1",
        targetHostId: "srv_mac_studio",
        targetHostLabel: "Mac Studio",
        targetWorkspaceId: "ws_mac_origin",
        targetBranch: "feat/cross-handoff",
        targetCommitSha: "def5678",
        branchResolution: "reuse_lineage",
        sourceCommitted: true,
        sourceArchived: false,
        launchedAgentId: null,
        reconciledAfterDisconnect: false,
        migratedTo: {
          targetHostId: "srv_mac_studio",
          targetHostLabel: "Mac Studio",
          targetWorkspaceId: "ws_mac_origin",
          targetBranch: "feat/cross-handoff",
          targetCommitSha: "def5678",
          lineageId: "lin_ret_1",
          migratedAt: "2026-11-30T04:15:00.000Z",
          transferId: "xfer_ret_1",
        },
      }),
    );

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(HandoffPanel, {
          workspaceId: "ws_auth",
          hostId: "srv_local",
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          initialDetail: returnDetail,
          initialProbe: eligibleProbe,
          compatibleHostsOverride: [
            { hostId: "srv_local", hostLabel: "Local Mac" },
            { hostId: "srv_mac_studio", hostLabel: "Mac Studio" },
          ],
          rosterMembersOverride: ROSTER_MEMBERS,
          actingMemberIdOverride: "bob",
          onPreflightCrossHost,
          onExecuteCrossHostHandoff,
        }),
      );
    });

    await act(async () => {
      findPressableByText(renderer.root, "Return to Mac Studio · Alice (@alice)").props.onPress();
    });

    expect(onPreflightCrossHost).toHaveBeenCalledWith(
      "srv_mac_studio",
      expect.objectContaining({ targetBranch: "feat/cross-handoff" }),
    );
    expect(collectText(renderer.root)).toContain("Reuses clean lineage worktree");

    await act(async () => {
      await findPressableByText(renderer.root, "Transfer to host").props.onPress();
    });

    expect(onExecuteCrossHostHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        targetHostId: "srv_mac_studio",
        targetMemberId: "alice",
        targetMode: "existing_project",
        targetProjectId: "proj_mac_1",
        targetKnownBranchShas: ["sha_ret_known_1"],
        targetHeadSha: "sha_ret_head_1",
      }),
    );

    await act(async () => {
      renderer.unmount();
    });
  });

  it("resets sourceProbe on workspaceId switch and discards stale out-of-order probe responses", async () => {
    const makeProbeForWorkspace = (
      workspaceId: string,
      migratedHostLabel: string | null,
    ): TeamCollabHandoffCrossHostProbeOutput => ({
      ok: true,
      supported: true,
      protocolVersion: 1,
      hostId: "srv_local",
      hostLabel: "Local Mac",
      maxArchiveBytes: 100 * 1024 * 1024,
      maxLocalRepoArchiveBytes: 250 * 1024 * 1024,
      chunkSizeBytes: 2 * 1024 * 1024,
      supportsBinaryPayloads: true,
      connectedHostIds: [],
      workspaceId,
      eligible: true,
      isMainCheckout: false,
      errorCode: null,
      message: null,
      fingerprint: {
        normalizedRemoteUrls: ["https://github.com/acme/paseo.git"],
        rootCommitSha: "0000root",
        headSha: "def5678",
        currentBranch: `feat/${workspaceId}`,
        relativeSubdir: "",
        isWorktree: true,
      },
      sourceDigest: null,
      lineageId: `lin_${workspaceId}`,
      migratedTo: migratedHostLabel
        ? {
            targetHostId: "srv_remote",
            targetHostLabel: migratedHostLabel,
            targetWorkspaceId: `ws_remote_${workspaceId}`,
            targetBranch: `feat/${workspaceId}`,
            targetCommitSha: "abc1234",
            lineageId: `lin_${workspaceId}`,
            migratedAt: "2026-11-30T04:00:00.000Z",
            transferId: `xfer_${workspaceId}`,
          }
        : null,
    });

    let resolveWs1Probe!: (val: TeamCollabHandoffCrossHostProbeOutput) => void;
    let resolveWs2Probe!: (val: TeamCollabHandoffCrossHostProbeOutput) => void;
    const onProbeCrossHost = vi.fn((wsId: string) => {
      if (wsId === "ws_one") {
        return new Promise<TeamCollabHandoffCrossHostProbeOutput>((resolve) => {
          resolveWs1Probe = resolve;
        });
      }
      return new Promise<TeamCollabHandoffCrossHostProbeOutput>((resolve) => {
        resolveWs2Probe = resolve;
      });
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(HandoffPanel, {
          workspaceId: "ws_one",
          hostId: "srv_local",
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          initialDetail: makeInitialDetail(),
          compatibleHostsOverride: [
            { hostId: "srv_local", hostLabel: "Local Mac" },
            { hostId: "srv_nuc", hostLabel: "Linux NUC" },
          ],
          rosterMembersOverride: ROSTER_MEMBERS,
          actingMemberIdOverride: "bob",
          onProbeCrossHost,
        }),
      );
    });

    // Switch to ws_two BEFORE ws_one probe resolves, then resolve ws_two first and ws_one late
    await act(async () => {
      renderer.update(
        React.createElement(HandoffPanel, {
          workspaceId: "ws_two",
          hostId: "srv_local",
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          initialDetail: makeInitialDetail(),
          compatibleHostsOverride: [
            { hostId: "srv_local", hostLabel: "Local Mac" },
            { hostId: "srv_nuc", hostLabel: "Linux NUC" },
          ],
          rosterMembersOverride: ROSTER_MEMBERS,
          actingMemberIdOverride: "bob",
          onProbeCrossHost,
        }),
      );
    });

    await act(async () => {
      resolveWs2Probe(makeProbeForWorkspace("ws_two", "Host Two"));
    });
    expect(collectText(renderer.root)).toContain("Moved to Host Two");

    // Late resolution from ws_one must be ignored by probeSeqRef
    await act(async () => {
      resolveWs1Probe(makeProbeForWorkspace("ws_one", "Stale Host One"));
    });
    const textAfterLateResolve = collectText(renderer.root);
    expect(textAfterLateResolve).toContain("Moved to Host Two");
    expect(textAfterLateResolve).not.toContain("Stale Host One");

    // Switching to ws_three immediately resets sourceProbe to null while ws_three is pending
    await act(async () => {
      renderer.update(
        React.createElement(HandoffPanel, {
          workspaceId: "ws_three",
          hostId: "srv_local",
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          initialDetail: makeInitialDetail(),
          compatibleHostsOverride: [
            { hostId: "srv_local", hostLabel: "Local Mac" },
            { hostId: "srv_nuc", hostLabel: "Linux NUC" },
          ],
          rosterMembersOverride: ROSTER_MEMBERS,
          actingMemberIdOverride: "bob",
          onProbeCrossHost,
        }),
      );
    });
    expect(collectText(renderer.root)).not.toContain("Moved to Host Two");

    await act(async () => {
      renderer.unmount();
    });
  });

  it("displays workspaceAgents carryover summary and surfaces launchAgentWarning on cross-host success", async () => {
    const executedInputs: ExecuteCrossHostHandoffInput[] = [];
    const onExecuteCrossHostHandoff = vi.fn(
      async (params: ExecuteCrossHostHandoffInput): Promise<ExecuteCrossHostHandoffResult> => {
        executedInputs.push(params);
        return {
          ok: true,
          channel: "daemon_direct",
          transferId: "xfer_warn_1",
          lineageId: "lin_warn_1",
          targetHostId: "srv_nuc",
          targetHostLabel: "Linux NUC",
          targetWorkspaceId: "ws_nuc_1",
          targetBranch: "feat/cross",
          targetCommitSha: "abc1234",
          branchResolution: "create",
          sourceCommitted: true,
          sourceArchived: false,
          launchedAgentId: "ag_nuc_1",
          launchedAgentIds: ["ag_nuc_1"],
          launchedAgentProvider: "claude",
          launchAgentWarning:
            "Source provider 'codex' is unavailable on target host; fell back to 'claude'.",
          reconciledAfterDisconnect: false,
          migratedTo: null,
        };
      },
    );

    const probeWithAgents: TeamCollabHandoffCrossHostProbeOutput = {
      ok: true,
      supported: true,
      protocolVersion: 1,
      hostId: "srv_local",
      hostLabel: "Local Mac",
      maxArchiveBytes: 100 * 1024 * 1024,
      maxLocalRepoArchiveBytes: 250 * 1024 * 1024,
      chunkSizeBytes: 2 * 1024 * 1024,
      supportsBinaryPayloads: true,
      connectedHostIds: ["srv_nuc"],
      workspaceId: "ws_auth",
      eligible: true,
      isMainCheckout: false,
      errorCode: null,
      message: null,
      fingerprint: {
        normalizedRemoteUrls: ["https://github.com/acme/paseo.git"],
        rootCommitSha: "0000root",
        headSha: "abc1234",
        currentBranch: "feat/cross",
        relativeSubdir: "",
        isWorktree: true,
      },
      sourceDigest: null,
      lineageId: "lin_warn_1",
      migratedTo: null,
      workspaceAgents: [
        {
          sourceAgentId: "ag_codex_1",
          provider: "codex",
          model: "gpt-5.4",
          thinkingOptionId: "high",
          modeId: "auto",
          title: "Codex Main",
          status: "idle",
          lastActivityAt: "2026-11-30T04:00:00.000Z",
          parentAgentId: null,
          labels: { role: "backend" },
          agentHarness: { role: "backend", phase: "execute", currentTier: "standard" },
        },
      ],
    };

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(HandoffPanel, {
          workspaceId: "ws_auth",
          hostId: "srv_local",
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          initialDetail: makeInitialDetail(),
          initialProbe: probeWithAgents,
          compatibleHostsOverride: [
            { hostId: "srv_local", hostLabel: "Local Mac" },
            { hostId: "srv_nuc", hostLabel: "Linux NUC" },
          ],
          rosterMembersOverride: ROSTER_MEMBERS,
          actingMemberIdOverride: "bob",
          onProbeCrossHost: async () => probeWithAgents,
          onPreflightCrossHost: async () => ({
            ok: true,
            errorCode: null,
            message: null,
            matchedProjects: [
              {
                projectId: "proj_nuc",
                projectName: "paseo",
                rootPath: "/home/dev/paseo",
                matchKind: "exact" as const,
                matchedRemoteUrls: ["https://github.com/acme/paseo.git"],
                rootCommitMatched: true,
              },
            ],
            recommendedProjectId: "proj_nuc",
            suggestedNewProjectPath: "/home/dev/paseo",
            newProjectPathConflict: false,
            branchPlan: {
              resolution: "create" as const,
              requestedBranch: "feat/cross",
              resolvedBranch: "feat/cross",
              reusedWorkspaceId: null,
              reusedWorkspacePath: null,
              reason: null,
            },
            targetKnownBranchShas: [],
            targetHeadSha: null,
            targetMembers: ROSTER_MEMBERS.map((m) => ({ ...m, teams: m.teams ?? [] })),
            targetTeams: ["backend"],
            suggestedTargetMemberId: "bob",
          }),
          onExecuteCrossHostHandoff,
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      findPressableByText(renderer.root, "Linux NUC").props.onPress();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const textBeforeSubmit = collectText(renderer.root);
    expect(textBeforeSubmit).toContain("Will carry over 1 agent(s) (primary: codex/gpt-5.4)");

    await act(async () => {
      await findPressableByText(renderer.root, "Transfer to host").props.onPress();
    });

    expect(executedInputs).toHaveLength(1);
    expect(executedInputs[0]?.carryoverAgents).toBe(true);
    const textAfterSubmit = collectText(renderer.root);
    expect(textAfterSubmit).toContain("Prepared 1 agent(s) on target (claude)");
    expect(textAfterSubmit).toContain("fell back to 'claude'");

    await act(async () => {
      renderer.unmount();
    });
  });

  it("clamps launchAgentPrompt to 4000 chars and renders reused agent summary", async () => {
    const executedInputs: ExecuteCrossHostHandoffInput[] = [];
    const onExecuteCrossHostHandoff = vi.fn(
      async (params: ExecuteCrossHostHandoffInput): Promise<ExecuteCrossHostHandoffResult> => {
        executedInputs.push(params);
        return {
          ok: true,
          channel: "daemon_direct",
          transferId: "xfer_clamp_1",
          lineageId: "lin_clamp_1",
          targetHostId: "srv_nuc",
          targetHostLabel: "Linux NUC",
          targetWorkspaceId: "ws_nuc_2",
          targetBranch: "feat/cross",
          targetCommitSha: "abc1234",
          branchResolution: "reuse_lineage",
          sourceCommitted: true,
          sourceArchived: false,
          launchedAgentId: "ag_reuse_1",
          reusedAgentIds: ["ag_reuse_1", "ag_reuse_2"],
          launchedAgentProvider: "codex",
          launchAgentWarning: null,
          reconciledAfterDisconnect: false,
          migratedTo: null,
        };
      },
    );

    const baseDetail = makeInitialDetail();
    const longDetail = {
      ...baseDetail,
      brief: baseDetail.brief
        ? {
            ...baseDetail.brief,
            note: "A".repeat(2500),
            blockingSummary: "B".repeat(1200),
          }
        : null,
      annotations: baseDetail.annotations.map((ann) => ({
        ...ann,
        body: "C".repeat(2000),
      })),
    };

    const probeForClamp: TeamCollabHandoffCrossHostProbeOutput = {
      ok: true,
      supported: true,
      protocolVersion: 1,
      hostId: "srv_local",
      hostLabel: "Local Mac",
      maxArchiveBytes: 100 * 1024 * 1024,
      maxLocalRepoArchiveBytes: 250 * 1024 * 1024,
      chunkSizeBytes: 2 * 1024 * 1024,
      supportsBinaryPayloads: true,
      connectedHostIds: ["srv_nuc"],
      workspaceId: "ws_auth",
      eligible: true,
      isMainCheckout: false,
      errorCode: null,
      message: null,
      fingerprint: {
        normalizedRemoteUrls: ["https://github.com/acme/paseo.git"],
        rootCommitSha: "0000root",
        headSha: "abc1234",
        currentBranch: "feat/cross",
        relativeSubdir: "",
        isWorktree: true,
      },
      sourceDigest: null,
      lineageId: "lin_clamp_1",
      migratedTo: null,
      workspaceAgents: [],
    };

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(HandoffPanel, {
          workspaceId: "ws_auth",
          hostId: "srv_local",
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          initialDetail: longDetail,
          initialProbe: probeForClamp,
          compatibleHostsOverride: [
            { hostId: "srv_local", hostLabel: "Local Mac" },
            { hostId: "srv_nuc", hostLabel: "Linux NUC" },
          ],
          rosterMembersOverride: ROSTER_MEMBERS,
          actingMemberIdOverride: "bob",
          onProbeCrossHost: async () => probeForClamp,
          onPreflightCrossHost: async () => ({
            ok: true,
            errorCode: null,
            message: null,
            matchedProjects: [
              {
                projectId: "proj_nuc",
                projectName: "paseo",
                rootPath: "/home/dev/paseo",
                matchKind: "exact" as const,
                matchedRemoteUrls: ["https://github.com/acme/paseo.git"],
                rootCommitMatched: true,
              },
            ],
            recommendedProjectId: "proj_nuc",
            suggestedNewProjectPath: "/home/dev/paseo",
            newProjectPathConflict: false,
            branchPlan: {
              resolution: "create" as const,
              requestedBranch: "feat/cross",
              resolvedBranch: "feat/cross",
              reusedWorkspaceId: null,
              reusedWorkspacePath: null,
              reason: null,
            },
            targetKnownBranchShas: [],
            targetHeadSha: null,
            targetMembers: ROSTER_MEMBERS.map((m) => ({ ...m, teams: m.teams ?? [] })),
            targetTeams: ["backend"],
            suggestedTargetMemberId: "bob",
          }),
          onExecuteCrossHostHandoff,
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      findPressableByText(renderer.root, "Linux NUC").props.onPress();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const noteInputs = renderer.root.findAll(
      (node) => String(node.type) === "MockTextInput" && node.props?.maxLength === 2000,
    );
    expect(noteInputs.length).toBeGreaterThanOrEqual(1);

    await act(async () => {
      await findPressableByText(
        renderer.root,
        "Start Agent session on target after landing",
      ).props.onPress();
    });
    await act(async () => {
      await findPressableByText(renderer.root, "Transfer to host").props.onPress();
    });

    expect(executedInputs).toHaveLength(1);
    const launchPrompt = String(executedInputs[0]?.launchAgentPrompt ?? "");
    expect(launchPrompt.length).toBeLessThanOrEqual(4000);
    expect(launchPrompt.length).toBeGreaterThan(0);
    expect(collectText(renderer.root)).toContain("Reused 2 existing agent(s) on target (codex)");

    await act(async () => {
      renderer.unmount();
    });
  });
});
