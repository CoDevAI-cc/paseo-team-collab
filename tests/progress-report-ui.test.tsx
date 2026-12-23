import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { Dimensions, Pressable, StyleSheet, Text } from "react-native";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import * as previewHost from "../preview/host.js";
import { SHOWCASE_PROGRESS_REPORT_CARD_DATA } from "../preview/showcase.js";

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
  copyText: vi.fn(async () => {}),
  toastShow: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: <T,>(config: T) => config,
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
    Loading: () => ReactMod.createElement(RnMod.View, { testID: "mock-loading" }),
    Modal: Object.assign(
      ({ open, title, children }: { open?: boolean; title?: string; children?: React.ReactNode }) =>
        open
          ? ReactMod.createElement(
              RnMod.View,
              { testID: "mock-modal", accessibilityLabel: title },
              children,
            )
          : null,
      {
        Content: ({ children }: { children?: React.ReactNode }) =>
          ReactMod.createElement(RnMod.View, { testID: "mock-modal-content" }, children),
      },
    ),
    ScrollView: ({ children, ...rest }: { children?: React.ReactNode }) =>
      ReactMod.createElement(RnMod.View, rest, children),
    copyText: mocks.copyText,
    useToast: () => ({ show: mocks.toastShow, error: mocks.toastError }),
  };
});

import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { ProgressReportCard } from "../client/progress-report-card.js";
import {
  parseProgressMarkdownBlocks,
  parseProgressMarkdownInline,
  ProgressReportModal,
} from "../client/progress-report-modal.js";
import {
  TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND,
  TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION,
  type ProgressReportTimelineCardData,
  type TeamCollabBotsProgressReportReadOutput,
} from "../shared/contracts.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function collectAllText(node: ReactTestInstance): string {
  return node
    .findAllByType(Text)
    .map((t) => {
      const ch = t.props.children;
      if (typeof ch === "string" || typeof ch === "number") return String(ch);
      if (Array.isArray(ch))
        return ch.filter((c) => typeof c === "string" || typeof c === "number").join("");
      return "";
    })
    .join("\n");
}

async function renderCard(element: React.ReactElement): Promise<TestRenderer.ReactTestRenderer> {
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(element);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return renderer;
}

