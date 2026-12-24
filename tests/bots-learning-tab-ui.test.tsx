import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as previewHost from "../preview/host.js";

const toastMocks = vi.hoisted(() => ({
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

type PreviewHostModule = typeof import("../preview/host.js");
const hostModuleBox = vi.hoisted(() => ({ current: null as PreviewHostModule | null }));
hostModuleBox.current = previewHost;

vi.mock("@getpaseo/plugin/client", async () => {
  const utils = await import("./helpers/rnw-test-utils.js");
  return utils.createBotUiClientMock({ hostModuleBox });
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  const utils = await import("./helpers/rnw-test-utils.js");
  return utils.createBotUiComponentsMock(ReactMod, RnMod, toastMocks);
});

import { StyleSheet } from "react-native";
import type { BotEvolutionHistoryItem } from "../shared/contracts.js";
import { withColorAlpha } from "../client/appearance.js";
import { BotDock } from "../client/bot-dock.js";
import {
  filterEvolutionHistoryItems,
  resolveHistoryTimeRangeWindow,
  type HostBotEvolutionHistoryItem,
} from "../client/bot-evolution-hooks.js";
import { formatProposalDiffLineText } from "../client/bot-evolution-proposals.js";
import { BotInboxSheet } from "../client/bot-inbox-sheet.js";
import { BotInspectorPanels } from "../client/bot-inspector-panels.js";
import { BotLearningTab } from "../client/bot-learning-tab.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import enMessages from "../client/locales/en.json";
import zhCNMessages from "../client/locales/zh-CN.json";
import {
  resetSidebarPreferencesForTests,
  setDefaultMemberId,
  updateSidebarPreferences,
} from "../client/web.js";
import {
  capturePlatformAndWindow,
  collectNativeViolations,
  collectTextContent,
  createSampleBotSummary,
  restorePlatformAndWindow,
  SAMPLE_BOT_SUMMARY,
  setPlatformOs,
  TEST_BOT_THEME as TEST_THEME,
} from "./helpers/rnw-test-utils.js";

const PLATFORM_WINDOW_SNAPSHOT = capturePlatformAndWindow();
const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function findDirectByTestId(root: ReactTestInstance, testID: string): ReactTestInstance[] {
  return root.findAll((n) => n.props?.testID === testID && n.parent?.props?.testID !== testID);
}

function decisionToStatus(decision: "accept" | "reject" | "supersede") {
  if (decision === "accept") return "accepted" as const;
  if (decision === "reject") return "rejected" as const;
  return "superseded" as const;
}

function makeBaseHostEntry(
  hostId: string,
  overrides: Partial<Parameters<typeof registerTeamCollabHost>[0]> = {},
) {
  return {
    hostId,
    assignWorkspace: async (workspaceId: string) => ({
      workspaceId,
      owner: null,
      gitConfigured: true,
      isWorktree: true,
    }),
    fetchSnapshot: async () => {
      throw new Error("unused");
    },
    openUsageScreen: () => {},
    openSettingsScreen: () => {},
    ...overrides,
  };
}

describe("BotLearningTab PR-3b Evolution Center & Three-Entry Jumps", () => {
  afterEach(() => {
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    toastMocks.show.mockClear();
    toastMocks.error.mockClear();
    vi.restoreAllMocks();
  });

  it("renders de-framed split view, filters by search/risk/target/conflict, and enforces high-risk diff + modal confirmation gate across bots", async () => {
    setPlatformOs("ios");
    setDefaultMemberId("jerry");

    const batchDecideCalls: Array<{ hostId: string; input: Record<string, unknown> }> = [];
    const openWorkbenchCalls: Array<Record<string, unknown>> = [];
    const openTasksCalls: Array<Record<string, unknown>> = [];

    const regM4 = registerTeamCollabHost(
      makeBaseHostEntry("m4", {
        openBotWorkbench: (p) => openWorkbenchCalls.push(p as unknown as Record<string, unknown>),
        openBotTasks: (p) => openTasksCalls.push((p ?? {}) as unknown as Record<string, unknown>),
        listPendingBotEvolutions: async () => ({
          hostId: "m4",
          items: [
            {
              proposalId: "p_know_1",
              botId: "alpha",
              botName: "Alpha Bot",
              target: "knowledge",
              skillId: null,
              targetPath: "knowledge/ports.md",
              relPath: "knowledge/ports.md",
              title: "Document Ports",
              rationale: "Repeated lookup",
              createdAt: "2026-12-21T01:00:00.000Z",
              riskTier: "low",
              currentMarkdown: "",
              proposedMarkdown: "port 5173",
              canEdit: true,
              conflictState: "clean",
              baseExisted: false,
              baseContentSha256: "",
              currentExisted: false,
              currentContentSha256: "",
              sourceThreadId: "thr_alpha_1",
              sourceTaskId: "tsk_alpha_1",
            },
            {
              proposalId: "p_soul",
              botId: "alpha",
              botName: "Alpha Bot",
              target: "soul",
              skillId: null,
              targetPath: null,
              relPath: "SOUL.md",
              title: "Tighten Alpha Soul",
              rationale: "Better tone",
              createdAt: "2026-12-21T03:00:00.000Z",
              riskTier: "high",
              currentMarkdown: "# Old Soul\nLine 1",
              proposedMarkdown: "# New Soul\nLine 1\nLine 2",
              canEdit: true,
              conflictState: "clean",
              baseExisted: true,
              baseContentSha256: "sha-soul-base",
              currentExisted: true,
              currentContentSha256: "sha-soul-base",
            },
          ],
        }),
        batchDecideBotEvolutions: async (input) => {
          batchDecideCalls.push({
            hostId: "m4",
            input: input as unknown as Record<string, unknown>,
          });
          return {
            ok: true,
            decided: input.items.map((item) => ({
              proposalId: item.proposalId,
              botId: item.botId ?? "alpha",
              target: "knowledge" as const,
              skillId: null,
              title: "x",
              rationale: "x",
              proposedMarkdown: "x",
              status: decisionToStatus(input.decision),
              decisionNote: input.decisionNote ?? null,
              decidedByMemberId: input.actorMemberId,
              createdAt: "2026-12-21T01:00:00.000Z",
              decidedAt: "2026-12-21T04:00:00.000Z",
            })),
            conflicts: [],
          };
        },
      }),
    );

    const regDev = registerTeamCollabHost(
      makeBaseHostEntry("ez-dev1", {
        listPendingBotEvolutions: async () => ({
          hostId: "ez-dev1",
          items: [
            {
              proposalId: "p_know_beta",
              botId: "beta",
              botName: "Beta Bot",
              target: "knowledge",
              skillId: null,
              targetPath: "knowledge/runbook.md",
              relPath: "knowledge/runbook.md",
              title: "Add Beta Runbook",
              rationale: "Shared SOP",
              createdAt: "2026-12-21T02:00:00.000Z",
              riskTier: "low",
              currentMarkdown: "",
              proposedMarkdown: "step 1",
              canEdit: true,
              conflictState: "clean",
              baseExisted: false,
              baseContentSha256: "",
              currentExisted: false,
              currentContentSha256: "",
            },
            {
              proposalId: "p_ro",
              botId: "readonly-bot",
              botName: "Readonly Bot",
              target: "knowledge",
              skillId: null,
              targetPath: "knowledge/ro.md",
              relPath: "knowledge/ro.md",
              title: "Readonly Knowledge",
              rationale: "View only",
              createdAt: "2026-12-21T00:30:00.000Z",
              riskTier: "low",
              currentMarkdown: "",
              proposedMarkdown: "ro",
              canEdit: false,
              conflictState: "unverified",
            },
          ],
        }),
        batchDecideBotEvolutions: async (input) => {
          batchDecideCalls.push({
            hostId: "ez-dev1",
            input: input as unknown as Record<string, unknown>,
          });
          return {
            ok: true,
            decided: input.items.map((item) => ({
              proposalId: item.proposalId,
              botId: item.botId ?? "beta",
              target: "knowledge" as const,
              skillId: null,
              title: "x",
              rationale: "x",
              proposedMarkdown: "x",
              status: decisionToStatus(input.decision),
              decisionNote: input.decisionNote ?? null,
              decidedByMemberId: input.actorMemberId,
              createdAt: "2026-12-21T02:00:00.000Z",
              decidedAt: "2026-12-21T04:00:00.000Z",
            })),
            conflicts: [],
          };
        },
      }),
    );

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotLearningTab
            theme={TEST_THEME}
            host={{ id: "m4", label: "m4" }}
            layout={{ compact: false, platform: "ios" }}
            params={{}}
          />,
        );
        await new Promise((r) => setTimeout(r, 30));
      });

      expect(collectNativeViolations(renderer!.root)).toEqual([]);
      expect(findDirectByTestId(renderer!.root, "bot-learning-split-layout")).toHaveLength(1);

      const badge = findDirectByTestId(renderer!.root, "bot-learning-pending-badge")[0]!;
      expect(collectTextContent(badge).join("")).toBe("4");

      // De-framed row check: no borderWidth on queue row, 3px risk bar on left
      const soulRow = findDirectByTestId(renderer!.root, "bot-learning-queue-item-p_soul")[0]!;
      const soulRowStyle = StyleSheet.flatten(soulRow.props.style) as Record<string, unknown>;
      expect(soulRowStyle.borderWidth).toBeUndefined();
      expect(soulRowStyle.borderLeftWidth).toBe(3);
      expect(soulRowStyle.borderLeftColor).toBe(TEST_THEME.colors.statusDanger);

      const knowRow = findDirectByTestId(renderer!.root, "bot-learning-queue-item-p_know_1")[0]!;
      const knowRowStyle = StyleSheet.flatten(knowRow.props.style) as Record<string, unknown>;
      expect(knowRowStyle.borderLeftWidth).toBe(3);
      expect(knowRowStyle.borderLeftColor).toBe(TEST_THEME.colors.statusSuccess);

      // Readonly item has no checkbox and no accept/reject footer
      expect(findDirectByTestId(renderer!.root, "bot-learning-select-p_ro")).toHaveLength(0);

      // Select p_know_1 and verify source thread/task links
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-open-p_know_1")[0]!.props.onPress();
      });
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-source-thread-btn")[0]!.props.onPress();
        findDirectByTestId(renderer!.root, "bot-learning-source-task-btn")[0]!.props.onPress();
      });
      expect(openWorkbenchCalls[0]).toMatchObject({
        hostId: "m4",
        botId: "alpha",
        threadId: "thr_alpha_1",
      });
      expect(openTasksCalls[0]).toMatchObject({
        hostId: "m4",
        botId: "alpha",
        focusTaskId: "tsk_alpha_1",
      });

      // Cross-bot batch accept low-risk knowledge (m4 + ez-dev1)
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-select-all-low-btn")[0]!.props.onPress();
      });
      expect(findDirectByTestId(renderer!.root, "bot-learning-batch-bar")).toHaveLength(1);
      await act(async () => {
        await findDirectByTestId(
          renderer!.root,
          "bot-learning-batch-accept-btn",
        )[0]!.props.onPress();
      });
      expect(batchDecideCalls).toHaveLength(2);
      expect(batchDecideCalls.map((c) => c.hostId).sort()).toEqual(["ez-dev1", "m4"]);
      expect(batchDecideCalls.every((c) => c.input.decision === "accept")).toBe(true);

      // Decided items are automatically cleared from selection
      expect(findDirectByTestId(renderer!.root, "bot-learning-clear-selection-btn")).toHaveLength(
        0,
      );
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-select-p_soul")[0]!.props.onPress();
      });
      // Blocked until diff is inspected
      const batchBtnLocked = findDirectByTestId(
        renderer!.root,
        "bot-learning-batch-accept-btn",
      )[0]!;
      expect(batchBtnLocked.props.disabled).toBe(true);
      expect(findDirectByTestId(renderer!.root, "bot-learning-batch-diff-gate-hint")).toHaveLength(
        1,
      );

      // Click "View diff" jump button -> opens p_soul diff in Detail pane -> unlocks Batch Accept -> opens high-risk modal
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-batch-inspect-next-btn",
        )[0]!.props.onPress();
      });
      const removeLine = findDirectByTestId(renderer!.root, "evolution-diff-line-p_soul-0")[0]!;
      expect(
        (StyleSheet.flatten(removeLine.props.style) as { backgroundColor?: string })
          .backgroundColor,
      ).toBe(withColorAlpha(TEST_THEME.colors.statusDanger, 0.08));

      const batchBtnUnlocked = findDirectByTestId(
        renderer!.root,
        "bot-learning-batch-accept-btn",
      )[0]!;
      expect(batchBtnUnlocked.props.disabled).toBe(false);

      await act(async () => {
        batchBtnUnlocked.props.onPress();
      });
      expect(findDirectByTestId(renderer!.root, "bot-learning-high-risk-modal")).toHaveLength(1);

      batchDecideCalls.length = 0;
      await act(async () => {
        await findDirectByTestId(
          renderer!.root,
          "bot-learning-high-risk-confirm-btn",
        )[0]!.props.onPress();
      });
      expect(batchDecideCalls).toEqual([
        {
          hostId: "m4",
          input: {
            items: [
              { botId: "alpha", proposalId: "p_soul", expectedCurrentSha256: "sha-soul-base" },
            ],
            actorMemberId: "jerry",
            decision: "accept",
            confirmHighRisk: true,
          },
        },
      ]);

      // Batch reject across hosts with unified decisionNote
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-select-p_know_1")[0]!.props.onPress();
        findDirectByTestId(renderer!.root, "bot-learning-select-p_know_beta")[0]!.props.onPress();
      });
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-batch-reject-btn")[0]!.props.onPress();
      });
      expect(findDirectByTestId(renderer!.root, "bot-learning-batch-reject-modal")).toHaveLength(1);
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-batch-reject-note-input",
        )[0]!.props.onChangeText("Outdated staging convention");
      });
      batchDecideCalls.length = 0;
      await act(async () => {
        await findDirectByTestId(
          renderer!.root,
          "bot-learning-batch-reject-confirm-btn",
        )[0]!.props.onPress();
      });
      expect(batchDecideCalls).toHaveLength(2);
      expect(batchDecideCalls[0]!.input.decision).toBe("reject");
      expect(batchDecideCalls[0]!.input.decisionNote).toBe("Outdated staging convention");

      // Search + conflict filter
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-conflict-filter-unverified",
        )[0]!.props.onPress();
      });
      expect(findDirectByTestId(renderer!.root, "bot-learning-queue-item-p_ro")).toHaveLength(1);
      expect(findDirectByTestId(renderer!.root, "bot-learning-queue-item-p_soul")).toHaveLength(0);

      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-conflict-filter-all")[0]!.props.onPress();
        findDirectByTestId(renderer!.root, "bot-learning-search-input")[0]!.props.onChangeText(
          "Soul",
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 200));
      });
      expect(findDirectByTestId(renderer!.root, "bot-learning-queue-item-p_soul")).toHaveLength(1);
      expect(findDirectByTestId(renderer!.root, "bot-learning-queue-item-p_ro")).toHaveLength(0);
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      regM4.dispose();
      regDev.dispose();
    }
  });

  it("supports inline editing with live diff preview, blocks conflicted blind accept, and supports baseline view + manual merge + supersede", async () => {
    setPlatformOs("ios");
    setDefaultMemberId("jerry");

    const resolveCalls: Array<Record<string, unknown>> = [];

    const reg = registerTeamCollabHost(
      makeBaseHostEntry("m4", {
        listPendingBotEvolutions: async () => ({
          hostId: "m4",
          items: [
            {
              proposalId: "p_clean",
              botId: "alpha",
              botName: "Alpha Bot",
              target: "knowledge",
              skillId: null,
              targetPath: "knowledge/ports.md",
              relPath: "knowledge/ports.md",
              title: "Clean Knowledge",
              rationale: "Fact",
              createdAt: "2026-12-21T02:00:00.000Z",
              riskTier: "low",
              currentMarkdown: "port 5173",
              proposedMarkdown: "port 5173\nport 4020",
              canEdit: true,
              conflictState: "clean",
              baseExisted: true,
              baseContentSha256: "sha-clean",
              currentExisted: true,
              currentContentSha256: "sha-clean",
            },
            {
              proposalId: "p_conflict",
              botId: "alpha",
              botName: "Alpha Bot",
              target: "agents",
              skillId: null,
              targetPath: null,
              relPath: "AGENTS.md",
              title: "Conflicted Agents Update",
              rationale: "Needs merge",
              createdAt: "2026-12-21T01:00:00.000Z",
              riskTier: "high",
              currentMarkdown: "# AGENTS\n- Live disk line",
              proposedMarkdown: "# AGENTS\n- Proposed line",
              canEdit: true,
              conflictState: "conflicted",
              baseExisted: true,
              baseContentSha256: "sha-base-old",
              currentExisted: true,
              currentContentSha256: "sha-live-new",
            },
          ],
        }),
        resolveBotEvolution: async (input) => {
          resolveCalls.push(input as unknown as Record<string, unknown>);
          return {
            ok: true,
            proposal: {
              proposalId: input.proposalId,
              botId: input.botId,
              target: "agents",
              skillId: null,
              title: "x",
              rationale: "x",
              proposedMarkdown: input.editedMarkdown ?? "x",
              status: decisionToStatus(input.decision),
              decisionNote: input.decisionNote ?? null,
              decidedByMemberId: input.actorMemberId,
              createdAt: "2026-12-21T01:00:00.000Z",
              decidedAt: "2026-12-21T04:00:00.000Z",
            },
            proposals: [],
          };
        },
      }),
    );

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotLearningTab
            theme={TEST_THEME}
            host={{ id: "m4", label: "m4" }}
            layout={{ compact: false, platform: "ios" }}
            params={{}}
          />,
        );
        await new Promise((r) => setTimeout(r, 30));
      });

      // 1. Inline Edit + Live Diff on p_clean
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-mode-edit")[0]!.props.onPress();
      });
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-editor-input")[0]!.props.onChangeText(
          "port 5173\nport 4099",
        );
      });
      expect(findDirectByTestId(renderer!.root, "bot-learning-edited-badge")).toHaveLength(1);
      expect(findDirectByTestId(renderer!.root, "bot-learning-live-diff-p_clean")).toHaveLength(1);

      await act(async () => {
        await findDirectByTestId(
          renderer!.root,
          "bot-learning-detail-accept-btn",
        )[0]!.props.onPress();
      });
      expect(resolveCalls[0]).toEqual({
        botId: "alpha",
        proposalId: "p_clean",
        actorMemberId: "jerry",
        decision: "accept",
        editedMarkdown: "port 5173\nport 4099",
        expectedCurrentSha256: "sha-clean",
      });

      // 2. Conflict handling on p_conflict: blind accept disabled, baseline viewable, manual merge sends expectedCurrentSha256 + editedMarkdown
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-open-p_conflict")[0]!.props.onPress();
      });
      expect(findDirectByTestId(renderer!.root, "bot-learning-conflict-banner")).toHaveLength(1);
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-detail-accept-btn")[0]!.props.disabled,
      ).toBe(true);

      // Checking conflicted item blocks batch accept
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-select-p_conflict")[0]!.props.onPress();
      });
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-batch-conflict-warning"),
      ).toHaveLength(1);
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-batch-accept-btn")[0]!.props.disabled,
      ).toBe(true);

      // View latest baseline
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-view-baseline-btn")[0]!.props.onPress();
      });
      const baselinePanel = findDirectByTestId(renderer!.root, "bot-learning-baseline-panel")[0]!;
      expect(collectTextContent(baselinePanel).join(" ")).toContain("Live disk line");
      expect(collectTextContent(baselinePanel).join(" ")).toContain("sha-live-new");

      // Manual merge -> Edit -> Submit merge
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-manual-merge-btn")[0]!.props.onPress();
      });
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-editor-input")[0]!.props.onChangeText(
          "# AGENTS\n- Live disk line\n- Proposed line",
        );
      });
      await act(async () => {
        await findDirectByTestId(
          renderer!.root,
          "bot-learning-accept-merge-btn",
        )[0]!.props.onPress();
      });
      expect(resolveCalls[1]).toEqual({
        botId: "alpha",
        proposalId: "p_conflict",
        actorMemberId: "jerry",
        decision: "accept",
        editedMarkdown: "# AGENTS\n- Live disk line\n- Proposed line",
        expectedCurrentSha256: "sha-live-new",
      });

      // Supersede button
      await act(async () => {
        await findDirectByTestId(renderer!.root, "bot-learning-supersede-btn")[0]!.props.onPress();
      });
      expect(resolveCalls[2]).toEqual({
        botId: "alpha",
        proposalId: "p_conflict",
        actorMemberId: "jerry",
        decision: "supersede",
      });
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      reg.dispose();
    }
  });

  it("supports narrow 390px drilldown layout and dual-view switching between Single Bot and All Bots", async () => {
    setPlatformOs("android");
    setDefaultMemberId("jerry");

    const reg = registerTeamCollabHost(
      makeBaseHostEntry("m4", {
        listPendingBotEvolutions: async () => ({
          hostId: "m4",
          items: [
            {
              proposalId: "p_alpha",
              botId: "alpha",
              botName: "Alpha Bot",
              target: "knowledge",
              skillId: null,
              targetPath: "knowledge/a.md",
              relPath: "knowledge/a.md",
              title: "Alpha Fact",
              rationale: "R1",
              createdAt: "2026-12-21T02:00:00.000Z",
              riskTier: "low",
              currentMarkdown: "",
              proposedMarkdown: "a",
              canEdit: true,
            },
            {
              proposalId: "p_beta",
              botId: "beta",
              botName: "Beta Bot",
              target: "soul",
              skillId: null,
              targetPath: null,
              relPath: "SOUL.md",
              title: "Beta Soul",
              rationale: "R2",
              createdAt: "2026-12-21T01:00:00.000Z",
              riskTier: "high",
              currentMarkdown: "old",
              proposedMarkdown: "new",
              canEdit: true,
            },
          ],
        }),
      }),
    );

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotLearningTab
            theme={TEST_THEME}
            host={{ id: "m4", label: "m4" }}
            layout={{ compact: true, platform: "android" }}
            params={{ hostId: "m4", botId: "alpha" }}
          />,
        );
        await new Promise((r) => setTimeout(r, 30));
      });

      expect(collectNativeViolations(renderer!.root)).toEqual([]);
      expect(findDirectByTestId(renderer!.root, "bot-learning-drilldown-layout")).toHaveLength(1);

      // Single-bot scope filters to Alpha only
      expect(findDirectByTestId(renderer!.root, "bot-learning-queue-item-p_alpha")).toHaveLength(1);
      expect(findDirectByTestId(renderer!.root, "bot-learning-queue-item-p_beta")).toHaveLength(0);
      expect(findDirectByTestId(renderer!.root, "bot-learning-scope-chip")).toHaveLength(1);

      // Switch back to All Bots view via 1-click header button
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-scope-all-btn")[0]!.props.onPress();
      });
      expect(findDirectByTestId(renderer!.root, "bot-learning-queue-item-p_beta")).toHaveLength(1);

      // Drilldown into detail and return via back button
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-open-p_beta")[0]!.props.onPress();
      });
      expect(findDirectByTestId(renderer!.root, "bot-learning-detail-p_beta")).toHaveLength(1);
      expect(findDirectByTestId(renderer!.root, "bot-learning-drilldown-back-btn")).toHaveLength(1);

      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-drilldown-back-btn")[0]!.props.onPress();
      });
      expect(findDirectByTestId(renderer!.root, "bot-learning-detail-p_beta")).toHaveLength(0);
      expect(findDirectByTestId(renderer!.root, "bot-learning-queue-item-p_beta")).toHaveLength(1);
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      reg.dispose();
    }
  });

  it("wires three-entry badges and dual-view jumps across BotDock, BotInboxSheet, and BotInspectorPanels", async () => {
    setPlatformOs("ios");
    setDefaultMemberId("jerry");
    updateSidebarPreferences({ botDockCollapsed: false });

    const openLearningSpy = vi.fn();
    const botWithPendingEvolution = createSampleBotSummary({
      pendingEvolutionCount: 2,
      unreadCount: 0,
    });

    const reg = registerTeamCollabHost(
      makeBaseHostEntry("m4", {
        openBotLearning: openLearningSpy,
        listBots: async () => ({ hostId: "m4", bots: [botWithPendingEvolution] }),
        getBotInbox: async () => ({
          hostId: "m4",
          needsInput: [],
          pendingEvolution: [
            {
              proposalId: "prop_ev_1",
              botId: botWithPendingEvolution.bot.id,
              botName: botWithPendingEvolution.bot.name,
              target: "knowledge",
              skillId: null,
              targetPath: "knowledge/a.md",
              title: "Add fact",
              createdAt: "2026-12-21T01:00:00.000Z",
            },
          ],
          activities: [],
        }),
      }),
    );

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      // 1. BotDock top compact entry & badge (All Bots view)
      await act(async () => {
        renderer = TestRenderer.create(
          <BotDock theme={TEST_THEME} actorMemberId="jerry" isCompactOrTouch={false} />,
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      const dockEntryBtn = findDirectByTestId(renderer!.root, "bot-dock-open-learning-btn")[0]!;
      expect(dockEntryBtn).toBeDefined();
      expect(findDirectByTestId(renderer!.root, "bot-dock-open-learning-badge")).toHaveLength(1);

      await act(async () => {
        dockEntryBtn.props.onPress();
      });
      expect(openLearningSpy).toHaveBeenCalledWith({ actorMemberId: "jerry" });
      await act(async () => renderer!.unmount());
      renderer = null;

      // 2. BotInboxSheet "View all" jump
      const onOpenChangeSpy = vi.fn();
      await act(async () => {
        renderer = TestRenderer.create(
          <BotInboxSheet
            open
            onOpenChange={onOpenChangeSpy}
            theme={TEST_THEME}
            actorMemberId="jerry"
            summaries={[SAMPLE_BOT_SUMMARY]}
            pinnedBotKeys={[]}
            botOrder={[]}
            activeBot={null}
            scopeFilter="all"
            onChangeScopeFilter={() => {}}
            alertSignature="sig-learn"
            onOpenTarget={() => {}}
            onTogglePin={() => {}}
            onMoveBot={() => {}}
            onOpenMenu={() => {}}
            onCreateBot={() => {}}
          />,
        );
        await new Promise((r) => setTimeout(r, 25));
      });
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-inbox-evolution-view-all")[0]!.props.onPress();
      });
      expect(onOpenChangeSpy).toHaveBeenCalledWith(false);
      expect(openLearningSpy).toHaveBeenCalledWith({ actorMemberId: "jerry" });
      await act(async () => renderer!.unmount());
      renderer = null;

      // 3. BotInspectorPanels "Review in Evolution Center" jump (single-bot view)
      const onOpenEvolutionCenterSpy = vi.fn();
      await act(async () => {
        renderer = TestRenderer.create(
          <BotInspectorPanels
            activeTab="setup"
            theme={TEST_THEME}
            hostEntry={makeBaseHostEntry("m4") as never}
            bot={SAMPLE_BOT_SUMMARY.bot}
            actorMemberId="jerry"
            canEdit
            soulMarkdown="# Soul"
            coreMemoryMarkdown=""
            coreMemoryBytes={0}
            memoryDocs={[]}
            mcpTemplates={[]}
            configuredSecretKeys={[]}
            evolutionProposals={[
              {
                proposalId: "p_ins_1",
                botId: SAMPLE_BOT_SUMMARY.bot.id,
                target: "soul",
                skillId: null,
                title: "Soul tune",
                rationale: "R",
                proposedMarkdown: "# New Soul",
                status: "pending",
                decisionNote: null,
                decidedByMemberId: null,
                createdAt: "2026-12-21T01:00:00.000Z",
                decidedAt: null,
              },
            ]}
            onRefreshBrain={async () => {}}
            onOpenEvolutionCenter={onOpenEvolutionCenterSpy}
          />,
        );
      });
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-inspector-open-learning-btn")[0]!.props.onPress();
      });
      expect(onOpenEvolutionCenterSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      reg.dispose();
    }
  });

  it("handles web keyboard shortcuts (j/k, Space, e, a, r) while ignoring input focus", async () => {
    setPlatformOs("web");
    setDefaultMemberId("jerry");

    const listeners = new Map<string, Set<(ev: Record<string, unknown>) => void>>();
    const mockWindow = {
      addEventListener: (type: string, fn: (ev: Record<string, unknown>) => void) => {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: Record<string, unknown>) => void) => {
        listeners.get(type)?.delete(fn);
      },
    };
    (globalThis as { window?: unknown }).window = mockWindow;
    (globalThis as { document?: unknown }).document = { activeElement: null };

    const resolveCalls: Array<Record<string, unknown>> = [];
    const reg = registerTeamCollabHost(
      makeBaseHostEntry("m4", {
        listPendingBotEvolutions: async () => ({
          hostId: "m4",
          items: [
            {
              proposalId: "p_kb_1",
              botId: "alpha",
              botName: "Alpha Bot",
              target: "knowledge",
              skillId: null,
              targetPath: "knowledge/a.md",
              relPath: "knowledge/a.md",
              title: "First KB",
              rationale: "R1",
              createdAt: "2026-12-21T03:00:00.000Z",
              riskTier: "low",
              currentMarkdown: "",
              proposedMarkdown: "a",
              canEdit: true,
              currentContentSha256: "",
            },
            {
              proposalId: "p_kb_2",
              botId: "alpha",
              botName: "Alpha Bot",
              target: "knowledge",
              skillId: null,
              targetPath: "knowledge/b.md",
              relPath: "knowledge/b.md",
              title: "Second KB",
              rationale: "R2",
              createdAt: "2026-12-21T02:00:00.000Z",
              riskTier: "low",
              currentMarkdown: "",
              proposedMarkdown: "b",
              canEdit: true,
              currentContentSha256: "",
            },
          ],
        }),
        resolveBotEvolution: async (input) => {
          resolveCalls.push(input as unknown as Record<string, unknown>);
          return {
            ok: true,
            proposal: {
              proposalId: input.proposalId,
              botId: input.botId,
              target: "knowledge",
              skillId: null,
              title: "x",
              rationale: "x",
              proposedMarkdown: "x",
              status: "accepted",
              decisionNote: null,
              decidedByMemberId: input.actorMemberId,
              createdAt: "2026-12-21T02:00:00.000Z",
              decidedAt: "2026-12-21T04:00:00.000Z",
            },
            proposals: [],
          };
        },
      }),
    );

    const dispatchKey = async (key: string, target?: Record<string, unknown>) => {
      const preventDefault = vi.fn();
      const set = listeners.get("keydown") ?? new Set();
      await act(async () => {
        set.forEach((fn) => fn({ key, preventDefault, target: target ?? null }));
      });
      return preventDefault;
    };

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotLearningTab
            theme={TEST_THEME}
            host={{ id: "m4", label: "m4" }}
            layout={{ compact: false, platform: "web" }}
            params={{}}
          />,
        );
        await new Promise((r) => setTimeout(r, 30));
      });

      // j moves selection to second item
      await dispatchKey("j");
      expect(findDirectByTestId(renderer!.root, "bot-learning-detail-p_kb_2")).toHaveLength(1);

      // k moves back to first item
      await dispatchKey("k");
      expect(findDirectByTestId(renderer!.root, "bot-learning-detail-p_kb_1")).toHaveLength(1);

      // Ignored when target is an INPUT element or interactive button/link/role="button"
      const inputPd = await dispatchKey(" ", { tagName: "INPUT" });
      expect(inputPd).not.toHaveBeenCalled();
      const btnPd = await dispatchKey(" ", { tagName: "BUTTON" });
      expect(btnPd).not.toHaveBeenCalled();
      const roleBtnPd = await dispatchKey(" ", {
        tagName: "DIV",
        closest: (sel: string) => (sel.includes('[role="button"]') ? {} : null),
      });
      expect(roleBtnPd).not.toHaveBeenCalled();
      expect(findDirectByTestId(renderer!.root, "bot-learning-batch-bar")).toHaveLength(0);

      // Space toggles checkbox selection when target is non-interactive
      const spacePd = await dispatchKey(" ");
      expect(spacePd).toHaveBeenCalled();
      expect(findDirectByTestId(renderer!.root, "bot-learning-batch-bar")).toHaveLength(1);

      // e enters Edit mode; empty draft blocks 'a' shortcut
      await dispatchKey("e");
      expect(findDirectByTestId(renderer!.root, "bot-learning-editor-input")).toHaveLength(1);
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-editor-input")[0]!.props.onChangeText(
          "   ",
        );
      });
      await dispatchKey("a");
      expect(resolveCalls).toHaveLength(0);

      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-editor-input")[0]!.props.onChangeText(
          "edited a",
        );
      });

      // a triggers accept when non-empty
      await dispatchKey("a");
      expect(resolveCalls).toHaveLength(1);
      expect(resolveCalls[0]!.proposalId).toBe("p_kb_1");
      expect(resolveCalls[0]!.editedMarkdown).toBe("edited a");
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      reg.dispose();
    }
  });

  it("handles M1-M3 & M5: partial host failure with reload-before-unlock, legacy batchAccept failure surfacing, stale conflictOverride pruning, and batch supersede confirm modal", async () => {
    setPlatformOs("ios");
    setDefaultMemberId("jerry");

    const batchDecideCalls: Array<{ hostId: string; input: Record<string, unknown> }> = [];
    let reloadGate: (() => void) | null = null;
    let m4ListCount = 0;
    let conflictResolvedOnServer = false;

    const regM4 = registerTeamCollabHost(
      makeBaseHostEntry("m4", {
        listPendingBotEvolutions: async () => {
          m4ListCount += 1;
          if (reloadGate) {
            await new Promise<void>((resolve) => {
              const release = reloadGate!;
              reloadGate = null;
              // Allow test to inspect busy state before reload completes
              setTimeout(() => {
                release();
                resolve();
              }, 20);
            });
          }
          return {
            hostId: "m4",
            items: [
              {
                proposalId: "p_m4_1",
                botId: "alpha",
                botName: "Alpha Bot",
                target: "knowledge",
                skillId: null,
                targetPath: "knowledge/m4.md",
                relPath: "knowledge/m4.md",
                title: "M4 Fact",
                rationale: "R",
                createdAt: "2026-12-21T03:00:00.000Z",
                riskTier: "low",
                currentMarkdown: conflictResolvedOnServer ? "fresh disk" : "base disk",
                proposedMarkdown: "m4 body",
                canEdit: true,
                conflictState: conflictResolvedOnServer ? "clean" : "clean",
                currentContentSha256: conflictResolvedOnServer ? "sha-fresh" : "sha-base",
              },
            ],
          };
        },
        resolveBotEvolution: async (input) => {
          if (!conflictResolvedOnServer) {
            // Simulate CAS conflict discovered mid-flight, then resolved on next poll
            conflictResolvedOnServer = true;
            return {
              ok: false,
              proposal: {
                proposalId: input.proposalId,
                botId: input.botId,
                target: "knowledge",
                skillId: null,
                title: "M4 Fact",
                rationale: "R",
                proposedMarkdown: "m4 body",
                status: "pending",
                decisionNote: null,
                decidedByMemberId: null,
                createdAt: "2026-12-21T03:00:00.000Z",
                decidedAt: null,
                conflictState: "conflicted",
              },
              proposals: [],
              conflict: {
                proposalId: input.proposalId,
                botId: input.botId,
                relPath: "knowledge/m4.md",
                reason: "baseline_mismatch",
                baseExisted: true,
                baseContentSha256: "sha-base",
                currentExisted: true,
                currentSha256: "sha-conflict-tmp",
                currentMarkdown: "concurrent disk",
              },
            };
          }
          return {
            ok: true,
            proposal: {
              proposalId: input.proposalId,
              botId: input.botId,
              target: "knowledge",
              skillId: null,
              title: "M4 Fact",
              rationale: "R",
              proposedMarkdown: "m4 body",
              status: "accepted",
              decisionNote: null,
              decidedByMemberId: input.actorMemberId,
              createdAt: "2026-12-21T03:00:00.000Z",
              decidedAt: "2026-12-21T04:00:00.000Z",
            },
            proposals: [],
          };
        },
        batchDecideBotEvolutions: async (input) => {
          batchDecideCalls.push({
            hostId: "m4",
            input: input as unknown as Record<string, unknown>,
          });
          return {
            ok: true,
            decided: input.items.map((entry) => ({
              proposalId: entry.proposalId,
              botId: entry.botId ?? "alpha",
              target: "knowledge" as const,
              skillId: null,
              title: "M4 Fact",
              rationale: "R",
              proposedMarkdown: "m4 body",
              status: decisionToStatus(input.decision),
              decisionNote: input.decisionNote ?? null,
              decidedByMemberId: input.actorMemberId,
              createdAt: "2026-12-21T03:00:00.000Z",
              decidedAt: "2026-12-21T04:00:00.000Z",
            })),
            conflicts: [],
          };
        },
      }),
    );

    const regDev = registerTeamCollabHost(
      makeBaseHostEntry("ez-dev1", {
        listPendingBotEvolutions: async () => ({
          hostId: "ez-dev1",
          items: [
            {
              proposalId: "p_dev_fail",
              botId: "beta",
              botName: "Beta Bot",
              target: "knowledge",
              skillId: null,
              targetPath: "knowledge/dev.md",
              relPath: "knowledge/dev.md",
              title: "Dev Fact",
              rationale: "R",
              createdAt: "2026-12-21T02:00:00.000Z",
              riskTier: "low",
              currentMarkdown: "",
              proposedMarkdown: "dev body",
              canEdit: true,
              conflictState: "clean",
              currentContentSha256: "",
            },
          ],
        }),
        // Legacy fallback returning partial acceptance failure (M2)
        batchAcceptBotEvolutions: async () => ({
          ok: false,
          accepted: [],
          proposals: [],
        }),
      }),
    );

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotLearningTab
            theme={TEST_THEME}
            host={{ id: "m4", label: "m4" }}
            layout={{ compact: false, platform: "ios" }}
            params={{}}
          />,
        );
        await new Promise((r) => setTimeout(r, 30));
      });

      // M3: CAS conflict override returned by resolveBotEvolution is automatically pruned once reload sees clean state + newer SHA
      await act(async () => {
        await findDirectByTestId(
          renderer!.root,
          "bot-learning-detail-accept-btn",
        )[0]!.props.onPress();
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(toastMocks.error).toHaveBeenCalled();
      expect(findDirectByTestId(renderer!.root, "bot-learning-conflict-banner")).toHaveLength(0);

      // M5: Batch supersede requires modal confirmation and forwards optional note
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-select-p_m4_1")[0]!.props.onPress();
      });
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-batch-supersede-btn")[0]!.props.onPress();
      });
      expect(findDirectByTestId(renderer!.root, "bot-learning-batch-supersede-modal")).toHaveLength(
        1,
      );
      expect(batchDecideCalls).toHaveLength(0);

      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-batch-supersede-note-input",
        )[0]!.props.onChangeText("Replaced by v2");
      });
      await act(async () => {
        await findDirectByTestId(
          renderer!.root,
          "bot-learning-batch-supersede-confirm-btn",
        )[0]!.props.onPress();
      });
      expect(batchDecideCalls).toHaveLength(1);
      expect(batchDecideCalls[0]!.input.decision).toBe("supersede");
      expect(batchDecideCalls[0]!.input.decisionNote).toBe("Replaced by v2");

      // M1 + M2: Select across m4 (succeeds) and ez-dev1 (legacy batchAccept returns ok:false), verify reload runs & error surfaces
      toastMocks.error.mockClear();
      let reloadFinished = false;
      reloadGate = () => {
        reloadFinished = true;
      };
      const prevM4Count = m4ListCount;
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-select-p_m4_1")[0]!.props.onPress();
        findDirectByTestId(renderer!.root, "bot-learning-select-p_dev_fail")[0]!.props.onPress();
      });
      await act(async () => {
        await findDirectByTestId(
          renderer!.root,
          "bot-learning-batch-accept-btn",
        )[0]!.props.onPress();
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(reloadFinished).toBe(true);
      expect(m4ListCount).toBeGreaterThan(prevM4Count);
      expect(toastMocks.error).toHaveBeenCalled();
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      regM4.dispose();
      regDev.dispose();
    }
  });

  it("keeps empty-state copy, formatProposalDiffLineText, and Hermes zero-loop-closure invariants intact", () => {
    expect(zhCNMessages.bots.learningEmptySubtitle).toContain("下次定时学习 23:00");
    expect(enMessages.bots.learningEmptySubtitle).toContain("23:00");
    expect(
      formatProposalDiffLineText({
        kind: "add",
        text: "- Verify billing-api DB migrations are backward-compatible.",
      }),
    ).toBe("Verify billing-api DB migrations are backward-compatible.");
    expect(formatProposalDiffLineText({ kind: "remove", text: "+ - Old bullet" })).toBe(
      "Old bullet",
    );

    const evolutionClientFiles = [
      "client/bot-learning-tab.tsx",
      "client/bot-evolution-detail-pane.tsx",
      "client/bot-evolution-history-detail-pane.tsx",
      "client/bot-evolution-hooks.ts",
    ];
    for (const relPath of evolutionClientFiles) {
      const source = readFileSync(path.join(pluginRoot, relPath), "utf8");
      expect(source, `Hermes loop guard failed in ${relPath}`).not.toMatch(
        /\bfor\s*(?:await\s*)?\(/,
      );
    }
  });

  it("supports History mode switching, multi-dimensional filters, source jumps, snapshot diff, and single/all-bot + drilldown views", async () => {
    setPlatformOs("ios");
    setDefaultMemberId("jerry");

    const historyCalls: Array<{ hostId: string; input: Record<string, unknown> }> = [];
    const openWorkbenchCalls: Array<Record<string, unknown>> = [];
    const openTasksCalls: Array<Record<string, unknown>> = [];

    const nowMs = Date.now();
    const isoHoursAgo = (h: number) => new Date(nowMs - h * 3600 * 1000).toISOString();
    const isoDaysAgo = (d: number) => new Date(nowMs - d * 24 * 3600 * 1000).toISOString();

    const m4History = [
      {
        proposalId: "h_m4_accept_new",
        botId: "alpha",
        botName: "Alpha Bot",
        target: "knowledge" as const,
        skillId: null,
        targetPath: "knowledge/ports.md",
        relPath: "knowledge/ports.md",
        title: "Document Acme Ports",
        rationale: "Repeatedly checked before deploy.",
        proposedMarkdown: "# Ports\n- web: 5173\n",
        status: "accepted" as const,
        riskTier: "low" as const,
        decisionNote: "Looks accurate",
        decidedByMemberId: "jerry",
        createdAt: isoHoursAgo(4),
        decidedAt: isoHoursAgo(2),
        rolledBackAt: null,
        rolledBackByMemberId: null,
        baseContentSha256: "",
        baseExisted: false,
        preApplyExisted: false,
        appliedContentSha256: "sha-ports-applied-1",
        hasRollbackSnapshot: true,
        canRollback: true,
        sourceThreadId: "thr_alpha_hist",
        sourceTaskId: "tsk_alpha_hist",
        sourceAgentId: "ag-alpha-1",
      },
      {
        proposalId: "h_m4_superseded",
        botId: "alpha",
        botName: "Alpha Bot",
        target: "agents" as const,
        skillId: null,
        targetPath: null,
        relPath: "AGENTS.md",
        title: "Old Deploy Rule",
        rationale: "Replaced by v2",
        proposedMarkdown: "# AGENTS.md\n- old step\n",
        status: "superseded" as const,
        riskTier: "high" as const,
        decisionNote: "Replaced by v2 checklist",
        decidedByMemberId: "alice",
        createdAt: isoDaysAgo(10),
        decidedAt: isoDaysAgo(9),
        rolledBackAt: null,
        rolledBackByMemberId: null,
        baseContentSha256: "sha-ag-base",
        baseExisted: true,
        preApplyExisted: null,
        appliedContentSha256: null,
        hasRollbackSnapshot: false,
        canRollback: false,
        sourceThreadId: null,
        sourceTaskId: null,
        sourceAgentId: null,
      },
      {
        proposalId: "h_m4_legacy_accept",
        botId: "alpha",
        botName: "Alpha Bot",
        target: "private_skill" as const,
        skillId: "smoke",
        targetPath: "SKILL.md",
        relPath: "skills/smoke/SKILL.md",
        title: "Legacy Smoke Skill",
        rationale: "Historical accept before v15 snapshot",
        proposedMarkdown: "# Smoke\n- run smoke\n",
        status: "accepted" as const,
        riskTier: "medium" as const,
        decisionNote: null,
        decidedByMemberId: "jerry",
        createdAt: isoDaysAgo(40),
        decidedAt: isoDaysAgo(39),
        rolledBackAt: null,
        rolledBackByMemberId: null,
        baseContentSha256: null,
        baseExisted: null,
        preApplyExisted: null,
        appliedContentSha256: null,
        hasRollbackSnapshot: false,
        canRollback: false,
        sourceThreadId: null,
        sourceTaskId: null,
        sourceAgentId: null,
      },
    ];

    const devHistory = [
      {
        proposalId: "h_dev_rejected",
        botId: "beta",
        botName: "Beta Bot",
        target: "soul" as const,
        skillId: null,
        targetPath: null,
        relPath: "SOUL.md",
        title: "Casual Greeting Style",
        rationale: "Try warmer opener",
        proposedMarkdown: "# SOUL.md\nHey there!\n",
        status: "rejected" as const,
        riskTier: "high" as const,
        decisionNote: "Keep QA bot concise and neutral.",
        decidedByMemberId: "bob",
        createdAt: isoDaysAgo(3),
        decidedAt: isoDaysAgo(2),
        rolledBackAt: null,
        rolledBackByMemberId: null,
        baseContentSha256: "sha-beta-soul",
        baseExisted: true,
        preApplyExisted: null,
        appliedContentSha256: null,
        hasRollbackSnapshot: false,
        canRollback: false,
        sourceThreadId: "thr_beta_1",
        sourceTaskId: null,
        sourceAgentId: null,
      },
      {
        proposalId: "h_dev_rolled_back",
        botId: "beta",
        botName: "Beta Bot",
        target: "knowledge" as const,
        skillId: null,
        targetPath: "knowledge/retry.md",
        relPath: "knowledge/retry.md",
        title: "Auto-skip Flaky Timeout",
        rationale: "Hide transient blips",
        proposedMarkdown: "# Retry\nSkip timeout.\n",
        status: "rolled_back" as const,
        riskTier: "low" as const,
        decisionNote: "Masked real timeout regression",
        decidedByMemberId: "alice",
        createdAt: isoDaysAgo(20),
        decidedAt: isoDaysAgo(19),
        rolledBackAt: isoDaysAgo(18),
        rolledBackByMemberId: "bob",
        baseContentSha256: "sha-retry-base",
        baseExisted: true,
        preApplyExisted: true,
        appliedContentSha256: "sha-retry-applied",
        hasRollbackSnapshot: true,
        canRollback: false,
        sourceThreadId: null,
        sourceTaskId: null,
        sourceAgentId: null,
      },
    ];

    const filterMockHistory = (
      items: typeof m4History | typeof devHistory,
      input?: Record<string, unknown>,
    ) =>
      items.filter((item) => {
        if (input?.botId && item.botId !== input.botId) return false;
        if (input?.status && item.status !== input.status) return false;
        if (input?.target && item.target !== input.target) return false;
        if (input?.risk && item.riskTier !== input.risk) return false;
        const anchor = item.decidedAt ?? item.createdAt;
        if (typeof input?.from === "string" && anchor < input.from) return false;
        if (typeof input?.to === "string" && anchor > input.to) return false;
        return true;
      });

    const regM4 = registerTeamCollabHost(
      makeBaseHostEntry("m4", {
        openBotWorkbench: (p) => openWorkbenchCalls.push(p as unknown as Record<string, unknown>),
        openBotTasks: (p) => openTasksCalls.push((p ?? {}) as unknown as Record<string, unknown>),
        listPendingBotEvolutions: async () => ({ hostId: "m4", items: [] }),
        listBotEvolutionHistory: async (input) => {
          historyCalls.push({ hostId: "m4", input: (input ?? {}) as Record<string, unknown> });
          return {
            hostId: "m4",
            items: filterMockHistory(m4History, input as Record<string, unknown>),
          };
        },
      }),
    );

    const regDev = registerTeamCollabHost(
      makeBaseHostEntry("ez-dev1", {
        openBotWorkbench: (p) => openWorkbenchCalls.push(p as unknown as Record<string, unknown>),
        openBotTasks: (p) => openTasksCalls.push((p ?? {}) as unknown as Record<string, unknown>),
        listPendingBotEvolutions: async () => ({ hostId: "ez-dev1", items: [] }),
        listBotEvolutionHistory: async (input) => {
          historyCalls.push({ hostId: "ez-dev1", input: (input ?? {}) as Record<string, unknown> });
          return {
            hostId: "ez-dev1",
            items: filterMockHistory(devHistory, input as Record<string, unknown>),
          };
        },
      }),
    );

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(BotLearningTab, {
            theme: TEST_THEME,
            layout: { compact: false, width: 1200, height: 860 },
            host: { id: "m4" } as never,
            params: { actorMemberId: "jerry" },
            navigation: {} as never,
          } as never),
        );
        await new Promise((r) => setTimeout(r, 30));
      });

      // Switch to History mode
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-tab-history")[0]!.props.onPress();
        await new Promise((r) => setTimeout(r, 40));
      });

      expect(historyCalls.some((c) => c.hostId === "m4")).toBe(true);
      expect(historyCalls.some((c) => c.hostId === "ez-dev1")).toBe(true);
      expect(findDirectByTestId(renderer!.root, "bot-learning-history-split-layout").length).toBe(
        1,
      );
      expect(collectNativeViolations(renderer!.root)).toEqual([]);

      // All 5 items across both hosts are rendered initially
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_m4_accept_new").length,
      ).toBe(1);
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_dev_rejected").length,
      ).toBe(1);
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_m4_superseded").length,
      ).toBe(1);
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_dev_rolled_back").length,
      ).toBe(1);

      // Detail header displays approver, timestamp, and decisionNote
      const activeDetailText = collectTextContent(
        findDirectByTestId(renderer!.root, "bot-learning-history-detail-h_m4_accept_new")[0],
      ).join(" ");
      expect(activeDetailText).toContain("bots.learningHistoryDecidedByMeta");
      expect(activeDetailText).toContain("Looks accurate");
      expect(enMessages.bots.learningHistoryDecidedByMeta).toContain("{{member}}");
      expect(zhCNMessages.bots.learningHistoryDecidedByMeta).toContain("{{member}}");

      // Source thread and task jumps on active item (h_m4_accept_new is most recent)
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-history-source-thread-btn",
        )[0]!.props.onPress();
        findDirectByTestId(
          renderer!.root,
          "bot-learning-history-source-task-btn",
        )[0]!.props.onPress();
      });
      expect(openWorkbenchCalls.some((c) => c.threadId === "thr_alpha_hist")).toBe(true);
      expect(openTasksCalls.some((c) => c.focusTaskId === "tsk_alpha_hist")).toBe(true);

      // Snapshot & baseline tab shows newly-created file diff & snapshot metadata
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-history-mode-snapshot",
        )[0]!.props.onPress();
      });
      const snapPanelText = collectTextContent(
        findDirectByTestId(renderer!.root, "bot-learning-history-snapshot-panel")[0],
      ).join(" ");
      expect(snapPanelText).toContain("sha-ports-applied-1".slice(0, 12));
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-newfile-diff-h_m4_accept_new")
          .length,
      ).toBe(1);

      // Legacy accepted item without snapshot resets detailTab back to proposal, disables rollback, and shows no-snapshot banner
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-history-open-h_m4_legacy_accept",
        )[0]!.props.onPress();
      });
      expect(findDirectByTestId(renderer!.root, "bot-learning-history-snapshot-panel").length).toBe(
        0,
      );
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-proposed-content").length,
      ).toBe(1);
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-no-snapshot-banner").length,
      ).toBe(1);
      expect(findDirectByTestId(renderer!.root, "bot-learning-rollback-btn").length).toBe(0);

      // Filter by status = rejected
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-history-status-rejected",
        )[0]!.props.onPress();
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_dev_rejected").length,
      ).toBe(1);
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_m4_accept_new").length,
      ).toBe(0);
      expect(
        collectTextContent(
          findDirectByTestId(renderer!.root, "bot-learning-history-decision-note")[0],
        ).join(" "),
      ).toContain("Keep QA bot concise and neutral.");

      // Reset status to all, test 24h time range filter (only h_m4_accept_new is within 24h)
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-history-status-all")[0]!.props.onPress();
        findDirectByTestId(renderer!.root, "bot-learning-history-time-24h")[0]!.props.onPress();
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_m4_accept_new").length,
      ).toBe(1);
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_dev_rejected").length,
      ).toBe(0);

      // Test custom date range inputs
      const futureStart = new Date(nowMs - 5 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const futureEnd = new Date(nowMs + 24 * 3600 * 1000).toISOString().slice(0, 10);
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-history-time-custom")[0]!.props.onPress();
        await new Promise((r) => setTimeout(r, 20));
      });
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-history-from-input",
        )[0]!.props.onChangeText(futureStart);
        findDirectByTestId(renderer!.root, "bot-learning-history-to-input")[0]!.props.onChangeText(
          futureEnd,
        );
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_m4_accept_new").length,
      ).toBe(1);
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_dev_rejected").length,
      ).toBe(1);
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_m4_superseded").length,
      ).toBe(0);

      // Reset time to all, filter by target + risk + host + bot + search
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-history-time-all")[0]!.props.onPress();
        await new Promise((r) => setTimeout(r, 40));
      });
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-history-host-filter-ez-dev1",
        )[0]!.props.onPress();
      });
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_dev_rejected").length,
      ).toBe(1);
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_m4_accept_new").length,
      ).toBe(0);
      // Filter by bot (beta) and clear back to all
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-history-bot-filter-beta",
        )[0]!.props.onPress();
      });
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_dev_rejected").length,
      ).toBe(1);
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_m4_accept_new").length,
      ).toBe(0);
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-history-bot-filter-beta",
        )[0]!.props.onPress();
      });

      // Clear host filter, filter by risk=high & target=agents
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-history-host-filter-ez-dev1",
        )[0]!.props.onPress();
        findDirectByTestId(renderer!.root, "bot-learning-history-risk-high")[0]!.props.onPress();
        findDirectByTestId(
          renderer!.root,
          "bot-learning-history-target-agents",
        )[0]!.props.onPress();
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_m4_superseded").length,
      ).toBe(1);
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_dev_rejected").length,
      ).toBe(0);

      // Reset target/risk and search by keyword in decisionNote
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-history-risk-all")[0]!.props.onPress();
        findDirectByTestId(renderer!.root, "bot-learning-history-target-all")[0]!.props.onPress();
        findDirectByTestId(
          renderer!.root,
          "bot-learning-history-search-input",
        )[0]!.props.onChangeText("Masked real timeout");
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 220));
      });
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_dev_rolled_back").length,
      ).toBe(1);
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_m4_accept_new").length,
      ).toBe(0);
      // Rolled-back item has hasRollbackSnapshot: true but canRollback: false -> no rollback button
      expect(findDirectByTestId(renderer!.root, "bot-learning-rollback-btn").length).toBe(0);

      // Unmount and verify Single-Bot -> All-Bots + narrow 390px drilldown in History mode
      await act(async () => renderer!.unmount());
      renderer = null;

      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(BotLearningTab, {
            theme: TEST_THEME,
            layout: { compact: true, width: 390, height: 844 },
            host: { id: "m4" } as never,
            params: { actorMemberId: "jerry", hostId: "m4", botId: "alpha", mode: "history" },
            navigation: {} as never,
          } as never),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-drilldown-layout").length,
      ).toBe(1);
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_m4_accept_new").length,
      ).toBe(1);
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_dev_rejected").length,
      ).toBe(0);

      // Tap row to drill into detail and back
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-history-open-h_m4_accept_new",
        )[0]!.props.onPress();
      });
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-detail-h_m4_accept_new").length,
      ).toBe(1);
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-history-drilldown-back-btn",
        )[0]!.props.onPress();
      });
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_m4_accept_new").length,
      ).toBe(1);

      // Switch to All Bots in History mode
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-scope-all-btn")[0]!.props.onPress();
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-open-h_dev_rejected").length,
      ).toBe(1);
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      regM4.dispose();
      regDev.dispose();
    }
  });

  it("supports one-click rollback confirmation with audit note and handles CAS conflict degradation without silent overwrite", async () => {
    setPlatformOs("web");
    setDefaultMemberId("jerry");

    const rollbackCalls: Array<Record<string, unknown>> = [];
    let historyItems: BotEvolutionHistoryItem[] = [
      {
        proposalId: "h_clean_rollback",
        botId: "alpha",
        botName: "Alpha Bot",
        target: "knowledge",
        skillId: null,
        targetPath: "knowledge/ports.md",
        relPath: "knowledge/ports.md",
        title: "Add Staging Port Map",
        rationale: "Keep ports documented",
        proposedMarkdown: "# Staging Ports\n- api: 4020\n",
        status: "accepted" as const,
        riskTier: "low" as const,
        decisionNote: "Approved",
        decidedByMemberId: "jerry",
        createdAt: "2026-12-23T01:00:00.000Z",
        decidedAt: "2026-12-23T02:00:00.000Z",
        rolledBackAt: null,
        rolledBackByMemberId: null,
        baseContentSha256: "",
        baseExisted: false,
        preApplyExisted: false,
        appliedContentSha256: "sha-clean-applied",
        hasRollbackSnapshot: true,
        canRollback: true,
        sourceThreadId: null,
        sourceTaskId: null,
        sourceAgentId: null,
      },
      {
        proposalId: "h_conflict_modified",
        botId: "alpha",
        botName: "Alpha Bot",
        target: "agents" as const,
        skillId: null,
        targetPath: null,
        relPath: "AGENTS.md",
        title: "Add Smoke Gate",
        rationale: "Verify before cutover",
        proposedMarkdown: "# AGENTS.md\n- Run smoke test.\n",
        status: "accepted" as const,
        riskTier: "high" as const,
        decisionNote: null,
        decidedByMemberId: "jerry",
        createdAt: "2026-12-23T00:30:00.000Z",
        decidedAt: "2026-12-23T01:30:00.000Z",
        rolledBackAt: null,
        rolledBackByMemberId: null,
        baseContentSha256: "sha-ag-base",
        baseExisted: true,
        preApplyExisted: true,
        appliedContentSha256: "sha-ag-applied",
        hasRollbackSnapshot: true,
        canRollback: true,
        sourceThreadId: null,
        sourceTaskId: null,
        sourceAgentId: null,
      },
      {
        proposalId: "h_conflict_deleted",
        botId: "alpha",
        botName: "Alpha Bot",
        target: "private_skill" as const,
        skillId: "gone-skill",
        targetPath: "SKILL.md",
        relPath: "skills/gone-skill/SKILL.md",
        title: "Deleted Skill Rollback",
        rationale: "Test deleted file CAS handling",
        proposedMarkdown: "# Gone Skill\n1. Step 1\n",
        status: "accepted" as const,
        riskTier: "medium" as const,
        decisionNote: null,
        decidedByMemberId: "jerry",
        createdAt: "2026-12-23T00:10:00.000Z",
        decidedAt: "2026-12-23T01:10:00.000Z",
        rolledBackAt: null,
        rolledBackByMemberId: null,
        baseContentSha256: "",
        baseExisted: false,
        preApplyExisted: false,
        appliedContentSha256: "sha-gone-applied",
        hasRollbackSnapshot: true,
        canRollback: true,
        sourceThreadId: null,
        sourceTaskId: null,
        sourceAgentId: null,
      },
    ];

    const regM4 = registerTeamCollabHost(
      makeBaseHostEntry("m4", {
        listPendingBotEvolutions: async () => ({ hostId: "m4", items: [] }),
        listBotEvolutionHistory: async () => ({ hostId: "m4", items: historyItems }),
        rollbackBotEvolution: async (input) => {
          rollbackCalls.push(input as unknown as Record<string, unknown>);
          if (input.proposalId === "h_clean_rollback") {
            const nowIso = "2026-12-24T05:00:00.000Z";
            historyItems = historyItems.map((entry) =>
              entry.proposalId === input.proposalId
                ? {
                    ...entry,
                    status: "rolled_back" as const,
                    rolledBackAt: nowIso,
                    rolledBackByMemberId: input.actorMemberId,
                    decisionNote: input.decisionNote ?? entry.decisionNote,
                    canRollback: false,
                  }
                : entry,
            );
            const updated = historyItems.find((e) => e.proposalId === input.proposalId)!;
            return {
              ok: true,
              proposal: {
                proposalId: updated.proposalId,
                botId: updated.botId,
                target: updated.target,
                skillId: updated.skillId,
                targetPath: updated.targetPath,
                title: updated.title,
                rationale: updated.rationale,
                proposedMarkdown: updated.proposedMarkdown,
                status: "rolled_back" as const,
                decisionNote: updated.decisionNote,
                decidedByMemberId: updated.decidedByMemberId,
                createdAt: updated.createdAt,
                decidedAt: updated.decidedAt,
                rolledBackAt: nowIso,
                rolledBackByMemberId: input.actorMemberId,
              },
              proposals: [],
            };
          }
          if (input.proposalId === "h_conflict_modified") {
            const matched = historyItems.find((e) => e.proposalId === input.proposalId)!;
            return {
              ok: false,
              proposal: {
                proposalId: matched.proposalId,
                botId: matched.botId,
                target: matched.target,
                skillId: matched.skillId,
                targetPath: matched.targetPath,
                title: matched.title,
                rationale: matched.rationale,
                proposedMarkdown: matched.proposedMarkdown,
                status: "accepted" as const,
                decisionNote: matched.decisionNote,
                decidedByMemberId: matched.decidedByMemberId,
                createdAt: matched.createdAt,
                decidedAt: matched.decidedAt,
              },
              proposals: [],
              conflict: {
                proposalId: matched.proposalId,
                botId: matched.botId,
                relPath: matched.relPath,
                reason: "rollback_modified_after_apply" as const,
                appliedContentSha256: matched.appliedContentSha256,
                currentExisted: true,
                currentSha256: "sha-manual-disk-edit-99",
                currentMarkdown: "# AGENTS.md\n- Run smoke test.\n- Manual hotfix check.\n",
              },
            };
          }
          const deletedMatch = historyItems.find((e) => e.proposalId === input.proposalId)!;
          return {
            ok: false,
            proposal: {
              proposalId: deletedMatch.proposalId,
              botId: deletedMatch.botId,
              target: deletedMatch.target,
              skillId: deletedMatch.skillId,
              targetPath: deletedMatch.targetPath,
              title: deletedMatch.title,
              rationale: deletedMatch.rationale,
              proposedMarkdown: deletedMatch.proposedMarkdown,
              status: "accepted" as const,
              decisionNote: deletedMatch.decisionNote,
              decidedByMemberId: deletedMatch.decidedByMemberId,
              createdAt: deletedMatch.createdAt,
              decidedAt: deletedMatch.decidedAt,
            },
            proposals: [],
            conflict: {
              proposalId: deletedMatch.proposalId,
              botId: deletedMatch.botId,
              relPath: deletedMatch.relPath,
              reason: "rollback_modified_after_apply" as const,
              appliedContentSha256: deletedMatch.appliedContentSha256,
              currentExisted: false,
              currentSha256: "",
              currentMarkdown: "",
            },
          };
        },
      }),
    );

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(BotLearningTab, {
            theme: TEST_THEME,
            layout: { compact: false, width: 1200, height: 860 },
            host: { id: "m4" } as never,
            params: { actorMemberId: "jerry", mode: "history" },
            navigation: {} as never,
          } as never),
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      // 1. Clean rollback on newly created file (h_clean_rollback)
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-rollback-btn")[0]!.props.onPress();
      });
      const confirmModalText = collectTextContent(
        findDirectByTestId(renderer!.root, "bot-learning-rollback-confirm-view")[0],
      ).join(" ");
      expect(confirmModalText).toContain("knowledge/ports.md");
      expect(confirmModalText).toContain("bots.learningRollbackConfirmDeleteDesc");
      expect(confirmModalText).toContain("bots.learningRollbackAuditNotice");
      expect(enMessages.bots.learningRollbackAuditNotice).toContain("bot.evolution.rollback");
      expect(zhCNMessages.bots.learningRollbackAuditNotice).toContain("bot.evolution.rollback");

      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-rollback-note-input",
        )[0]!.props.onChangeText("Reverted wrong staging port");
      });
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-rollback-confirm-btn")[0]!.props.onPress();
        await new Promise((r) => setTimeout(r, 50));
      });

      expect(rollbackCalls).toHaveLength(1);
      expect(rollbackCalls[0]).toMatchObject({
        botId: "alpha",
        proposalId: "h_clean_rollback",
        actorMemberId: "jerry",
        decisionNote: "Reverted wrong staging port",
      });
      expect(toastMocks.show).toHaveBeenCalled();
      expect(findDirectByTestId(renderer!.root, "bot-learning-rollback-confirm-view").length).toBe(
        0,
      );
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-rolledback-banner").length,
      ).toBe(1);
      expect(findDirectByTestId(renderer!.root, "bot-learning-rollback-btn").length).toBe(0);

      // 2. CAS conflict when file was modified externally after apply
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-history-open-h_conflict_modified",
        )[0]!.props.onPress();
      });
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-rollback-btn")[0]!.props.onPress();
      });
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-rollback-confirm-btn")[0]!.props.onPress();
        await new Promise((r) => setTimeout(r, 50));
      });

      // Modal degrades to conflict view, refuses silent overwrite, shows disk content + diff, no confirm overwrite button
      const conflictView = findDirectByTestId(
        renderer!.root,
        "bot-learning-rollback-conflict-view",
      );
      expect(conflictView.length).toBe(1);
      expect(findDirectByTestId(renderer!.root, "bot-learning-rollback-confirm-btn").length).toBe(
        0,
      );
      const conflictText = collectTextContent(conflictView[0]).join(" ");
      expect(conflictText).toContain("AGENTS.md");
      expect(conflictText).toContain("rollback_modified_after_apply");
      expect(conflictText).toContain("Manual hotfix check.");
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-rollback-modal-diff-h_conflict_modified")
          .length,
      ).toBe(1);
      expect(toastMocks.error).toHaveBeenCalled();

      // Close modal -> detail pane retains CAS conflict banner
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-rollback-conflict-close-btn",
        )[0]!.props.onPress();
      });
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-conflict-banner").length,
      ).toBe(1);

      // 3. CAS conflict when file was deleted externally after apply
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-history-open-h_conflict_deleted",
        )[0]!.props.onPress();
      });
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-rollback-btn")[0]!.props.onPress();
      });
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-rollback-confirm-btn")[0]!.props.onPress();
        await new Promise((r) => setTimeout(r, 50));
      });

      const deletedConflictView = findDirectByTestId(
        renderer!.root,
        "bot-learning-rollback-conflict-view",
      );
      expect(deletedConflictView.length).toBe(1);
      expect(collectTextContent(deletedConflictView[0]).join(" ")).toContain(
        "skills/gone-skill/SKILL.md",
      );

      // Close deleted conflict modal -> refresh after server transitions h_conflict_modified to rolled_back
      // and removes h_conflict_deleted -> stale rollbackConflictsByKey entries are automatically pruned
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-rollback-conflict-close-btn",
        )[0]!.props.onPress();
      });
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-conflict-banner").length,
      ).toBe(1);

      historyItems = historyItems
        .filter((entry) => entry.proposalId !== "h_conflict_deleted")
        .map((entry) =>
          entry.proposalId === "h_conflict_modified"
            ? {
                ...entry,
                status: "rolled_back" as const,
                rolledBackAt: "2026-12-24T06:00:00.000Z",
                rolledBackByMemberId: "bob",
                canRollback: false,
              }
            : entry,
        );
      await act(async () => {
        findDirectByTestId(renderer!.root, "bot-learning-refresh")[0]!.props.onPress();
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-conflict-banner").length,
      ).toBe(0);
      await act(async () => {
        findDirectByTestId(
          renderer!.root,
          "bot-learning-history-open-h_conflict_modified",
        )[0]!.props.onPress();
      });
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-conflict-banner").length,
      ).toBe(0);
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-history-rolledback-banner").length,
      ).toBe(1);
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      regM4.dispose();
    }
  });

  it("reuses a fixed nowMs boundary for historyTimeWindow and filterEvolutionHistoryItems", () => {
    const fixedNow = Date.parse("2026-12-24T12:00:00.000Z");
    const win24h = resolveHistoryTimeRangeWindow("24h", "", "", fixedNow);
    const exactBoundary = win24h.from!;
    const oneMsBefore = new Date(Date.parse(exactBoundary) - 1).toISOString();

    const makeItem = (id: string, decidedAt: string): HostBotEvolutionHistoryItem => ({
      hostId: "m4",
      proposalId: id,
      botId: "alpha",
      botName: "Alpha Bot",
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/a.md",
      relPath: "knowledge/a.md",
      title: id,
      rationale: "boundary test",
      proposedMarkdown: "# Test\n",
      status: "accepted",
      riskTier: "low",
      decisionNote: null,
      decidedByMemberId: "jerry",
      createdAt: oneMsBefore,
      decidedAt,
      rolledBackAt: null,
      rolledBackByMemberId: null,
      baseContentSha256: "",
      baseExisted: false,
      preApplyExisted: false,
      appliedContentSha256: "sha-1",
      hasRollbackSnapshot: true,
      canRollback: true,
      sourceThreadId: null,
      sourceTaskId: null,
      sourceAgentId: null,
    });

    const filtered = filterEvolutionHistoryItems(
      [makeItem("exact", exactBoundary), makeItem("before", oneMsBefore)],
      { timeRange: "24h", nowMs: fixedNow },
    );
    expect(filtered.map((entry) => entry.proposalId)).toEqual(["exact"]);

    const win7d = resolveHistoryTimeRangeWindow("7d", "", "", fixedNow);
    expect(win7d.from).toBe(new Date(fixedNow - 7 * 24 * 3600 * 1000).toISOString());
    const win30d = resolveHistoryTimeRangeWindow("30d", "", "", fixedNow);
    expect(win30d.from).toBe(new Date(fixedNow - 30 * 24 * 3600 * 1000).toISOString());
  });
});
