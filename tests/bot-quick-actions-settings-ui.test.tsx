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

const scrollToSpy = vi.hoisted(() => vi.fn());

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
  const base = utils.createBotUiComponentsMock(ReactMod, RnMod, toastMocks);
  const ForwardedScrollView = ReactMod.forwardRef(
    (
      { children, ...rest }: { children?: React.ReactNode },
      ref: React.ForwardedRef<{ scrollTo: typeof scrollToSpy }>,
    ) => {
      ReactMod.useImperativeHandle(ref, () => ({ scrollTo: scrollToSpy }));
      return ReactMod.createElement(RnMod.View, rest, children);
    },
  );
  return { ...base, ScrollView: ForwardedScrollView };
});

import { BotGeneralSettingsPanel } from "../client/bot-general-settings-panel.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import {
  BOT_QUICK_ACTION_LABEL_MAX_LEN,
  MAX_BOT_QUICK_ACTIONS,
  type BotQuickAction,
  type BotRuntimeSummary,
} from "../shared/contracts.js";
import {
  capturePlatformAndWindow,
  collectNativeViolations,
  restorePlatformAndWindow,
  SAMPLE_BOT_SUMMARY,
  setPlatformOs,
  TEST_BOT_THEME,
} from "./helpers/rnw-test-utils.js";

function findByTestId(root: ReactTestInstance, testId: string): ReactTestInstance {
  const hit = root.findAll((node) => node.props?.testID === testId)[0];
  if (!hit) {
    throw new Error(`Could not find testID="${testId}"`);
  }
  return hit;
}

function hasTestId(root: ReactTestInstance, testId: string): boolean {
  return root.findAll((node) => node.props?.testID === testId).length > 0;
}

function makeSummary(
  quickActions: BotQuickAction[] = [],
  name = "Release Conductor",
): BotRuntimeSummary {
  return {
    ...SAMPLE_BOT_SUMMARY,
    bot: {
      ...SAMPLE_BOT_SUMMARY.bot,
      name,
      quickActions,
    },
  };
}