describe("ProgressReportCard & ProgressReportModal UI", () => {
  const originalDims = Dimensions.get("window");

  beforeEach(() => {
    resetTeamCollabHostRegistry();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    resetTeamCollabHostRegistry();
    await act(async () => {
      Dimensions.set({ window: originalDims });
    });
  });

  it("renders compact mobile card layout (< 600px) with amber pending badge and single-line truncation", async () => {
    await act(async () => {
      Dimensions.set({ window: { width: 390, height: 844, scale: 2, fontScale: 1 } });
    });

    const onOpenTasksBoard = vi.fn();
    const renderer = await renderCard(
      <ProgressReportCard
        theme={previewHost.theme}
        layout={{ compact: true, platform: "ios" }}
        host={{ id: "mac-studio-01", label: "mac-studio-01" }}
        hostId="mac-studio-01"
        actorMemberId="alice"
        agentId="ag-1"
        timestamp={new Date(SHOWCASE_PROGRESS_REPORT_CARD_DATA.generatedAt)}
        onOpenTasksBoard={onOpenTasksBoard}
        item={{
          type: "plugin",
          kind: TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND,
          version: TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION,
          data: SHOWCASE_PROGRESS_REPORT_CARD_DATA,
        }}
      />,
    );

    expect(renderer.root.findAllByProps({ testID: "progress-report-card-mobile" })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ testID: "progress-report-desktop-table" })).toHaveLength(
      0,
    );

    const badge = renderer.root.findByProps({ testID: "progress-report-pending-badge" });
    const badgeStyle = StyleSheet.flatten(badge.props.style);
    expect(badgeStyle.borderColor).toBe(previewHost.theme.colors.statusWarning);

    const mobileItem = renderer.root.findByProps({ testID: "progress-report-mobile-item-0" });
    const itemTexts = mobileItem.findAllByType(Text);
    expect(itemTexts.length).toBeGreaterThanOrEqual(2);
    for (const tNode of itemTexts) {
      expect(tNode.props.numberOfLines).toBe(1);
    }

    const tasksBtn = renderer.root.findByProps({ testID: "progress-report-open-tasks-btn" });
    await act(async () => {
      tasksBtn.props.onPress();
    });
    expect(onOpenTasksBoard).toHaveBeenCalledWith("release-conductor", null);
  });

  it("renders wide desktop 5-column table (>= 600px), allows safe PR links, blocks unsafe URLs, and falls back width when window width is 0", async () => {
    await act(async () => {
      Dimensions.set({ window: { width: 0, height: 0, scale: 1, fontScale: 1 } });
    });

    const onOpenTasksBoard = vi.fn();
    const mixedData: ProgressReportTimelineCardData = {
      ...SHOWCASE_PROGRESS_REPORT_CARD_DATA,
      items: [
        SHOWCASE_PROGRESS_REPORT_CARD_DATA.items[0]!,
        {
          ...SHOWCASE_PROGRESS_REPORT_CARD_DATA.items[1]!,
          prLabel: "Bad PR",
          prUrl: "javascript:alert(1)" as unknown as null,
        },
      ],
    };

    const renderer = await renderCard(
      <ProgressReportCard
        theme={previewHost.theme}
        layout={{ compact: false, platform: "web", width: 1280 } as never}
        host={{ id: "mac-studio-01", label: "mac-studio-01" }}
        hostId="mac-studio-01"
        actorMemberId="alice"
        agentId="ag-1"
        timestamp={new Date(mixedData.generatedAt)}
        onOpenTasksBoard={onOpenTasksBoard}
        item={{
          type: "plugin",
          kind: TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND,
          version: TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION,
          data: mixedData,
        }}
      />,
    );

    expect(renderer.root.findAllByProps({ testID: "progress-report-card-desktop" })).toHaveLength(
      1,
    );
    expect(renderer.root.findAllByProps({ testID: "progress-report-desktop-table" })).toHaveLength(
      1,
    );

    const linkButtons = renderer.root.findAll(
      (n) => n.type === Pressable && n.props?.accessibilityRole === "link",
    );
    expect(linkButtons).toHaveLength(1);
    await act(async () => {
      linkButtons[0]!.props.onPress();
    });
    expect(mocks.openExternalUrl).toHaveBeenCalledWith(
      "https://git.acme.example/acme/checkout/pull/418",
    );

    const rowTitleBtn = renderer.root.findByProps({
      accessibilityLabel: SHOWCASE_PROGRESS_REPORT_CARD_DATA.items[0]!.title,
    });
    await act(async () => {
      rowTitleBtn.props.onPress();
    });
    expect(onOpenTasksBoard).toHaveBeenCalledWith(
      "release-conductor",
      SHOWCASE_PROGRESS_REPORT_CARD_DATA.items[0]!.taskId,
    );
  });

  it("renders ProgressReportModal loading, error+retry, not_found, markdown blocks, and desktop copy path", async () => {
    await act(async () => {
      Dimensions.set({ window: { width: 1280, height: 820, scale: 2, fontScale: 1 } });
    });

    let resolveRead!: (value: TeamCollabBotsProgressReportReadOutput) => void;
    let callCount = 0;
    const readSpy = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<TeamCollabBotsProgressReportReadOutput>((resolve) => {
          resolveRead = resolve;
        });
      }
      if (callCount === 2) {
        return Promise.reject(new Error("network offline"));
      }
      return Promise.resolve<TeamCollabBotsProgressReportReadOutput>({
        found: true,
        fileName: "progress-latest.md",
        updatedAt: "2026-12-23T04:00:00.000Z",
        localPath:
          "/Users/dev/.paseo/plugin-data/team-collab/bots/bot-a/reports/progress-latest.md",
        markdown: [
          "# 主标题",
          "",
          "## 总览与待拍板",
          "",
          "包含 **加粗文本**、`inline_code` 与 [安全链接](https://git.acme.example/pr/9) 和 [坏链接](javascript:alert(1))",
          "",
          "| 主线 | 状态 |",
          "| :--- | :--- |",
          "| 结算 | 已完成 |",
          "",
          "- 列表项 A",
          "1. 有序项 1",
          "",
          "```bash",
          "echo hello",
          "```",
        ].join("\n"),
      });
    });

    registerTeamCollabHost({
      hostId: "test-host",
      assignWorkspace: async () => ({ ok: true, owner: null, isWorktree: true }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      readBotProgressReport: readSpy,
    });

    const renderer = await renderCard(
      <ProgressReportModal
        open
        onClose={() => {}}
        botId="bot-a"
        fileName="progress-latest.md"
        title="进展详情"
        hostId="test-host"
        actorMemberId="alice"
        theme={previewHost.theme}
      />,
    );

    // Loading state
    expect(renderer.root.findAllByProps({ testID: "progress-report-modal-loading" })).toHaveLength(
      1,
    );

    // Resolve first call -> not found
    await act(async () => {
      resolveRead({
        found: false,
        markdown: "",
        updatedAt: null,
        fileName: "progress-latest.md",
        localPath: null,
      });
      await Promise.resolve();
    });
    expect(
      renderer.root.findAllByProps({ testID: "progress-report-modal-not-found" }),
    ).toHaveLength(1);

    // Retry #1 -> error state
    await act(async () => {
      renderer.root.findByProps({ testID: "progress-report-modal-retry-btn" }).props.onPress();
      await Promise.resolve();
    });
    expect(renderer.root.findAllByProps({ testID: "progress-report-modal-error" })).toHaveLength(1);

    // Retry #2 -> ready state with markdown & copy path
    await act(async () => {
      renderer.root.findByProps({ testID: "progress-report-modal-retry-btn" }).props.onPress();
      await Promise.resolve();
    });
    expect(
      renderer.root.findAllByProps({ testID: "progress-report-modal-content" }).length,
    ).toBeGreaterThanOrEqual(1);
    expect(renderer.root.findAllByProps({ testID: "progress-report-modal-path-bar" })).toHaveLength(
      1,
    );
    const fullText = collectAllText(renderer.root);
    expect(fullText).toContain("主标题");
    expect(fullText).toContain("总览与待拍板");
    expect(fullText).toContain("加粗文本");
    expect(fullText).toContain("inline_code");
    expect(fullText).toContain("结算");
    expect(fullText).toContain("列表项 A");
    expect(fullText).toContain("有序项 1");
    expect(fullText).toContain("echo hello");

    // Only safe link is interactive
    const links = renderer.root.findAll(
      (n) => n.type === Text && n.props?.accessibilityRole === "link",
    );
    expect(links).toHaveLength(1);
    await act(async () => {
      links[0]!.props.onPress();
    });
    expect(mocks.openExternalUrl).toHaveBeenCalledWith("https://git.acme.example/pr/9");

    // Copy local path button
    await act(async () => {
      await renderer.root.findByProps({ testID: "progress-report-copy-path-btn" }).props.onPress();
    });
    expect(mocks.copyText).toHaveBeenCalledWith(
      "/Users/dev/.paseo/plugin-data/team-collab/bots/bot-a/reports/progress-latest.md",
    );
    expect(mocks.toastShow).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ variant: "success" }),
    );
  });

  it("ignores stale async responses when fileName changes before an older read settles", async () => {
    const resolvers: Array<(value: TeamCollabBotsProgressReportReadOutput) => void> = [];
    registerTeamCollabHost({
      hostId: "race-host",
      assignWorkspace: async () => ({ ok: true, owner: null, isWorktree: true }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      readBotProgressReport: vi.fn(
        () =>
          new Promise<TeamCollabBotsProgressReportReadOutput>((resolve) => {
            resolvers.push(resolve);
          }),
      ),
    });

    const renderer = await renderCard(
      <ProgressReportModal
        open
        onClose={() => {}}
        botId="bot-a"
        fileName="progress-old.md"
        title="Race Check"
        hostId="race-host"
        actorMemberId="alice"
        theme={previewHost.theme}
      />,
    );

    await act(async () => {
      renderer.update(
        <ProgressReportModal
          open
          onClose={() => {}}
          botId="bot-a"
          fileName="progress-new.md"
          title="Race Check"
          hostId="race-host"
          actorMemberId="alice"
          theme={previewHost.theme}
        />,
      );
      await Promise.resolve();
    });

    expect(resolvers).toHaveLength(2);
    await act(async () => {
      resolvers[1]!({
        found: true,
        fileName: "progress-new.md",
        updatedAt: "2026-12-23T04:01:00.000Z",
        localPath: "/tmp/progress-new.md",
        markdown: "# 新报告内容",
      });
      await Promise.resolve();
    });
    await act(async () => {
      resolvers[0]!({
        found: true,
        fileName: "progress-old.md",
        updatedAt: "2026-12-23T04:00:00.000Z",
        localPath: "/tmp/progress-old.md",
        markdown: "# 旧报告内容",
      });
      await Promise.resolve();
    });

    const text = collectAllText(renderer.root);
    expect(text).toContain("新报告内容");
    expect(text).not.toContain("旧报告内容");
  });

  it("parses markdown blocks and inline nodes safely", () => {
    const blocks = parseProgressMarkdownBlocks(
      "# H1\n## H2\n### H3\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n```ts\nconst x = 1;\n```",
    );
    expect(blocks.map((b) => b.type)).toEqual(["heading", "heading", "heading", "table", "code"]);
    const inline = parseProgressMarkdownInline(
      "[bad](javascript:x) and [ok](https://acme.example)",
    );
    expect(inline.some((n) => n.type === "link" && n.url === "https://acme.example")).toBe(true);
    expect(inline.some((n) => n.type === "link" && n.label === "bad")).toBe(false);
  });

  it("guards Hermes safety by forbidding for/for-of/for-in loops in progress-report client and shared modules", () => {
    const files = [
      "shared/progress-report.ts",
      "client/progress-report-card.tsx",
      "client/progress-report-modal.tsx",
    ];
    for (const rel of files) {
      const src = readFileSync(path.join(repoRoot, rel), "utf8");
      const stripped = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(/\bfor\s*(?:await\s*)?\(/.test(stripped), `${rel} contains a forbidden for loop`).toBe(
        false,
      );
    }
  });
});
