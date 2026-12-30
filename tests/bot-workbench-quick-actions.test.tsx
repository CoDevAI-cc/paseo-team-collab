import { readFileSync } from "node:fs";
import path from "node:path";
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

const hostsOverrideBox = vi.hoisted(() => ({
  current: null as ReadonlyArray<{ serverId: string; label: string }> | null,
}));

vi.mock("@getpaseo/plugin/client", async () => {
  const utils = await import("./helpers/rnw-test-utils.js");
  return utils.createBotUiClientMock({ hostModuleBox, hostsOverrideBox });
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  const utils = await import("./helpers/rnw-test-utils.js");
  return utils.createBotUiComponentsMock(ReactMod, RnMod, toastMocks);
});

import {
  BotWorkbenchQuickActions,
  mergeQuickActionsForBar,
  QUICK_PROMPT_TEMPLATES,
} from "../client/bot-workbench-quick-actions.js";
import { BotWorkbenchScreen } from "../client/bot-workbench-screen.js";
import {
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
  type TeamCollabHostEntry,
} from "../client/host-registry.js";
import { resetSidebarPreferencesForTests } from "../client/web.js";
import type {
  BotRuntimeSummary,
  BotSkillSummary,
  BotThreadSummary,
  TeamCollabBotsBrainReadOutput,
} from "../shared/contracts.js";
import {
  capturePlatformAndWindow,
  collectNativeViolations,
  collectTextContent,
  restorePlatformAndWindow,
  SAMPLE_BOT_SUMMARY,
  setPlatformOs,
  TEST_BOT_THEME,
} from "./helpers/rnw-test-utils.js";

const PLATFORM_WINDOW_SNAPSHOT = capturePlatformAndWindow();

const SAMPLE_SKILLS: BotSkillSummary[] = [
  {
    id: "host-release-gate",
    name: "Release Gate",
    description: "Verify CI before release",
    source: "host",
    filePath: "~/.agents/skills/host-release-gate/SKILL.md",
    enabled: true,
  },
  {
    id: "priv-handoff",
    name: "Shift Handoff",
    description: "Compile blocked PRs",
    whenToUse: "During shift changes",
    source: "private",
    filePath: "bots/demo/skills/priv-handoff/SKILL.md",
    enabled: true,
    referenceFiles: ["references/checklist.md"],
    scriptFiles: ["scripts/check.sh"],
  },
  {
    id: "builtin-tasks",
    name: "Task Ledger",
    description: "Manage task state",
    source: "builtin",
    filePath: "builtin://builtin-tasks/SKILL.md",
    enabled: false,
    builtinDisabled: true,
  },
];

const SECOND_BOT_SUMMARY: BotRuntimeSummary = {
  ...SAMPLE_BOT_SUMMARY,
  bot: {
    ...SAMPLE_BOT_SUMMARY.bot,
    id: "qa-sentinel",
    name: "QA Sentinel",
    description: "Checks regression suites",
    scope: "team",
  },
};

function makeBot(
  scope: "personal" | "team",
  id = scope === "personal" ? "personal-bot" : "team-bot",
): BotRuntimeSummary["bot"] {
  return {
    ...SAMPLE_BOT_SUMMARY.bot,
    id,
    name: scope === "personal" ? "My Assistant" : "Team Ops",
    scope,
  };
}

function makeHostEntry(overrides: Partial<TeamCollabHostEntry> = {}): TeamCollabHostEntry {
  return {
    hostId: "m4",
    latestSnapshot: null,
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
    sendBotMessage: async () => ({
      ok: true,
      threadId: "thr-1",
      agentId: "ag-1",
    }),
    listBots: async () => ({
      hostId: "m4",
      bots: [{ ...SAMPLE_BOT_SUMMARY, bot: makeBot("team") }, SECOND_BOT_SUMMARY],
    }),
    readBotSkillFile: async (input) => ({
      found: true,
      skillId: input.skillId,
      relPath: input.relPath ?? "SKILL.md",
      content: `# ${input.skillId}\nDetails for ${input.skillId}`,
      referenceFiles: ["references/checklist.md"],
      scriptFiles: ["scripts/check.sh"],
      source: input.preferSource ?? "private",
    }),
    ...overrides,
  };
}