describe("BotGeneralSettingsPanel quickActions management", () => {
  const origEnv = capturePlatformAndWindow();

  afterEach(() => {
    restorePlatformAndWindow(origEnv);
    resetTeamCollabHostRegistry();
    previewHost.resetPreviewHostState();
    vi.clearAllMocks();
  });

  it("supports add, edit, reorder up/down, delete, and reset default", async () => {
    const updateCalls: Array<Record<string, unknown>> = [];
    const summary = makeSummary([
      { id: "first", label: "First", prompt: "First prompt", kind: "prompt" },
      { id: "second", label: "Second", prompt: "Second prompt", kind: "prompt" },
    ]);
    registerTeamCollabHost({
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
      updateBot: async (input) => {
        updateCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary };
      },
      listBots: async () => ({ hostId: "m4", bots: [summary] }),
      listProviders: async () => [],
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={summary}
          canEdit
        />,
      );
    });

    // Move second item up -> order becomes [second, first].
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-up-1").props.onPress();
    });

    // Add a third item and fill label & prompt.
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-actions-add-btn").props.onPress();
    });
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-label-input-2").props.onChangeText("  Third  ");
      findByTestId(renderer.root, "bot-quick-action-prompt-input-2").props.onChangeText(
        "  Third prompt  ",
      );
    });

    // Delete original "first" (now at index 1).
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-delete-1").props.onPress();
    });

    await act(async () => {
      findByTestId(renderer.root, "bot-general-settings-save-btn").props.onPress();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(updateCalls).toHaveLength(1);
    const savedActions = updateCalls[0]?.quickActions as BotQuickAction[];
    expect(savedActions).toHaveLength(2);
    expect(savedActions[0]?.id).toBe("second");
    expect(savedActions[1]?.label).toBe("Third");
    expect(savedActions[1]?.prompt).toBe("Third prompt");
    expect(savedActions[1]?.kind).toBe("prompt");

    // Reset default clears all and sends explicit null.
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-actions-reset-btn").props.onPress();
    });
    expect(hasTestId(renderer.root, "bot-quick-actions-empty")).toBe(true);

    await act(async () => {
      findByTestId(renderer.root, "bot-general-settings-save-btn").props.onPress();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(updateCalls).toHaveLength(2);
    expect(updateCalls[1]?.quickActions).toBeNull();

    renderer.unmount();
  });

  it("blocks save on validation errors and disables Add at MAX_BOT_QUICK_ACTIONS", async () => {
    const updateBot = vi.fn(async () => ({ ok: true, summary: makeSummary() }));
    const fullItems: BotQuickAction[] = Array.from({ length: MAX_BOT_QUICK_ACTIONS }, (_, idx) => ({
      id: `qa-${idx}`,
      label: `Action ${idx}`,
      prompt: `Prompt ${idx}`,
      kind: "prompt",
    }));
    const summary = makeSummary(fullItems);
    registerTeamCollabHost({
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
      updateBot,
      listBots: async () => ({ hostId: "m4", bots: [summary] }),
      listProviders: async () => [],
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={summary}
          canEdit
        />,
      );
    });

    expect(findByTestId(renderer.root, "bot-quick-actions-add-btn").props.disabled).toBe(true);

    // Edit item 0 to trigger label too long.
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-edit-0").props.onPress();
    });
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-label-input-0").props.onChangeText(
        "L".repeat(BOT_QUICK_ACTION_LABEL_MAX_LEN + 1),
      );
    });
    expect(hasTestId(renderer.root, "bot-quick-action-errors-0")).toBe(true);
    expect(findByTestId(renderer.root, "bot-general-settings-save-btn").props.disabled).toBe(true);

    await act(async () => {
      findByTestId(renderer.root, "bot-general-settings-save-btn").props.onPress();
    });
    expect(updateBot).not.toHaveBeenCalled();

    renderer.unmount();
  });

  it("preserves unsaved quickActions draft across background summary refreshes", async () => {
    const initial = makeSummary([
      { id: "orig", label: "Original", prompt: "Original prompt", kind: "prompt" },
    ]);
    registerTeamCollabHost({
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
      updateBot: async () => ({ ok: true, summary: initial }),
      listBots: async () => ({ hostId: "m4", bots: [initial] }),
      listProviders: async () => [],
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={initial}
          canEdit
        />,
      );
    });

    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-edit-0").props.onPress();
    });
    await act(async () => {
      findByTestId(renderer.root, "bot-quick-action-label-input-0").props.onChangeText(
        "User Draft",
      );
    });

    // Background snapshot updates the same edit:<hostId>:<botId> bot.
    const refreshed = makeSummary(
      [{ id: "server-new", label: "Server New", prompt: "Server prompt", kind: "prompt" }],
      "Renamed By Server",
    );
    await act(async () => {
      renderer.update(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={refreshed}
          canEdit
        />,
      );
    });

    expect(findByTestId(renderer.root, "bot-quick-action-label-input-0").props.value).toBe(
      "User Draft",
    );
    renderer.unmount();
  });

  it("hides management triggers in read-only mode and handles initialFocusSection safely on iOS", async () => {
    setPlatformOs("ios");
    const onFocusSectionConsumed = vi.fn();
    const summary = makeSummary([
      { id: "ro-1", label: "Read only action", prompt: "Prompt body", kind: "prompt" },
    ]);

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={summary}
          canEdit={false}
          initialFocusSection="quickActions"
          onFocusSectionConsumed={onFocusSectionConsumed}
        />,
      );
    });

    expect(collectNativeViolations(renderer.root)).toEqual([]);
    expect(hasTestId(renderer.root, "bot-quick-actions-add-btn")).toBe(false);
    expect(hasTestId(renderer.root, "bot-quick-actions-reset-btn")).toBe(false);
    expect(hasTestId(renderer.root, "bot-quick-action-edit-0")).toBe(false);
    expect(hasTestId(renderer.root, "bot-quick-action-delete-0")).toBe(false);
    expect(hasTestId(renderer.root, "bot-quick-action-up-0")).toBe(false);
    expect(hasTestId(renderer.root, "bot-quick-action-down-0")).toBe(false);

    // Trigger onLayout to simulate RN layout measurement completing.
    await act(async () => {
      findByTestId(renderer.root, "bot-general-quick-actions-section").props.onLayout({
        nativeEvent: { layout: { y: 420 } },
      });
    });
    expect(onFocusSectionConsumed).toHaveBeenCalledTimes(1);

    renderer.unmount();
  });

  it("auto-fades highlight and consumes focus even when onLayout never fires, and resets on bot switch", async () => {
    vi.useFakeTimers();
    try {
      const onFocusSectionConsumed = vi.fn();
      const botA = makeSummary([
        { id: "a-1", label: "Alpha", prompt: "Alpha prompt", kind: "prompt" },
      ]);
      const botB: BotRuntimeSummary = {
        ...makeSummary([{ id: "b-1", label: "Beta", prompt: "Beta prompt", kind: "prompt" }]),
        bot: {
          ...SAMPLE_BOT_SUMMARY.bot,
          id: "bot-b",
          name: "Bot B",
          quickActions: [{ id: "b-1", label: "Beta", prompt: "Beta prompt", kind: "prompt" }],
        },
      };

      const isHighlighted = (root: ReactTestInstance): boolean => {
        const section = findByTestId(root, "bot-general-quick-actions-section");
        const flat = Object.assign(
          {},
          ...(Array.isArray(section.props.style)
            ? section.props.style.flat().filter(Boolean)
            : [section.props.style]),
        );
        return flat.borderColor === TEST_BOT_THEME.colors.accent;
      };

      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <BotGeneralSettingsPanel
            theme={TEST_BOT_THEME}
            actorMemberId="jerry"
            summary={botA}
            canEdit
            initialFocusSection="quickActions"
            onFocusSectionConsumed={onFocusSectionConsumed}
          />,
        );
      });

      // Even without onLayout, focus is consumed once and highlight is active.
      expect(onFocusSectionConsumed).toHaveBeenCalledTimes(1);
      expect(isHighlighted(renderer.root)).toBe(true);

      // Advance 1800ms -> highlight fades out cleanly.
      await act(async () => {
        vi.advanceTimersByTime(1800);
      });
      expect(isHighlighted(renderer.root)).toBe(false);

      // Re-trigger focus on botA, measure y, then switch to botB before timer completes.
      await act(async () => {
        renderer.update(
          <BotGeneralSettingsPanel
            theme={TEST_BOT_THEME}
            actorMemberId="jerry"
            summary={botA}
            canEdit
            initialFocusSection={null}
            onFocusSectionConsumed={onFocusSectionConsumed}
          />,
        );
      });
      await act(async () => {
        renderer.update(
          <BotGeneralSettingsPanel
            theme={TEST_BOT_THEME}
            actorMemberId="jerry"
            summary={botA}
            canEdit
            initialFocusSection="quickActions"
            onFocusSectionConsumed={onFocusSectionConsumed}
          />,
        );
      });
      await act(async () => {
        findByTestId(renderer.root, "bot-general-quick-actions-section").props.onLayout({
          nativeEvent: { layout: { y: 360 } },
        });
      });
      expect(isHighlighted(renderer.root)).toBe(true);

      // Switch to botB with no initialFocusSection -> highlight resets immediately.
      await act(async () => {
        renderer.update(
          <BotGeneralSettingsPanel
            theme={TEST_BOT_THEME}
            actorMemberId="jerry"
            summary={botB}
            canEdit
            initialFocusSection={null}
            onFocusSectionConsumed={onFocusSectionConsumed}
          />,
        );
      });
      expect(isHighlighted(renderer.root)).toBe(false);
      expect(findByTestId(renderer.root, "bot-quick-action-item-0").props.testID).toBe(
        "bot-quick-action-item-0",
      );

      renderer.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("still scrolls on late onLayout after parent clears initialFocusSection immediately on consume", async () => {
    vi.useFakeTimers();
    try {
      const botA = makeSummary([
        { id: "a-1", label: "Alpha", prompt: "Alpha prompt", kind: "prompt" },
      ]);

      const isHighlighted = (root: ReactTestInstance): boolean => {
        const section = findByTestId(root, "bot-general-quick-actions-section");
        const flat = Object.assign(
          {},
          ...(Array.isArray(section.props.style)
            ? section.props.style.flat().filter(Boolean)
            : [section.props.style]),
        );
        return flat.borderColor === TEST_BOT_THEME.colors.accent;
      };

      const ControlledHarness = () => {
        const [focusSection, setFocusSection] = React.useState<"quickActions" | null>(
          "quickActions",
        );
        return (
          <BotGeneralSettingsPanel
            theme={TEST_BOT_THEME}
            actorMemberId="jerry"
            summary={botA}
            canEdit
            initialFocusSection={focusSection}
            onFocusSectionConsumed={() => setFocusSection(null)}
          />
        );
      };

      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(<ControlledHarness />);
      });

      // Parent already reset initialFocusSection to null inside onFocusSectionConsumed.
      expect(scrollToSpy).not.toHaveBeenCalled();
      expect(isHighlighted(renderer.root)).toBe(true);

      // Late onLayout arrives after initialFocusSection became null -> must still scroll.
      await act(async () => {
        findByTestId(renderer.root, "bot-general-quick-actions-section").props.onLayout({
          nativeEvent: { layout: { y: 420 } },
        });
      });
      expect(scrollToSpy).toHaveBeenCalledTimes(1);
      expect(scrollToSpy).toHaveBeenCalledWith({ y: 412, animated: true });
      expect(isHighlighted(renderer.root)).toBe(true);

      // Highlight fades out cleanly after 1800ms.
      await act(async () => {
        vi.advanceTimersByTime(1800);
      });
      expect(isHighlighted(renderer.root)).toBe(false);

      renderer.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps client/bot-quick-actions-settings-section.tsx free of for/for-of/for-in loops (Hermes safety)", () => {
    const filePath = path.resolve(process.cwd(), "client/bot-quick-actions-settings-section.tsx");
    const src = readFileSync(filePath, "utf8");
    expect(/\bfor\s*\(/.test(src)).toBe(false);
    expect(/\bfor\s+await\s*\(/.test(src)).toBe(false);
    expect(/\bcursor\s*:|\buserSelect\s*:|\bboxShadow\s*:|\boutlineWidth\s*:/.test(src)).toBe(
      false,
    );
  });
});
