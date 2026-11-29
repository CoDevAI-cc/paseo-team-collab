import React, { act } from "react";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import type {
  HandoffAnnotation,
  TeamCollabHandoffAnnotateInput,
  TeamCollabHandoffClaimInput,
  TeamCollabHandoffCreateInput,
  TeamCollabHandoffDetailOutput,
  TeamCollabHandoffResolveAnnotationInput,
  TeamMemberProfile,
} from "../shared/contracts.js";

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
});
