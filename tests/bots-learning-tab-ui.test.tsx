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

import { BotInboxSheet } from "../client/bot-inbox-sheet.js";
import { BotLearningTab } from "../client/bot-learning-tab.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import enMessages from "../client/locales/en.json";
import zhCNMessages from "../client/locales/zh-CN.json";
import { resetSidebarPreferencesForTests, setDefaultMemberId } from "../client/web.js";
import {
  capturePlatformAndWindow,
  collectNativeViolations,
  collectTextContent,
  restorePlatformAndWindow,
  SAMPLE_BOT_SUMMARY,
  setPlatformOs,
  TEST_BOT_THEME as TEST_THEME,
} from "./helpers/rnw-test-utils.js";

const PLATFORM_WINDOW_SNAPSHOT = capturePlatformAndWindow();

function findDirectByTestId(root: ReactTestInstance, testID: string): ReactTestInstance[] {
  return root.findAll((n) => n.props?.testID === testID && n.parent?.props?.testID !== testID);
}

describe("BotLearningTab & BotInboxSheet learning navigation", () => {
  afterEach(() => {
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    toastMocks.show.mockClear();
    toastMocks.error.mockClear();
    vi.restoreAllMocks();
  });

  it("merges pending proposals across hosts, groups by bot with risk order, gates non-knowledge accept behind diff expand, and batches knowledge only", async () => {
    setPlatformOs("ios");
    setDefaultMemberId("jerry");

    const resolveCalls: Array<Record<string, unknown>> = [];
    const batchCalls: Array<Record<string, unknown>> = [];

    const regM4 = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (workspaceId) => ({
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
      listPendingBotEvolutions: async () => ({
        hostId: "m4",
        items: [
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
          },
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
          },
          {
            proposalId: "p_know_2",
            botId: "alpha",
            botName: "Alpha Bot",
            target: "knowledge",
            skillId: null,
            targetPath: "knowledge/paths.md",
            relPath: "knowledge/paths.md",
            title: "Document Paths",
            rationale: "Stable fact",
            createdAt: "2026-12-21T02:00:00.000Z",
            riskTier: "low",
            currentMarkdown: "/old",
            proposedMarkdown: "/new",
            canEdit: true,
          },
          {
            proposalId: "p_skill",
            botId: "alpha",
            botName: "Alpha Bot",
            target: "private_skill",
            skillId: "triage",
            targetPath: "SKILL.md",
            relPath: "skills/triage/SKILL.md",
            title: "Update Triage Skill",
            rationale: "Add step 3",
            createdAt: "2026-12-21T02:30:00.000Z",
            riskTier: "medium",
            currentMarkdown: "step 1",
            proposedMarkdown: "step 1\nstep 2",
            canEdit: true,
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
            target: "soul",
            skillId: null,
            title: "x",
            rationale: "x",
            proposedMarkdown: "x",
            status: input.decision === "accept" ? "accepted" : "rejected",
            decisionNote: null,
            decidedByMemberId: input.actorMemberId,
            createdAt: "2026-12-21T03:00:00.000Z",
            decidedAt: "2026-12-21T04:00:00.000Z",
          },
          proposals: [],
        };
      },
      batchAcceptBotEvolutions: async (input) => {
        batchCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          accepted: input.proposalIds.map((proposalId) => ({
            proposalId,
            botId: input.botId,
            target: "knowledge" as const,
            skillId: null,
            title: "k",
            rationale: "r",
            proposedMarkdown: "m",
            status: "accepted" as const,
            decisionNote: null,
            decidedByMemberId: input.actorMemberId,
            createdAt: "2026-12-21T02:00:00.000Z",
            decidedAt: "2026-12-21T04:00:00.000Z",
          })),
          proposals: [],
        };
      },
    });

    const regDev = registerTeamCollabHost({
      hostId: "ez-dev1",
      assignWorkspace: async (workspaceId) => ({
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
      listPendingBotEvolutions: async () => ({
        hostId: "ez-dev1",
        items: [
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
          },
        ],
      }),
    });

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

      // Top badge shows cross-host total (4 + 1 = 5)
      const badge = findDirectByTestId(renderer!.root, "bot-learning-pending-badge")[0]!;
      expect(collectTextContent(badge).join("")).toBe("5");

      // Within alpha group, items render in risk ascending order: knowledge -> private_skill -> soul
      const alphaGroup = findDirectByTestId(renderer!.root, "bot-learning-group-alpha")[0]!;
      const alphaText = collectTextContent(alphaGroup).join(" ");
      expect(alphaText.indexOf("Document Paths")).toBeLessThan(
        alphaText.indexOf("Update Triage Skill"),
      );
      expect(alphaText.indexOf("Update Triage Skill")).toBeLessThan(
        alphaText.indexOf("Tighten Alpha Soul"),
      );

      // Only editable knowledge group shows batch accept; readonly group has no batch or single action buttons
      const batchBtn = findDirectByTestId(renderer!.root, "bot-learning-batch-accept-alpha")[0];
      expect(batchBtn).toBeDefined();
      expect(
        findDirectByTestId(renderer!.root, "bot-learning-batch-accept-readonly-bot"),
      ).toHaveLength(0);
      expect(findDirectByTestId(renderer!.root, "evolution-accept-p_ro")).toHaveLength(0);
      expect(findDirectByTestId(renderer!.root, "evolution-reject-p_ro")).toHaveLength(0);

      await act(async () => {
        await batchBtn!.props.onPress();
      });
      expect(batchCalls).toEqual([
        {
          botId: "alpha",
          proposalIds: ["p_know_2", "p_know_1"],
          actorMemberId: "jerry",
        },
      ]);

      // High-risk soul item: Accept disabled before diff expand; pressing does not call resolve
      const soulAcceptBefore = findDirectByTestId(renderer!.root, "evolution-accept-p_soul")[0]!;
      expect(soulAcceptBefore.props.disabled).toBe(true);
      await act(async () => {
        soulAcceptBefore.props.onPress();
      });
      expect(resolveCalls).toHaveLength(0);

      // Medium-risk skill item also requires diff expand before accept, while Reject stays enabled
      const skillAcceptBefore = findDirectByTestId(renderer!.root, "evolution-accept-p_skill")[0]!;
      const skillRejectBefore = findDirectByTestId(renderer!.root, "evolution-reject-p_skill")[0]!;
      expect(skillAcceptBefore.props.disabled).toBe(true);
      expect(skillRejectBefore.props.disabled).toBe(false);

      // Expand diff on soul -> renders diff body and enables Accept
      const soulToggle = findDirectByTestId(renderer!.root, "evolution-diff-toggle-p_soul")[0]!;
      await act(async () => {
        soulToggle.props.onPress();
      });
      const diffBody = findDirectByTestId(renderer!.root, "evolution-diff-body-p_soul")[0]!;
      const diffText = collectTextContent(diffBody).join("\n");
      expect(diffText).toContain("- # Old Soul");
      expect(diffText).toContain("+ # New Soul");

      const soulAcceptAfter = findDirectByTestId(renderer!.root, "evolution-accept-p_soul")[0]!;
      expect(soulAcceptAfter.props.disabled).toBe(false);
      await act(async () => {
        await soulAcceptAfter.props.onPress();
      });
      expect(resolveCalls).toEqual([
        {
          botId: "alpha",
          proposalId: "p_soul",
          actorMemberId: "jerry",
          decision: "accept",
        },
      ]);

      // Low-risk knowledge item allows accept without forcing diff expand
      const knowAccept = findDirectByTestId(renderer!.root, "evolution-accept-p_know_1")[0]!;
      expect(knowAccept.props.disabled).toBe(false);
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      regM4.dispose();
      regDev.dispose();
    }
  });

  it("renders empty state with 23:00 schedule copy and wires BotInboxSheet 'View all' jump", async () => {
    setPlatformOs("android");
    setDefaultMemberId("jerry");

    expect(zhCNMessages.bots.learningEmptySubtitle).toContain("下次定时学习 23:00");
    expect(enMessages.bots.learningEmptySubtitle).toContain("23:00");

    const openLearningSpy = vi.fn();
    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (workspaceId) => ({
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
      openBotLearning: openLearningSpy,
      listBots: async () => ({ hostId: "m4", bots: [SAMPLE_BOT_SUMMARY] }),
      listPendingBotEvolutions: async () => ({ hostId: "m4", items: [] }),
      getBotInbox: async () => ({
        hostId: "m4",
        needsInput: [],
        pendingEvolution: [
          {
            proposalId: "prop_ev_1",
            botId: SAMPLE_BOT_SUMMARY.bot.id,
            botName: SAMPLE_BOT_SUMMARY.bot.name,
            target: "knowledge",
            skillId: null,
            targetPath: "knowledge/a.md",
            title: "Add fact",
            createdAt: "2026-12-21T01:00:00.000Z",
          },
        ],
        activities: [],
      }),
    });

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotLearningTab
            theme={TEST_THEME}
            host={{ id: "m4", label: "m4" }}
            layout={{ compact: true, platform: "android" }}
            params={{}}
          />,
        );
        await new Promise((r) => setTimeout(r, 25));
      });
      expect(collectNativeViolations(renderer!.root)).toEqual([]);
      expect(findDirectByTestId(renderer!.root, "bot-learning-empty")).toHaveLength(1);
      expect(collectTextContent(renderer!.root).join(" ")).toContain("bots.learningEmptySubtitle");
      await act(async () => renderer!.unmount());
      renderer = null;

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

      const viewAllBtn = findDirectByTestId(renderer!.root, "bot-inbox-evolution-view-all")[0]!;
      expect(viewAllBtn).toBeDefined();
      await act(async () => {
        viewAllBtn.props.onPress();
      });
      expect(onOpenChangeSpy).toHaveBeenCalledWith(false);
      expect(openLearningSpy).toHaveBeenCalledWith({ actorMemberId: "jerry" });
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      reg.dispose();
    }
  });

  it("deduplicates same-tick double trigger on batch knowledge accept via ref lock", async () => {
    setPlatformOs("ios");
    setDefaultMemberId("jerry");

    let resolveBatch!: () => void;
    const batchCalls: string[][] = [];

    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (workspaceId) => ({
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
      listPendingBotEvolutions: async () => ({
        hostId: "m4",
        items: [
          {
            proposalId: "p_lock_1",
            botId: "alpha",
            botName: "Alpha Bot",
            target: "knowledge",
            skillId: null,
            targetPath: "knowledge/a.md",
            relPath: "knowledge/a.md",
            title: "Fact A",
            rationale: "R1",
            createdAt: "2026-12-21T01:00:00.000Z",
            riskTier: "low",
            currentMarkdown: "",
            proposedMarkdown: "a",
            canEdit: true,
          },
          {
            proposalId: "p_lock_2",
            botId: "alpha",
            botName: "Alpha Bot",
            target: "knowledge",
            skillId: null,
            targetPath: "knowledge/b.md",
            relPath: "knowledge/b.md",
            title: "Fact B",
            rationale: "R2",
            createdAt: "2026-12-21T02:00:00.000Z",
            riskTier: "low",
            currentMarkdown: "",
            proposedMarkdown: "b",
            canEdit: true,
          },
        ],
      }),
      batchAcceptBotEvolutions: async (input) => {
        batchCalls.push([...input.proposalIds]);
        if (batchCalls.length === 1) {
          await new Promise<void>((resolve) => {
            resolveBatch = resolve;
          });
        }
        return {
          ok: true,
          accepted: [],
          proposals: [],
        };
      },
    });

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
        await new Promise((r) => setTimeout(r, 25));
      });

      const batchBtn = findDirectByTestId(renderer!.root, "bot-learning-batch-accept-alpha")[0]!;
      let firstRun!: Promise<void>;
      let secondRun!: Promise<void>;
      await act(async () => {
        firstRun = batchBtn.props.onPress();
        secondRun = batchBtn.props.onPress();
      });
      expect(batchCalls).toHaveLength(1);
      expect(batchCalls[0]).toEqual(["p_lock_2", "p_lock_1"]);

      await act(async () => {
        resolveBatch();
        await Promise.all([firstRun, secondRun]);
      });

      const batchBtnAfter = findDirectByTestId(
        renderer!.root,
        "bot-learning-batch-accept-alpha",
      )[0]!;
      await act(async () => {
        await batchBtnAfter.props.onPress();
      });
      expect(batchCalls).toHaveLength(2);
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      reg.dispose();
    }
  });
});
