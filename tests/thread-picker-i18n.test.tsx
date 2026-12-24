import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  PluginTranslationProvider,
  PluginTranslationRuntime,
  type PluginLocaleSource,
} from "@getpaseo/plugin/client/host";
import type { BotThreadSummary } from "../shared/contracts.js";
import { makeBotThreadSummary } from "./helpers/bot-fixtures.js";
import { collectTextContent, TEST_BOT_THEME } from "./helpers/rnw-test-utils.js";

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  return {
    Icon: ({ name, icon }: { name?: string; icon?: string | { svg?: string } }) =>
      ReactMod.createElement(RnMod.View, {
        accessibilityLabel: `icon:${typeof icon === "string" ? icon : (name ?? "svg")}`,
      }),
    Modal: Object.assign(
      ({ open, title, children }: { open?: boolean; title?: string; children?: React.ReactNode }) =>
        open
          ? ReactMod.createElement(
              RnMod.View,
              { testID: "modal" },
              ReactMod.createElement(RnMod.Text, { testID: "modal-title" }, title ?? ""),
              children,
            )
          : null,
      {
        Content: ({ children }: { children?: React.ReactNode }) =>
          ReactMod.createElement(RnMod.View, null, children),
      },
    ),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
  };
});

import { ThreadPickerModal } from "../client/thread-picker.js";
import { useTeamCollabTranslation } from "../client/messages.js";
import { resetSidebarPreferencesForTests, setLanguageOverride } from "../client/web.js";

const SAMPLE_THREADS: readonly BotThreadSummary[] = [
  makeBotThreadSummary({
    threadId: "thr_primary",
    title: "Main Topic",
    isPrimary: true,
    kind: "human",
    liveStatus: "idle",
  }),
  makeBotThreadSummary({
    threadId: "thr_human_2",
    title: "Follow-up Topic",
    isPrimary: false,
    kind: "human",
    liveStatus: "idle",
  }),
  makeBotThreadSummary({
    threadId: "thr_del_1",
    title: "Delegate · CTO · Check i18n",
    isPrimary: false,
    kind: "delegation",
    liveStatus: "idle",
  }),
  makeBotThreadSummary({
    threadId: "thr_sched_1",
    title: "Auto · Nightly Digest",
    isPrimary: false,
    kind: "schedule",
    liveStatus: "idle",
  }),
];