function makeBrain(
  summary: BotRuntimeSummary,
  archivedThreads: BotThreadSummary[] = [],
): TeamCollabBotsBrainReadOutput {
  return {
    hostId: "m4",
    bot: summary.bot,
    canEdit: true,
    soulMarkdown: "# Soul",
    coreMemoryMarkdown: "# Memory",
    coreMemoryBytes: 8,
    memoryDocs: [],
    mcpTemplates: [],
    configuredSecretKeys: [],
    threads: summary.threads,
    archivedThreads,
    evolutionProposals: [],
    skills: SAMPLE_SKILLS,
    guardrailStatus: {
      dailySpentUsd: 0,
      dailyBudgetUsd: 5,
      autoRunsLastHour: 0,
      maxAutoRunsPerHour: 10,
      pausedByGuardrail: false,
      pauseReason: null,
    },
    recentRuns: [],
  };
}

async function flushMicrotasks(turns = 4): Promise<void> {
  await act(async () => {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
    }
  });
}

function findByTestId(root: ReactTestInstance, testId: string): ReactTestInstance {
  const first = root.findAll((node) => node.props?.testID === testId)[0];
  if (!first) {
    throw new Error(`Could not find testID="${testId}"`);
  }
  return first;
}

function hasTestId(root: ReactTestInstance, testId: string): boolean {
  return root.findAll((node) => node.props?.testID === testId).length > 0;
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("BotWorkbenchQuickActions", () => {
  afterEach(() => {
    hostsOverrideBox.current = null;
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
    resetTeamCollabHostRegistry();
    previewHost.resetPreviewHostState();
    resetSidebarPreferencesForTests();
    vi.clearAllMocks();
  });

  it("team scope prefills templates, skills, and delegate prompts without sending", async () => {
    const onPrefillDraft = vi.fn();
    const onConfirmSend = vi.fn(async () => true);
    const onSwitchBot = vi.fn(() => true);
    const readSkillCalls: Array<Record<string, unknown>> = [];
    const hostEntry = makeHostEntry({
      readBotSkillFile: async (input) => {
        readSkillCalls.push(input as unknown as Record<string, unknown>);
        return {
          found: true,
          skillId: input.skillId,
          relPath: input.relPath ?? "SKILL.md",
          content: "# Release Gate\nCheck CI first.",
          referenceFiles: ["references/a.md"],
          scriptFiles: ["scripts/b.sh"],
          source: "private",
        };
      },
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotWorkbenchQuickActions
          theme={TEST_BOT_THEME}
          bot={makeBot("team")}
          hostId="m4"
          hostEntry={hostEntry}
          actorMemberId="alice"
          skills={SAMPLE_SKILLS}
          sending={false}
          onPrefillDraft={onPrefillDraft}
          onConfirmSend={onConfirmSend}
          onSwitchBot={onSwitchBot}
        />,
      );
    });

    expect(QUICK_PROMPT_TEMPLATES.map((tpl) => tpl.id)).toEqual([
      "progress",
      "readonly_check",
      "plan_review",
    ]);

    // Template click in team scope prefills draft only
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-template-progress").props.onPress();
    });
    expect(onPrefillDraft).toHaveBeenCalledTimes(1);
    expect(onConfirmSend).not.toHaveBeenCalled();
    expect(hasTestId(renderer.root, "bot-quick-confirm-modal")).toBe(false);

    // Skill quick-pick: host skill omits preferSource
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-skills").props.onPress();
    });
    expect(hasTestId(renderer.root, "bot-quick-skills-modal")).toBe(true);
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-skill-row-host-release-gate").props.onPress();
    });
    await flushMicrotasks();
    expect(readSkillCalls[0]).toMatchObject({
      botId: "team-bot",
      skillId: "host-release-gate",
      relPath: "SKILL.md",
      actorMemberId: "alice",
    });
    expect("preferSource" in (readSkillCalls[0] ?? {})).toBe(false);
    expect(
      collectTextContent(findByTestId(renderer.root, "bot-quick-skill-preview-content")).join(" "),
    ).toContain("Check CI first.");

    await act(async () => {
      findByTestId(renderer.root, "bot-quick-skill-preview-apply").props.onPress();
    });
    expect(onPrefillDraft).toHaveBeenCalledTimes(2);
    expect(onConfirmSend).not.toHaveBeenCalled();
    expect(hasTestId(renderer.root, "bot-quick-skills-modal")).toBe(false);

    // Bots modal: switch calls onSwitchBot directly, delegate prefills draft
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-bots").props.onPress();
    });
    await flushMicrotasks();
    expect(hasTestId(renderer.root, "bot-quick-bots-modal")).toBe(true);
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-bot-switch-qa-sentinel").props.onPress();
    });
    expect(onSwitchBot).toHaveBeenCalledWith({
      hostId: "m4",
      botId: "qa-sentinel",
      botName: "QA Sentinel",
    });

    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-bots").props.onPress();
    });
    await flushMicrotasks();
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-bot-delegate-qa-sentinel").props.onPress();
    });
    expect(onPrefillDraft).toHaveBeenCalledTimes(3);
    expect(onConfirmSend).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it("personal scope gates templates, skills, and delegate actions behind confirm modal with duplicate-submit guard", async () => {
    const sendDeferred = createDeferred<boolean>();
    const onPrefillDraft = vi.fn();
    const onConfirmSend = vi.fn(() => sendDeferred.promise);
    const onSwitchBot = vi.fn(() => true);
    const hostEntry = makeHostEntry({
      listBots: async () => ({
        hostId: "m4",
        bots: [{ ...SAMPLE_BOT_SUMMARY, bot: makeBot("personal") }, SECOND_BOT_SUMMARY],
      }),
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotWorkbenchQuickActions
          theme={TEST_BOT_THEME}
          bot={makeBot("personal")}
          hostId="m4"
          hostEntry={hostEntry}
          actorMemberId="alice"
          skills={SAMPLE_SKILLS}
          sending={false}
          onPrefillDraft={onPrefillDraft}
          onConfirmSend={onConfirmSend}
          onSwitchBot={onSwitchBot}
        />,
      );
    });

    // Template opens confirm modal and never sends directly
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-template-readonly_check").props.onPress();
    });
    expect(onConfirmSend).not.toHaveBeenCalled();
    expect(onPrefillDraft).not.toHaveBeenCalled();
    expect(hasTestId(renderer.root, "bot-quick-confirm-modal")).toBe(true);
    expect(
      collectTextContent(findByTestId(renderer.root, "bot-quick-confirm-target")).join(" "),
    ).toContain("bots.quickActionsConfirmTarget");

    // Editing and canceling sends nothing
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-confirm-input").props.onChangeText(
        "Edited check prompt",
      );
    });
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-confirm-cancel").props.onPress();
    });
    expect(hasTestId(renderer.root, "bot-quick-confirm-modal")).toBe(false);
    expect(onConfirmSend).not.toHaveBeenCalled();

    // Skill preview routes to confirm modal instead of sending directly
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-skills").props.onPress();
    });
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-skill-row-priv-handoff").props.onPress();
    });
    await flushMicrotasks();
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-skill-preview-apply").props.onPress();
    });
    expect(onConfirmSend).not.toHaveBeenCalled();
    expect(hasTestId(renderer.root, "bot-quick-confirm-modal")).toBe(true);

    // Double-tap submit only calls onConfirmSend once
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-confirm-input").props.onChangeText(
        "Confirmed skill prompt",
      );
    });
    await act(async () => {
      const submit = findByTestId(renderer.root, "bot-quick-confirm-submit");
      submit.props.onPress();
      submit.props.onPress();
    });
    expect(onConfirmSend).toHaveBeenCalledTimes(1);
    expect(onConfirmSend).toHaveBeenCalledWith("Confirmed skill prompt");

    // Failed send preserves modal and edited draft
    await act(async () => {
      sendDeferred.resolve(false);
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(hasTestId(renderer.root, "bot-quick-confirm-modal")).toBe(true);
    expect(findByTestId(renderer.root, "bot-quick-confirm-input").props.value).toBe(
      "Confirmed skill prompt",
    );

    // Bots modal switch still switches directly; delegate opens confirm modal
    onConfirmSend.mockReset();
    onConfirmSend.mockResolvedValueOnce(true);
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-confirm-cancel").props.onPress();
      findByTestId(renderer.root, "bot-quick-action-bots").props.onPress();
    });
    await flushMicrotasks();
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-bot-switch-qa-sentinel").props.onPress();
    });
    expect(onSwitchBot).toHaveBeenCalledTimes(1);

    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-bots").props.onPress();
    });
    await flushMicrotasks();
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-bot-delegate-qa-sentinel").props.onPress();
    });
    expect(onConfirmSend).not.toHaveBeenCalled();
    expect(hasTestId(renderer.root, "bot-quick-confirm-modal")).toBe(true);
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-confirm-submit").props.onPress();
    });
    await flushMicrotasks();
    expect(onConfirmSend).toHaveBeenCalledTimes(1);
    expect(hasTestId(renderer.root, "bot-quick-confirm-modal")).toBe(false);

    renderer.unmount();
  });

  it("handles skill/bot loading, empty, error, retry, disabled states, and stale preview responses", async () => {
    const firstSkillDef = createDeferred<{
      found: boolean;
      skillId: string;
      relPath: string;
      content: string;
      referenceFiles: string[];
      scriptFiles: string[];
      source: "private";
    }>();
    const secondSkillDef = createDeferred<{
      found: boolean;
      skillId: string;
      relPath: string;
      content: string;
      referenceFiles: string[];
      scriptFiles: string[];
      source: "builtin";
    }>();

    let callIdx = 0;
    const readBotSkillFile = vi.fn(async (input) => {
      callIdx += 1;
      if (callIdx === 1) return firstSkillDef.promise;
      if (callIdx === 2) return secondSkillDef.promise;
      if (callIdx === 3) {
        return {
          found: false,
          skillId: input.skillId,
          relPath: "SKILL.md",
          content: "",
          referenceFiles: [],
          scriptFiles: [],
          disabled: true,
        };
      }
      if (callIdx === 4) {
        throw new Error("disk error");
      }
      return {
        found: true,
        skillId: input.skillId,
        relPath: "SKILL.md",
        content: "",
        referenceFiles: [],
        scriptFiles: [],
        source: "private" as const,
      };
    });

    const listBots = vi
      .fn<NonNullable<TeamCollabHostEntry["listBots"]>>()
      .mockRejectedValueOnce(new Error("rpc timeout"))
      .mockResolvedValueOnce({ hostId: "m4", bots: [] });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotWorkbenchQuickActions
          theme={TEST_BOT_THEME}
          bot={makeBot("team")}
          hostId="m4"
          hostEntry={makeHostEntry({ readBotSkillFile, listBots })}
          actorMemberId="alice"
          skills={SAMPLE_SKILLS}
          sending={false}
          onPrefillDraft={vi.fn()}
          onConfirmSend={vi.fn(async () => true)}
          onSwitchBot={vi.fn(() => true)}
        />,
      );
    });

    // Empty search match
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-skills").props.onPress();
    });
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-skills-search").props.onChangeText("does-not-exist");
    });
    expect(hasTestId(renderer.root, "bot-quick-skill-row-priv-handoff")).toBe(false);
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-skills-search").props.onChangeText("");
    });

    // Stale preview response guard: open A, go back, open B, resolve B then late A
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-skill-row-priv-handoff").props.onPress();
    });
    expect(hasTestId(renderer.root, "loading")).toBe(true);
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-skill-preview-back").props.onPress();
    });
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-skill-row-builtin-tasks").props.onPress();
    });
    await act(async () => {
      secondSkillDef.resolve({
        found: true,
        skillId: "builtin-tasks",
        relPath: "SKILL.md",
        content: "FRESH BUILTIN CONTENT",
        referenceFiles: [],
        scriptFiles: [],
        source: "builtin",
      });
      await Promise.resolve();
    });
    await flushMicrotasks();
    await act(async () => {
      firstSkillDef.resolve({
        found: true,
        skillId: "priv-handoff",
        relPath: "SKILL.md",
        content: "STALE PRIVATE CONTENT",
        referenceFiles: [],
        scriptFiles: [],
        source: "private",
      });
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(
      collectTextContent(findByTestId(renderer.root, "bot-quick-skill-preview-content")).join(" "),
    ).toBe("FRESH BUILTIN CONTENT");

    // Disabled response, error + retry -> empty content
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-skill-preview-back").props.onPress();
    });
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-skill-row-builtin-tasks").props.onPress();
    });
    await flushMicrotasks();
    expect(hasTestId(renderer.root, "bot-quick-skill-preview-retry")).toBe(true);

    await act(async () => {
      findByTestId(renderer.root, "bot-quick-skill-preview-retry").props.onPress();
    });
    await flushMicrotasks();
    expect(
      collectTextContent(findByTestId(renderer.root, "bot-quick-skills-modal")).join(" "),
    ).toContain("disk error");

    await act(async () => {
      findByTestId(renderer.root, "bot-quick-skill-preview-retry").props.onPress();
    });
    await flushMicrotasks();
    expect(hasTestId(renderer.root, "bot-quick-skill-preview-content")).toBe(false);

    // Bots modal error -> retry -> empty
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-bots").props.onPress();
    });
    await flushMicrotasks();
    expect(
      collectTextContent(findByTestId(renderer.root, "bot-quick-bots-modal")).join(" "),
    ).toContain("rpc timeout");
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-bots-retry").props.onPress();
    });
    await flushMicrotasks();
    expect(listBots).toHaveBeenCalledTimes(2);

    renderer.unmount();

    // Empty skills list
    let emptyRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      emptyRenderer = TestRenderer.create(
        <BotWorkbenchQuickActions
          theme={TEST_BOT_THEME}
          bot={makeBot("team")}
          hostId="m4"
          hostEntry={makeHostEntry({ readBotSkillFile: undefined, listBots: undefined })}
          actorMemberId="alice"
          skills={[]}
          sending={false}
          onPrefillDraft={vi.fn()}
          onConfirmSend={vi.fn(async () => true)}
          onSwitchBot={vi.fn(() => true)}
        />,
      );
    });
    await act(async () => {
      findByTestId(emptyRenderer.root, "bot-quick-action-skills").props.onPress();
    });
    expect(hasTestId(emptyRenderer.root, "bot-quick-skills-search")).toBe(false);
    emptyRenderer.unmount();
  });

  it("resets open modals when switching bots and stays native-safe on iOS", async () => {
    setPlatformOs("ios");
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotWorkbenchQuickActions
          theme={TEST_BOT_THEME}
          bot={makeBot("personal", "bot-a")}
          hostId="m4"
          hostEntry={makeHostEntry()}
          actorMemberId="alice"
          skills={SAMPLE_SKILLS}
          sending={false}
          onPrefillDraft={vi.fn()}
          onConfirmSend={vi.fn(async () => true)}
          onSwitchBot={vi.fn(() => true)}
        />,
      );
    });
    expect(collectNativeViolations(renderer.root)).toEqual([]);

    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-template-plan_review").props.onPress();
    });
    expect(hasTestId(renderer.root, "bot-quick-confirm-modal")).toBe(true);

    await act(async () => {
      renderer.update(
        <BotWorkbenchQuickActions
          theme={TEST_BOT_THEME}
          bot={makeBot("team", "bot-b")}
          hostId="m4"
          hostEntry={makeHostEntry()}
          actorMemberId="alice"
          skills={SAMPLE_SKILLS}
          sending={false}
          onPrefillDraft={vi.fn()}
          onConfirmSend={vi.fn(async () => true)}
          onSwitchBot={vi.fn(() => true)}
        />,
      );
    });
    expect(hasTestId(renderer.root, "bot-quick-confirm-modal")).toBe(false);
    renderer.unmount();
  });

  it("renders disabled skill rows with 0.6 opacity and tail truncation, and keeps new-bot confirm guard isolated", async () => {
    const botASend = createDeferred<boolean>();
    const botBSend = createDeferred<boolean>();
    const onConfirmSendA = vi.fn(() => botASend.promise);
    const onConfirmSendB = vi.fn(() => botBSend.promise);

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotWorkbenchQuickActions
          theme={TEST_BOT_THEME}
          bot={makeBot("personal", "bot-a")}
          hostId="m4"
          hostEntry={makeHostEntry()}
          actorMemberId="alice"
          skills={SAMPLE_SKILLS}
          sending={false}
          onPrefillDraft={vi.fn()}
          onConfirmSend={onConfirmSendA}
          onSwitchBot={vi.fn(() => true)}
        />,
      );
    });

    // Disabled skill row styling check
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-skills").props.onPress();
    });
    const disabledRow = findByTestId(renderer.root, "bot-quick-skill-row-builtin-tasks");
    const flatRowStyle = Object.assign(
      {},
      ...(Array.isArray(disabledRow.props.style)
        ? disabledRow.props.style
        : [disabledRow.props.style]),
    );
    expect(flatRowStyle.opacity).toBe(0.6);
    const truncatedTexts = disabledRow.findAll(
      (node) => node.props?.numberOfLines === 1 && node.props?.ellipsizeMode === "tail",
    );
    expect(truncatedTexts.length).toBeGreaterThanOrEqual(2);

    // Cross-bot confirm guard isolation: bot A in-flight resolves AFTER bot B starts sending
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-template-progress").props.onPress();
    });
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-confirm-submit").props.onPress();
    });
    expect(onConfirmSendA).toHaveBeenCalledTimes(1);

    await act(async () => {
      renderer.update(
        <BotWorkbenchQuickActions
          theme={TEST_BOT_THEME}
          bot={makeBot("personal", "bot-b")}
          hostId="m4"
          hostEntry={makeHostEntry()}
          actorMemberId="alice"
          skills={SAMPLE_SKILLS}
          sending={false}
          onPrefillDraft={vi.fn()}
          onConfirmSend={onConfirmSendB}
          onSwitchBot={vi.fn(() => true)}
        />,
      );
    });
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-template-plan_review").props.onPress();
    });
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-confirm-submit").props.onPress();
    });
    expect(onConfirmSendB).toHaveBeenCalledTimes(1);

    // Late bot A settlement must NOT release bot B's in-flight guard
    await act(async () => {
      botASend.resolve(true);
      await Promise.resolve();
    });
    await flushMicrotasks();
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-confirm-submit").props.onPress();
    });
    expect(onConfirmSendB).toHaveBeenCalledTimes(1);

    await act(async () => {
      botBSend.resolve(true);
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(hasTestId(renderer.root, "bot-quick-confirm-modal")).toBe(false);
    renderer.unmount();
  });

  it("mounts quick actions in BotWorkbenchScreen for active personal/team threads and hides on archived read-only threads", async () => {
    const activeThread: BotThreadSummary = {
      ...SAMPLE_BOT_SUMMARY.threads[0]!,
      threadId: "thr-active",
      botId: "bot-wb",
      agentId: "ag-active",
      title: "Active Thread",
      isPrimary: true,
    };
    const archivedThread: BotThreadSummary = {
      ...activeThread,
      threadId: "thr-archived",
      agentId: "ag-archived",
      title: "Archived Thread",
      isPrimary: false,
      archivedAt: "2026-12-20T00:00:00.000Z",
      archivedReason: "user",
    };

    const renderWorkbench = async (scope: "personal" | "team", threadId?: string) => {
      resetTeamCollabHostRegistry();
      const summary: BotRuntimeSummary = {
        ...SAMPLE_BOT_SUMMARY,
        bot: {
          ...SAMPLE_BOT_SUMMARY.bot,
          id: "bot-wb",
          name: scope === "personal" ? "Personal WB" : "Team WB",
          scope,
          primaryAgentId: activeThread.agentId,
        },
        threads: [activeThread],
      };
      registerTeamCollabHost({
        ...makeHostEntry(),
        getBot: async () => ({ found: true, summary }),
        readBotBrain: async () => makeBrain(summary, [archivedThread]),
        listBotTasks: async () => ({
          hostId: "m4",
          tasks: [],
          counts: {
            total: 0,
            active: 0,
            pending: 0,
            inProgress: 0,
            waiting: 0,
            blocked: 0,
            done: 0,
            cancelled: 0,
            driftAlert: 0,
            pendingConfirm: 0,
            waitingPermission: 0,
          },
          nextCursor: null,
        }),
      });
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <BotWorkbenchScreen
            theme={TEST_BOT_THEME}
            host={{ id: "m4", label: "M4" }}
            layout={{ compact: false, platform: "web" }}
            params={{
              hostId: "m4",
              botId: "bot-wb",
              actorMemberId: "alice",
              ...(threadId ? { threadId } : {}),
            }}
          />,
        );
      });
      await flushMicrotasks(8);
      return renderer;
    };

    const personalRenderer = await renderWorkbench("personal");
    expect(hasTestId(personalRenderer.root, "bot-workbench-quick-actions")).toBe(true);
    personalRenderer.unmount();

    const teamRenderer = await renderWorkbench("team");
    expect(hasTestId(teamRenderer.root, "bot-workbench-quick-actions")).toBe(true);
    teamRenderer.unmount();

    const archivedRenderer = await renderWorkbench("team", "thr-archived");
    expect(hasTestId(archivedRenderer.root, "bot-workbench-quick-actions")).toBe(false);
    archivedRenderer.unmount();
  });

  it("merges custom quickActions before built-ins, deduplicates by id, and enforces scope routing", async () => {
    const merged = mergeQuickActionsForBar([
      { id: "release-check", label: "Release", prompt: "Check release", kind: "prompt" },
      { id: "progress", label: "My Progress", prompt: "Custom progress prompt", kind: "prompt" },
      { id: "progress", label: "Duplicate", prompt: "Ignored duplicate", kind: "prompt" },
    ]);
    expect(merged.map((item) => `${item.source}:${item.id}`)).toEqual([
      "custom:release-check",
      "custom:progress",
      "builtin:readonly_check",
      "builtin:plan_review",
    ]);

    const onPrefillDraft = vi.fn();
    const onConfirmSend = vi.fn(async () => true);
    const onManageQuickActions = vi.fn();
    const customActions = [
      { id: "release-check", label: "Release", prompt: "Check release", kind: "prompt" as const },
      { id: "progress", label: "My Progress", prompt: "Custom progress", kind: "prompt" as const },
    ];

    // Team scope: prefill draft, never auto-send.
    let teamRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      teamRenderer = TestRenderer.create(
        <BotWorkbenchQuickActions
          theme={TEST_BOT_THEME}
          bot={{ ...makeBot("team"), quickActions: customActions }}
          hostId="m4"
          hostEntry={makeHostEntry()}
          actorMemberId="alice"
          skills={SAMPLE_SKILLS}
          sending={false}
          onPrefillDraft={onPrefillDraft}
          onConfirmSend={onConfirmSend}
          onSwitchBot={vi.fn(() => true)}
          onManageQuickActions={onManageQuickActions}
        />,
      );
    });
    expect(hasTestId(teamRenderer.root, "bot-quick-action-custom-release-check")).toBe(true);
    expect(hasTestId(teamRenderer.root, "bot-quick-action-custom-progress")).toBe(true);
    expect(hasTestId(teamRenderer.root, "bot-quick-action-template-progress")).toBe(false);
    expect(hasTestId(teamRenderer.root, "bot-quick-action-template-readonly_check")).toBe(true);

    await act(async () => {
      findByTestId(teamRenderer.root, "bot-quick-action-custom-release-check").props.onPress();
    });
    expect(onPrefillDraft).toHaveBeenCalledWith("Check release");
    expect(onConfirmSend).not.toHaveBeenCalled();

    await act(async () => {
      findByTestId(teamRenderer.root, "bot-quick-action-manage").props.onPress();
    });
    expect(onManageQuickActions).toHaveBeenCalledTimes(1);
    teamRenderer.unmount();

    // Personal scope: opens confirm modal, never single-click sends.
    let personalRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      personalRenderer = TestRenderer.create(
        <BotWorkbenchQuickActions
          theme={TEST_BOT_THEME}
          bot={{ ...makeBot("personal"), quickActions: customActions }}
          hostId="m4"
          hostEntry={makeHostEntry()}
          actorMemberId="alice"
          skills={SAMPLE_SKILLS}
          sending={false}
          onPrefillDraft={onPrefillDraft}
          onConfirmSend={onConfirmSend}
          onSwitchBot={vi.fn(() => true)}
        />,
      );
    });
    expect(hasTestId(personalRenderer.root, "bot-quick-action-manage")).toBe(false);
    await act(async () => {
      findByTestId(personalRenderer.root, "bot-quick-action-custom-release-check").props.onPress();
    });
    expect(hasTestId(personalRenderer.root, "bot-quick-confirm-modal")).toBe(true);
    expect(onConfirmSend).not.toHaveBeenCalled();
    expect(findByTestId(personalRenderer.root, "bot-quick-confirm-input").props.value).toBe(
      "Check release",
    );
    await act(async () => {
      findByTestId(personalRenderer.root, "bot-quick-confirm-submit").props.onPress();
    });
    await flushMicrotasks();
    expect(onConfirmSend).toHaveBeenCalledWith("Check release");
    personalRenderer.unmount();
  });

  it("navigates from workbench + button to General quick actions section and hides + when read-only", async () => {
    const activeThread: BotThreadSummary = {
      ...SAMPLE_BOT_SUMMARY.threads[0]!,
      threadId: "thr-active-manage",
      botId: "bot-wb-manage",
      agentId: "ag-active-manage",
      title: "Active Thread",
      isPrimary: true,
    };

    const renderWithEdit = async (canEdit: boolean) => {
      resetTeamCollabHostRegistry();
      const summary: BotRuntimeSummary = {
        ...SAMPLE_BOT_SUMMARY,
        bot: {
          ...SAMPLE_BOT_SUMMARY.bot,
          id: "bot-wb-manage",
          name: "Manageable Bot",
          scope: "team",
          primaryAgentId: activeThread.agentId,
          quickActions: [{ id: "qa-1", label: "Check", prompt: "Run check", kind: "prompt" }],
        },
        threads: [activeThread],
      };
      registerTeamCollabHost({
        ...makeHostEntry(),
        getBot: async () => ({ found: true, summary }),
        readBotBrain: async () => ({ ...makeBrain(summary), canEdit }),
        listBotTasks: async () => ({
          hostId: "m4",
          tasks: [],
          counts: {
            total: 0,
            active: 0,
            pending: 0,
            inProgress: 0,
            waiting: 0,
            blocked: 0,
            done: 0,
            cancelled: 0,
            driftAlert: 0,
            pendingConfirm: 0,
            waitingPermission: 0,
          },
          nextCursor: null,
        }),
      });
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <BotWorkbenchScreen
            theme={TEST_BOT_THEME}
            host={{ id: "m4", label: "M4" }}
            layout={{ compact: false, platform: "web" }}
            params={{
              hostId: "m4",
              botId: "bot-wb-manage",
              actorMemberId: "alice",
            }}
          />,
        );
      });
      await flushMicrotasks(8);
      return renderer;
    };

    const editable = await renderWithEdit(true);
    expect(hasTestId(editable.root, "bot-quick-action-manage")).toBe(true);
    await act(async () => {
      findByTestId(editable.root, "bot-quick-action-manage").props.onPress();
    });
    await flushMicrotasks(4);
    expect(hasTestId(editable.root, "bot-general-settings-panel")).toBe(true);
    expect(hasTestId(editable.root, "bot-general-quick-actions-section")).toBe(true);

    // Flipping from desktop nav (initial null width) to compact nav (390px) must keep
    // BotGeneralSettingsPanel mounted so unsaved drafts and pending focus survive.
    expect(hasTestId(editable.root, "bot-workbench-settings-nav")).toBe(true);
    await act(async () => {
      findByTestId(editable.root, "bot-quick-actions-add-btn").props.onPress();
    });
    expect(hasTestId(editable.root, "bot-quick-action-item-1")).toBe(true);
    await act(async () => {
      findByTestId(editable.root, "bot-workbench-settings-view").props.onLayout({
        nativeEvent: { layout: { width: 390 } },
      });
    });
    expect(hasTestId(editable.root, "bot-workbench-settings-mobile-nav")).toBe(true);
    expect(hasTestId(editable.root, "bot-quick-action-item-1")).toBe(true);
    editable.unmount();

    const readOnly = await renderWithEdit(false);
    expect(hasTestId(readOnly.root, "bot-quick-action-manage")).toBe(false);
    readOnly.unmount();
  });

  it("keeps client/bot-workbench-quick-actions.tsx free of for/for-of/for-in loops (Hermes safety)", () => {
    const filePath = path.resolve(process.cwd(), "client/bot-workbench-quick-actions.tsx");
    const src = readFileSync(filePath, "utf8");
    expect(/\bfor\s*\(/.test(src)).toBe(false);
    expect(/\bfor\s+await\s*\(/.test(src)).toBe(false);
    expect(/\bcursor\s*:|\buserSelect\s*:|\bboxShadow\s*:|\boutlineWidth\s*:/.test(src)).toBe(
      false,
    );
  });
});