function createControllableLocaleSource(initialLocale: string) {
  let locale = initialLocale;
  const listeners = new Set<() => void>();
  const source: PluginLocaleSource = {
    getLocale: () => locale,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    source,
    setLocale(nextLocale: string) {
      locale = nextLocale;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

function renderPickerWithRuntime(runtime: PluginTranslationRuntime) {
  return TestRenderer.create(
    <PluginTranslationProvider runtime={runtime}>
      <ThreadPickerModal
        open={true}
        onOpenChange={() => {}}
        theme={TEST_BOT_THEME as unknown as PluginTheme}
        threads={SAMPLE_THREADS}
        archivedCount={0}
        activeThreadId="thr_primary"
        viewingArchivedThread={null}
        isTeamBot={false}
        busy={false}
        hasBatchArchive={true}
        onSelectThread={() => {}}
        onCreateThread={() => {}}
        onTogglePin={() => {}}
        onRenameThread={() => {}}
        onArchiveThread={() => {}}
        onBatchArchiveIds={() => {}}
        onBatchArchiveSettled={() => {}}
        onOpenArchived={() => {}}
      />
    </PluginTranslationProvider>,
  );
}

describe("ThreadPickerModal real-runtime i18n", () => {
  beforeEach(() => {
    resetSidebarPreferencesForTests();
  });

  afterEach(() => {
    resetSidebarPreferencesForTests();
    vi.clearAllMocks();
  });

  it.each(["zh", "zh-CN", "zh-Hans", "zh-Hans-CN", "zh_CN", "zh-cn"])(
    "renders Chinese labels and search placeholder under real PluginTranslationRuntime for locale %s",
    async (locale) => {
      const { source } = createControllableLocaleSource(locale);
      const runtime = new PluginTranslationRuntime(source);
      let renderer: TestRenderer.ReactTestRenderer | null = null;

      try {
        await act(async () => {
          renderer = renderPickerWithRuntime(runtime);
        });

        const titleNode = renderer!.root.find(
          (n) => n.props?.testID === "modal-title" && n.parent?.props?.testID !== "modal-title",
        );
        expect(collectTextContent(titleNode).join("")).toBe("话题列表 (4)");

        const searchInput = renderer!.root.find((n) => String(n.type) === "MockTextInput");
        expect(searchInput.props.placeholder).toBe("搜索话题、调用方或 @成员...");

        const allText = collectTextContent(renderer!.root).join("\n");
        expect(allText).toContain("人工话题 (2)");
        expect(allText).toContain("委派任务 (1)");
        expect(allText).toContain("定时任务 (1)");
        expect(allText).toContain("新话题");
        expect(allText).toContain("多选");
        expect(allText).toContain("主话题");

        expect(allText).not.toContain("Threads (4)");
        expect(allText).not.toContain("Topics (2)");
        expect(allText).not.toContain("+ 新话题");
        expect(allText).not.toContain("+ Thread");
        expect(allText).not.toContain("Select");
      } finally {
        if (renderer) {
          await act(async () => {
            renderer!.unmount();
          });
        }
        runtime.dispose();
      }
    },
  );

  it("updates ThreadPickerModal from English to Chinese when the host locale source switches en -> zh-CN", async () => {
    const controller = createControllableLocaleSource("en");
    const runtime = new PluginTranslationRuntime(controller.source);
    let renderer: TestRenderer.ReactTestRenderer | null = null;

    try {
      await act(async () => {
        renderer = renderPickerWithRuntime(runtime);
      });

      const enText = collectTextContent(renderer!.root).join("\n");
      expect(enText).toContain("Threads (4)");
      expect(enText).toContain("Topics (2)");
      expect(enText).toContain("Thread");
      expect(enText).not.toContain("+ Thread");
      expect(enText).toContain("Select");

      await act(async () => {
        controller.setLocale("zh-CN");
      });

      const zhText = collectTextContent(renderer!.root).join("\n");
      expect(zhText).toContain("话题列表 (4)");
      expect(zhText).toContain("人工话题 (2)");
      expect(zhText).toContain("新话题");
      expect(zhText).not.toContain("+ 新话题");
      expect(zhText).toContain("多选");
      expect(zhText).not.toContain("Threads (4)");
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
      runtime.dispose();
    }
  });

  it("falls back to English for non-zh locale tags such as en-CN", async () => {
    const { source } = createControllableLocaleSource("en-CN");
    const runtime = new PluginTranslationRuntime(source);
    let renderer: TestRenderer.ReactTestRenderer | null = null;

    try {
      await act(async () => {
        renderer = renderPickerWithRuntime(runtime);
      });

      const allText = collectTextContent(renderer!.root).join("\n");
      expect(allText).toContain("Threads (4)");
      expect(allText).toContain("Topics (2)");
      expect(allText).toContain("Thread");
      expect(allText).not.toContain("+ Thread");
      expect(allText).toContain("Select");
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
      runtime.dispose();
    }
  });

  it("overrides en-class host locale to Chinese across Modal title and body when languageOverride is zh-CN, and reverts cleanly on auto", async () => {
    const controller = createControllableLocaleSource("en");
    const runtime = new PluginTranslationRuntime(controller.source);
    let latestTranslationMeta: {
      locale: string;
      hostLocale: string;
      languageOverride: string;
    } | null = null;
    function TranslationProbe() {
      const { locale, hostLocale, languageOverride } = useTeamCollabTranslation();
      latestTranslationMeta = { locale, hostLocale, languageOverride };
      return null;
    }
    let renderer: TestRenderer.ReactTestRenderer | null = null;

    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <PluginTranslationProvider runtime={runtime}>
            <TranslationProbe />
            <ThreadPickerModal
              open={true}
              onOpenChange={() => {}}
              theme={TEST_BOT_THEME as unknown as PluginTheme}
              threads={SAMPLE_THREADS}
              archivedCount={0}
              activeThreadId="thr_primary"
              viewingArchivedThread={null}
              isTeamBot={false}
              busy={false}
              hasBatchArchive={true}
              onSelectThread={() => {}}
              onCreateThread={() => {}}
              onTogglePin={() => {}}
              onRenameThread={() => {}}
              onArchiveThread={() => {}}
              onBatchArchiveIds={() => {}}
              onBatchArchiveSettled={() => {}}
              onOpenArchived={() => {}}
            />
          </PluginTranslationProvider>,
        );
      });

      expect(latestTranslationMeta).toEqual({
        locale: "en",
        hostLocale: "en",
        languageOverride: "auto",
      });
      expect(collectTextContent(renderer!.root).join("\n")).toContain("Threads (4)");

      await act(async () => {
        setLanguageOverride("zh-CN");
      });

      expect(latestTranslationMeta).toEqual({
        locale: "zh-CN",
        hostLocale: "en",
        languageOverride: "zh-CN",
      });
      const titleNode = renderer!.root.find(
        (n) => n.props?.testID === "modal-title" && n.parent?.props?.testID !== "modal-title",
      );
      expect(collectTextContent(titleNode).join("")).toBe("话题列表 (4)");
      const searchInput = renderer!.root.find((n) => String(n.type) === "MockTextInput");
      expect(searchInput.props.placeholder).toBe("搜索话题、调用方或 @成员...");
      const zhText = collectTextContent(renderer!.root).join("\n");
      expect(zhText).toContain("人工话题 (2)");
      expect(zhText).toContain("委派任务 (1)");
      expect(zhText).toContain("定时任务 (1)");
      expect(zhText).toContain("新话题");
      expect(zhText).not.toContain("+ 新话题");
      expect(zhText).toContain("多选");
      expect(zhText).not.toContain("Threads (4)");

      // Switching back to auto restores host-following behavior
      await act(async () => {
        setLanguageOverride("auto");
      });
      expect(latestTranslationMeta).toEqual({
        locale: "en",
        hostLocale: "en",
        languageOverride: "auto",
      });
      expect(collectTextContent(renderer!.root).join("\n")).toContain("Threads (4)");

      // Host change still propagates when in auto mode
      await act(async () => {
        controller.setLocale("zh-CN");
      });
      expect(latestTranslationMeta).toEqual({
        locale: "zh-CN",
        hostLocale: "zh-CN",
        languageOverride: "auto",
      });
      expect(collectTextContent(renderer!.root).join("\n")).toContain("话题列表 (4)");

      // Explicit en override wins over zh-CN host locale
      await act(async () => {
        setLanguageOverride("en");
      });
      expect(latestTranslationMeta).toEqual({
        locale: "en",
        hostLocale: "zh-CN",
        languageOverride: "en",
      });
      const forcedEnText = collectTextContent(renderer!.root).join("\n");
      expect(forcedEnText).toContain("Threads (4)");
      expect(forcedEnText).toContain("Topics (2)");
      expect(forcedEnText).not.toContain("话题列表 (4)");
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
      runtime.dispose();
    }
  });

  it("renders Chinese and English set/unset primary actions across human, delegation, and schedule rows", async () => {
    const controller = createControllableLocaleSource("zh-CN");
    const runtime = new PluginTranslationRuntime(controller.source);
    let renderer: TestRenderer.ReactTestRenderer | null = null;

    const findUnique = (id: string) =>
      renderer!.root.findAll((n) => n.props?.testID === id && n.parent?.props?.testID !== id)[0];

    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <PluginTranslationProvider runtime={runtime}>
            <ThreadPickerModal
              open={true}
              onOpenChange={() => {}}
              theme={TEST_BOT_THEME as unknown as PluginTheme}
              threads={SAMPLE_THREADS}
              archivedCount={0}
              activeThreadId="thr_primary"
              viewingArchivedThread={null}
              isTeamBot={false}
              canEdit={true}
              busy={false}
              hasBatchArchive={false}
              onSelectThread={() => {}}
              onCreateThread={() => {}}
              onTogglePin={() => {}}
              onSetPrimaryThread={() => {}}
              onRenameThread={() => {}}
              onArchiveThread={() => {}}
              onBatchArchiveIds={() => {}}
              onBatchArchiveSettled={() => {}}
              onOpenArchived={() => {}}
            />
          </PluginTranslationProvider>,
        );
      });

      // Expand primary human row -> Chinese unset label
      await act(async () => {
        findUnique("thread-row-more-thr_primary")!.props.onPress();
      });
      expect(collectTextContent(findUnique("thread-set-primary-thr_primary")!).join("")).toContain(
        "取消主话题",
      );

      // Expand delegation & schedule sections and inspect set-primary action in Chinese
      const delHeader = renderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectTextContent(n).join("").includes("委派任务"))!;
      await act(async () => {
        delHeader.props.onPress();
      });
      await act(async () => {
        findUnique("thread-row-more-thr_del_1")!.props.onPress();
      });
      expect(collectTextContent(findUnique("thread-set-primary-thr_del_1")!).join("")).toContain(
        "设为主话题",
      );

      const schedHeader = renderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectTextContent(n).join("").includes("定时任务"))!;
      await act(async () => {
        schedHeader.props.onPress();
      });
      await act(async () => {
        findUnique("thread-row-more-thr_sched_1")!.props.onPress();
      });
      expect(collectTextContent(findUnique("thread-set-primary-thr_sched_1")!).join("")).toContain(
        "设为主话题",
      );

      // Switch to English -> verify English labels
      await act(async () => {
        setLanguageOverride("en");
      });
      expect(collectTextContent(findUnique("thread-set-primary-thr_sched_1")!).join("")).toContain(
        "Set as primary thread",
      );
      await act(async () => {
        findUnique("thread-row-more-thr_primary")!.props.onPress();
      });
      expect(collectTextContent(findUnique("thread-set-primary-thr_primary")!).join("")).toContain(
        "Unset primary thread",
      );
    } finally {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
      runtime.dispose();
    }
  });
});
