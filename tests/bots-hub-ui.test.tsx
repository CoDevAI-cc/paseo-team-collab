import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import * as previewHost from "../preview/host.js";

const toastMocks = vi.hoisted(() => ({
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));
const openExternalUrlMock = vi.hoisted(() => vi.fn(async (_url: string) => {}));

type PreviewHostModule = typeof import("../preview/host.js");
const hostModuleBox = vi.hoisted(() => ({ current: null as PreviewHostModule | null }));
hostModuleBox.current = previewHost;

function lookupEn(key: string, params?: Record<string, string | number>): string {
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

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: <T,>(config: T) => config,
  getPaseoClient: (hostId?: string) => hostModuleBox.current?.getPaseoClient(hostId) ?? null,
  openExternalUrl: (url: string) => openExternalUrlMock(url),
  useHosts: () => hostModuleBox.current?.useHosts() ?? [],
  useSettings: (definition: Parameters<PreviewHostModule["useSettings"]>[0]) =>
    hostModuleBox.current!.useSettings(definition),
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) => lookupEn(key, params),
    locale: "en",
  }),
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  const utils = await import("./helpers/rnw-test-utils.js");
  return utils.createBotUiComponentsMock(ReactMod, RnMod, toastMocks);
});

import {
  EvolutionProposalItem,
  isEvolutionProposalPromotableToHub,
} from "../client/bot-evolution-proposals.js";
import { BotHubBlueprintPanel, formatRelativeSyncTime } from "../client/bot-hub-blueprint-panel.js";
import { BotHubPromoteModal } from "../client/bot-hub-promote-modal.js";
import { BotKnowledgePanel } from "../client/bot-knowledge-panel.js";
import { BotSkillsTriggersPanels } from "../client/bot-skills-triggers-panels.js";
import { resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { resetSidebarPreferencesForTests } from "../client/web.js";
import type { BotSkillSummary } from "../shared/contracts.js";
import {
  makeBotDefinition,
  makeBotHostRegistration,
  makeEvolutionProposal,
  makeHubBinding,
  makeHubBlueprintPreviewOk,
} from "./helpers/bot-fixtures.js";
import {
  capturePlatformAndWindow,
  collectNativeViolations,
  collectTextContent,
  findAllByTestIdUnique,
  findByTestIdUnique,
  restorePlatformAndWindow,
  setPlatformOs,
  TEST_BOT_THEME as TEST_THEME,
} from "./helpers/rnw-test-utils.js";

const PLATFORM_WINDOW_SNAPSHOT = capturePlatformAndWindow();

const SAMPLE_PRIVATE_SKILL: BotSkillSummary = {
  id: "handoff-brief",
  name: "Shift Handoff Brief",
  description: "Summarizes handoffs.",
  source: "private",
  filePath: "bots/ops-fixture-1/skills/handoff-brief/SKILL.md",
  enabled: true,
  referenceFiles: ["references/guide.md"],
  scriptFiles: ["scripts/verify-handoff.sh"],
};

describe("Phase 1.5b Workbench Hub Blueprint & Promote Skill UI", () => {
  afterEach(() => {
    toastMocks.show.mockClear();
    toastMocks.error.mockClear();
    openExternalUrlMock.mockClear();
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
    resetTeamCollabHostRegistry();
    previewHost.resetPreviewHostState();
    resetSidebarPreferencesForTests();
    vi.restoreAllMocks();
  });

  it("renders standalone, detached, and attached Hub binding states without exposing credentials", async () => {
    setPlatformOs("ios");
    const onRefreshBrain = vi.fn(async () => {});
    const hostReg = makeBotHostRegistration({
      previewHubBlueprint: vi.fn(async () => makeHubBlueprintPreviewOk()),
      applyHubBlueprint: vi.fn(async () => ({
        status: "ok" as const,
        applied: true,
        notModified: false,
        httpStatus: 200 as const,
        blueprintId: "bp-release-conductor",
        resolvedBlueprintId: 108,
        blueprintSlug: "release-conductor",
        blueprintName: "Acme Release Conductor",
        blueprintContentSha256: "99f8e7d6c5b4a39281706f5e4d3c2b1a",
        detailContentSha256: "99f8e7d6c5b4a39281706f5e4d3c2b1a",
        styleContentSha256: null,
        syncedAt: "2026-12-21T10:00:00.000Z",
        soulUpdated: true,
        agentsUpdated: false,
        soulStrategy: "merge" as const,
        agentsStrategy: "merge" as const,
      })),
      detachHubBinding: vi.fn(async () => ({
        ok: true,
        detached: true,
        alreadyDetached: false,
        binding: makeHubBinding({ state: "detached" }),
      })),
    });

    // Standalone
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotHubBlueprintPanel, {
          theme: TEST_THEME,
          hostEntry: hostReg.entry,
          bot: makeBotDefinition({ hubBinding: undefined }),
          actorMemberId: "alex",
          canEdit: true,
          onRefreshBrain,
        }),
      );
    });
    expect(findByTestIdUnique(renderer.root, "hub-binding-pill-standalone")).toBeDefined();
    expect(findAllByTestIdUnique(renderer.root, "hub-blueprint-preview-btn")).toHaveLength(0);
    expect(findAllByTestIdUnique(renderer.root, "hub-blueprint-detach-btn")).toHaveLength(0);
    expect(collectNativeViolations(renderer.root)).toEqual([]);
    await act(async () => renderer.unmount());

    // Detached
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotHubBlueprintPanel, {
          theme: TEST_THEME,
          hostEntry: hostReg.entry,
          bot: makeBotDefinition({
            hubBinding: makeHubBinding({ state: "detached" }),
          }),
          actorMemberId: "alex",
          canEdit: true,
          onRefreshBrain,
        }),
      );
    });
    expect(findByTestIdUnique(renderer.root, "hub-binding-pill-detached")).toBeDefined();
    expect(findAllByTestIdUnique(renderer.root, "hub-blueprint-detach-btn")).toHaveLength(0);
    await act(async () => renderer.unmount());

    // Attached with update available
    const attachedBot = makeBotDefinition({
      hubBinding: makeHubBinding({
        blueprintId: "bp-release-conductor",
        envSlug: "acme-studio-01",
        lastSyncedDigest: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
        lastSeenDigest: "99f8e7d6c5b4a39281706f5e4d3c2b1a",
        lastSyncedAt: "2026-12-20T08:30:00.000Z",
      }),
    });
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotHubBlueprintPanel, {
          theme: TEST_THEME,
          hostEntry: hostReg.entry,
          bot: attachedBot,
          actorMemberId: "alex",
          canEdit: true,
          onRefreshBrain,
        }),
      );
    });
    const text = collectTextContent(renderer.root).join(" ");
    expect(findByTestIdUnique(renderer.root, "hub-binding-pill-attached")).toBeDefined();
    expect(findByTestIdUnique(renderer.root, "hub-binding-update-badge")).toBeDefined();
    expect(text).toContain("bp-release-conductor");
    expect(text).toContain("acme-studio-01");
    expect(text).not.toContain("2026-12-20T08:30:00.000Z");
    expect(text).toMatch(/Last synced:\s+(just now|\d+[mhd] ago)/);
    expect(text).toContain("a1b2c3d4");
    expect(text).toContain("99f8e7d6");
    expect(text).not.toContain("cdah_env_");
    expect(text).not.toContain("Authorization");
    expect(text).not.toContain("Bearer");
    expect(collectNativeViolations(renderer.root)).toEqual([]);
    await act(async () => renderer.unmount());

    const mockT = ((key: string, params?: Record<string, string | number>) =>
      params ? `${key}:${JSON.stringify(params)}` : key) as never;
    const baseNow = Date.parse("2026-12-22T12:00:00.000Z");
    expect(formatRelativeSyncTime("2026-12-22T11:59:45.000Z", mockT, baseNow)).toBe(
      "bots.relativeTimeJustNow",
    );
    expect(formatRelativeSyncTime("2026-12-22T11:57:00.000Z", mockT, baseNow)).toBe(
      'bots.relativeTimeMinutesAgo:{"count":3}',
    );
    expect(formatRelativeSyncTime("2026-12-22T10:00:00.000Z", mockT, baseNow)).toBe(
      'bots.relativeTimeHoursAgo:{"count":2}',
    );
    expect(formatRelativeSyncTime("2026-12-19T12:00:00.000Z", mockT, baseNow)).toBe(
      'bots.relativeTimeDaysAgo:{"count":3}',
    );
    expect(formatRelativeSyncTime("invalid-date", mockT, baseNow)).toBe("invalid-date");
    expect(formatRelativeSyncTime("2026-12-22T13:00:00.000Z", mockT, baseNow)).toBe(
      "2026-12-22T13:00:00.000Z",
    );
  });

  it("previews diff, blocks conflicts and unresolved markers, applies with two-step confirmation, handles stale_preview, and detaches", async () => {
    setPlatformOs("ios");
    const onRefreshBrain = vi.fn(async () => {});
    const conflictPreview = makeHubBlueprintPreviewOk({
      expectedDetailDigest: "deadbeef12345678",
      hasConflicts: true,
      soul: {
        status: "conflict",
        merged: "<<<<<<< LOCAL\nlocal rule\n=======\nremote rule\n>>>>>>> HUB",
        changedFromLocal: true,
        hasConflicts: true,
        conflicts: [
          {
            index: 0,
            baseLines: ["base rule"],
            localLines: ["local rule"],
            remoteLines: ["remote rule"],
            startLineInMerged: 1,
          },
        ],
        diffFromLocal: [
          { kind: "remove", text: "local rule" },
          { kind: "add", text: "remote rule" },
        ],
      },
      skills: {
        added: [
          {
            skill_id: "sk-1",
            skill_name: "changelog-lint",
            version_policy: "pinned",
            pinned_version: "1.0.0",
            resolved_version: "1.0.0",
            source: "acme-hub",
          },
        ],
        removed: [],
        changed: [],
        remote: [
          {
            skill_id: "sk-1",
            skill_name: "changelog-lint",
            version_policy: "pinned",
            pinned_version: "1.0.0",
            resolved_version: "1.0.0",
            source: "acme-hub",
          },
        ],
      },
    });
    const previewMock = vi
      .fn()
      .mockResolvedValueOnce(conflictPreview)
      .mockResolvedValueOnce(
        makeHubBlueprintPreviewOk({ expectedDetailDigest: "cafebabe87654321" }),
      );
    const applyMock = vi
      .fn()
      .mockResolvedValueOnce({
        status: "stale_preview" as const,
        expectedDetailDigest: "deadbeef12345678",
        actualDetailDigest: "cafebabe87654321",
      })
      .mockResolvedValueOnce({
        status: "ok" as const,
        applied: true,
        notModified: false,
        httpStatus: 200 as const,
        blueprintId: "bp-release-conductor",
        resolvedBlueprintId: 108,
        blueprintSlug: "release-conductor",
        blueprintName: "Acme Release Conductor",
        blueprintContentSha256: "cafebabe87654321",
        detailContentSha256: "cafebabe87654321",
        styleContentSha256: null,
        syncedAt: "2026-12-21T10:00:00.000Z",
        soulUpdated: true,
        agentsUpdated: false,
        soulStrategy: "resolved" as const,
        agentsStrategy: "merge" as const,
      });
    const detachMock = vi.fn(async () => ({
      ok: true,
      detached: true,
      alreadyDetached: false,
      binding: makeHubBinding({ state: "detached" }),
    }));

    const hostReg = makeBotHostRegistration({
      previewHubBlueprint: previewMock,
      applyHubBlueprint: applyMock,
      detachHubBinding: detachMock,
    });
    const bot = makeBotDefinition({ hubBinding: makeHubBinding() });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotHubBlueprintPanel, {
          theme: TEST_THEME,
          hostEntry: hostReg.entry,
          bot,
          actorMemberId: "alex",
          canEdit: true,
          onRefreshBrain,
        }),
      );
    });

    // Open preview modal
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-blueprint-preview-btn").props.onPress();
    });
    expect(previewMock).toHaveBeenCalledTimes(1);
    expect(findByTestIdUnique(renderer.root, "hub-preview-conflict-banner")).toBeDefined();
    expect(findByTestIdUnique(renderer.root, "hub-conflict-block-soul-0")).toBeDefined();
    expect(findByTestIdUnique(renderer.root, "hub-skills-advisory-card")).toBeDefined();
    expect(collectTextContent(renderer.root).join(" ")).toContain("Added 1");
    expect(collectNativeViolations(renderer.root)).toEqual([]);

    // Apply disabled while conflicted file uses 3-way merge
    expect(findByTestIdUnique(renderer.root, "hub-apply-open-confirm-btn").props.disabled).toBe(
      true,
    );

    // Switch soul to resolved editor — still blocked while conflict markers remain
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-strategy-soul-resolved").props.onPress();
    });
    expect(findByTestIdUnique(renderer.root, "hub-resolved-markers-warning-soul")).toBeDefined();
    expect(findByTestIdUnique(renderer.root, "hub-apply-open-confirm-btn").props.disabled).toBe(
      true,
    );

    // Remove conflict markers -> Apply unlocks
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-resolved-input-soul").props.onChangeText(
        "# Soul\nMerged cleanly.",
      );
    });
    expect(findAllByTestIdUnique(renderer.root, "hub-resolved-markers-warning-soul")).toHaveLength(
      0,
    );
    expect(findByTestIdUnique(renderer.root, "hub-apply-open-confirm-btn").props.disabled).toBe(
      false,
    );

    // Two-step confirmation -> hits stale_preview first
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-apply-open-confirm-btn").props.onPress();
    });
    expect(findByTestIdUnique(renderer.root, "hub-apply-confirm-box")).toBeDefined();
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-apply-confirm-submit").props.onPress();
    });
    expect(applyMock).toHaveBeenNthCalledWith(1, {
      botId: bot.id,
      actorMemberId: "alex",
      expectedDetailDigest: "deadbeef12345678",
      soulStrategy: "merge",
      agentsStrategy: "merge",
      resolvedSoulMarkdown: "# Soul\nMerged cleanly.",
      confirmed: true,
    });
    expect(findByTestIdUnique(renderer.root, "hub-apply-stale-notice")).toBeDefined();

    // One-click re-preview refreshes with forceRefresh: true
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-apply-stale-refresh-btn").props.onPress();
    });
    expect(previewMock).toHaveBeenNthCalledWith(2, {
      botId: bot.id,
      actorMemberId: "alex",
      forceRefresh: true,
    });

    // Confirm apply succeeds and refreshes brain
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-apply-open-confirm-btn").props.onPress();
    });
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-apply-confirm-submit").props.onPress();
    });
    expect(applyMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        expectedDetailDigest: "cafebabe87654321",
        confirmed: true,
      }),
    );
    expect(onRefreshBrain).toHaveBeenCalledTimes(1);

    // Detach confirmation flow
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-blueprint-detach-btn").props.onPress();
    });
    expect(findByTestIdUnique(renderer.root, "hub-detach-confirm-body")).toBeDefined();
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-detach-confirm-submit").props.onPress();
    });
    expect(detachMock).toHaveBeenCalledWith({
      botId: bot.id,
      actorMemberId: "alex",
      confirmed: true,
    });
    expect(onRefreshBrain).toHaveBeenCalledTimes(2);
    await act(async () => renderer.unmount());
  });

  it("handles 304 Not Modified with local divergence note and forceRefresh", async () => {
    const previewMock = vi
      .fn()
      .mockResolvedValueOnce(
        makeHubBlueprintPreviewOk({
          notModified: true,
          httpStatus: 304,
          localChangedFromBase: true,
          soul: {
            status: "unchanged",
            merged: "# Soul",
            changedFromLocal: false,
            hasConflicts: false,
            conflicts: [],
            diffFromLocal: [],
          },
        }),
      )
      .mockResolvedValueOnce(makeHubBlueprintPreviewOk({ notModified: false, httpStatus: 200 }));

    const hostReg = makeBotHostRegistration({ previewHubBlueprint: previewMock });
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotHubBlueprintPanel, {
          theme: TEST_THEME,
          hostEntry: hostReg.entry,
          bot: makeBotDefinition({ hubBinding: makeHubBinding() }),
          actorMemberId: "alex",
          canEdit: true,
          onRefreshBrain: async () => {},
        }),
      );
    });

    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-blueprint-preview-btn").props.onPress();
    });
    const text = collectTextContent(
      findByTestIdUnique(renderer.root, "hub-preview-not-modified"),
    ).join(" ");
    expect(text).toContain("304");
    expect(text).toContain("differ from the baseline");

    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-preview-force-refresh-btn").props.onPress();
    });
    expect(previewMock).toHaveBeenNthCalledWith(2, {
      botId: "ops-fixture-1",
      actorMemberId: "alex",
      forceRefresh: true,
    });
    await act(async () => renderer.unmount());
  });

  it("enforces read-only viewer permissions (preview allowed, apply/detach/promote hidden)", async () => {
    const previewMock = vi.fn(async () => makeHubBlueprintPreviewOk());
    const hostReg = makeBotHostRegistration({
      previewHubBlueprint: previewMock,
      applyHubBlueprint: vi.fn(),
      detachHubBinding: vi.fn(),
      promoteHubSkill: vi.fn(),
    });
    const bot = makeBotDefinition({ hubBinding: makeHubBinding() });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotHubBlueprintPanel, {
          theme: TEST_THEME,
          hostEntry: hostReg.entry,
          bot,
          actorMemberId: "viewer-1",
          canEdit: false,
          onRefreshBrain: async () => {},
        }),
      );
    });
    expect(findByTestIdUnique(renderer.root, "hub-blueprint-preview-btn")).toBeDefined();
    expect(findAllByTestIdUnique(renderer.root, "hub-blueprint-detach-btn")).toHaveLength(0);
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-blueprint-preview-btn").props.onPress();
    });
    expect(findAllByTestIdUnique(renderer.root, "hub-apply-open-confirm-btn")).toHaveLength(0);
    await act(async () => renderer.unmount());

    // Proposal card hides Promote when canEdit is false
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(EvolutionProposalItem, {
          theme: TEST_THEME,
          proposal: makeEvolutionProposal({ status: "accepted" }),
          canEdit: false,
          busy: false,
          onPromoteToHub: () => {},
        }),
      );
    });
    expect(findAllByTestIdUnique(renderer.root, "evolution-promote-evo-fixture-1")).toHaveLength(0);
    expect(findAllByTestIdUnique(renderer.root, "evolution-accept-evo-fixture-1")).toHaveLength(0);
    await act(async () => renderer.unmount());
  });

  it("gates Push to Hub PR strictly by isEvolutionProposalPromotableToHub across tabs", async () => {
    expect(
      isEvolutionProposalPromotableToHub({
        status: "accepted",
        target: "private_skill",
        skillId: "handoff-brief",
        targetPath: "SKILL.md",
      }),
    ).toBe(true);
    expect(
      isEvolutionProposalPromotableToHub({
        status: "accepted",
        target: "knowledge",
        skillId: null,
        targetPath: "knowledge/runbook.md",
      }),
    ).toBe(true);

    // Rejected, pending, forbidden targets, forbidden paths
    for (const invalid of [
      {
        status: "pending" as const,
        target: "private_skill" as const,
        skillId: "s",
        targetPath: "SKILL.md",
      },
      {
        status: "rejected" as const,
        target: "private_skill" as const,
        skillId: "s",
        targetPath: "SKILL.md",
      },
      {
        status: "accepted" as const,
        target: "soul" as const,
        skillId: null,
        targetPath: "SOUL.md",
      },
      {
        status: "accepted" as const,
        target: "agents" as const,
        skillId: null,
        targetPath: "AGENTS.md",
      },
      {
        status: "accepted" as const,
        target: "user_override" as const,
        skillId: null,
        targetPath: "USER.md",
      },
      {
        status: "accepted" as const,
        target: "private_skill" as const,
        skillId: null,
        targetPath: "SKILL.md",
      },
      {
        status: "accepted" as const,
        target: "knowledge" as const,
        skillId: null,
        targetPath: "MEMORY.md",
      },
      {
        status: "accepted" as const,
        target: "knowledge" as const,
        skillId: null,
        targetPath: "USER.md",
      },
      {
        status: "accepted" as const,
        target: "knowledge" as const,
        skillId: null,
        targetPath: "memory/2026.md",
      },
      {
        status: "accepted" as const,
        target: "knowledge" as const,
        skillId: null,
        targetPath: "profiles/alice.md",
      },
      {
        status: "accepted" as const,
        target: "knowledge" as const,
        skillId: null,
        targetPath: "../secret.md",
      },
      {
        status: "accepted" as const,
        target: "knowledge" as const,
        skillId: null,
        targetPath: "knowledge/file.txt",
      },
    ]) {
      expect(isEvolutionProposalPromotableToHub(invalid)).toBe(false);
    }

    const hostReg = makeBotHostRegistration({ promoteHubSkill: vi.fn() });
    const bot = makeBotDefinition({ hubBinding: makeHubBinding() });
    const proposals = [
      makeEvolutionProposal({
        proposalId: "evo-ok-skill",
        target: "private_skill",
        skillId: "handoff-brief",
        status: "accepted",
      }),
      makeEvolutionProposal({
        proposalId: "evo-ok-know",
        target: "knowledge",
        skillId: null,
        targetPath: "knowledge/runbook.md",
        status: "accepted",
      }),
      makeEvolutionProposal({
        proposalId: "evo-pending-skill",
        target: "private_skill",
        skillId: "handoff-brief",
        status: "pending",
      }),
      makeEvolutionProposal({
        proposalId: "evo-rejected-skill",
        target: "private_skill",
        skillId: "handoff-brief",
        status: "rejected",
      }),
      makeEvolutionProposal({
        proposalId: "evo-bad-soul",
        target: "soul",
        skillId: null,
        status: "accepted",
      }),
      makeEvolutionProposal({
        proposalId: "evo-bad-mem",
        target: "knowledge",
        skillId: null,
        targetPath: "MEMORY.md",
        status: "accepted",
      }),
      makeEvolutionProposal({
        proposalId: "evo-bad-profile",
        target: "knowledge",
        skillId: null,
        targetPath: "profiles/alex.md",
        status: "accepted",
      }),
    ];

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotSkillsTriggersPanels, {
          activeTab: "skills",
          theme: TEST_THEME,
          hostEntry: hostReg.entry,
          bot,
          actorMemberId: "alex",
          canEdit: true,
          skills: [SAMPLE_PRIVATE_SKILL],
          evolutionProposals: proposals,
          configuredSecretKeys: [],
          recentRuns: [],
          onRefreshBrain: async () => {},
        }),
      );
    });
    expect(findByTestIdUnique(renderer.root, "hub-promotable-proposals-section")).toBeDefined();
    expect(findByTestIdUnique(renderer.root, "evolution-promote-evo-ok-skill")).toBeDefined();
    expect(findByTestIdUnique(renderer.root, "evolution-promote-evo-ok-know")).toBeDefined();
    expect(findAllByTestIdUnique(renderer.root, "evolution-accept-evo-ok-skill")).toHaveLength(0);
    expect(
      findAllByTestIdUnique(renderer.root, "evolution-promote-evo-pending-skill"),
    ).toHaveLength(0);
    expect(
      findAllByTestIdUnique(renderer.root, "evolution-promote-evo-rejected-skill"),
    ).toHaveLength(0);
    expect(findAllByTestIdUnique(renderer.root, "evolution-promote-evo-bad-soul")).toHaveLength(0);
    expect(findAllByTestIdUnique(renderer.root, "evolution-promote-evo-bad-mem")).toHaveLength(0);
    expect(findAllByTestIdUnique(renderer.root, "evolution-promote-evo-bad-profile")).toHaveLength(
      0,
    );
    await act(async () => renderer.unmount());

    // Knowledge tab shows only eligible accepted knowledge proposals
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotKnowledgePanel, {
          theme: TEST_THEME,
          hostEntry: hostReg.entry,
          bot,
          actorMemberId: "alex",
          canEdit: true,
          knowledgeDocs: [],
          mcpTemplates: [],
          evolutionProposals: proposals,
          skills: [SAMPLE_PRIVATE_SKILL],
          onRefreshBrain: async () => {},
          onResolveEvolution: async () => {},
        }),
      );
    });
    expect(findByTestIdUnique(renderer.root, "hub-promotable-knowledge-section")).toBeDefined();
    const knowledgeToggle = findByTestIdUnique(renderer.root, "hub-promotable-knowledge-toggle");
    expect(knowledgeToggle.props.accessibilityState?.expanded).toBe(false);
    expect(findAllByTestIdUnique(renderer.root, "evolution-promote-evo-ok-know")).toHaveLength(0);

    await act(async () => {
      knowledgeToggle.props.onPress();
    });
    expect(findByTestIdUnique(renderer.root, "evolution-promote-evo-ok-know")).toBeDefined();
    expect(findAllByTestIdUnique(renderer.root, "evolution-promote-evo-bad-mem")).toHaveLength(0);
    expect(findAllByTestIdUnique(renderer.root, "evolution-promote-evo-ok-skill")).toHaveLength(0);
    await act(async () => renderer.unmount());
  });

  it("handles scripts confirmation gate and renders PR URL, staged_hub_local, 422 rejected_hub, 409 conflict, and reactive blocked_local", async () => {
    setPlatformOs("ios");
    const bot = makeBotDefinition({ hubBinding: makeHubBinding() });
    const skillProposal = makeEvolutionProposal({
      proposalId: "evo-script-1",
      target: "private_skill",
      skillId: "handoff-brief",
      status: "accepted",
    });

    const promoteMock = vi
      .fn()
      .mockResolvedValueOnce({
        status: "ok" as const,
        httpStatus: 200 as const,
        promoteStatus: "pr_opened",
        deduplicated: false,
        candidateId: "cand_1",
        stagedSkillId: null,
        skillSlug: "handoff-brief",
        contentHash: "hash_1",
        sourceId: 7,
        branch: "promote/handoff-brief",
        commitSha: "abc123",
        prUrl: "https://git.acme.example/acme/team-skills/pulls/48",
        prNumber: 48,
        manualHint: null,
        warnings: [],
      })
      .mockResolvedValueOnce({
        status: "ok" as const,
        httpStatus: 200 as const,
        promoteStatus: "pr_opened",
        deduplicated: false,
        candidateId: "cand_1b",
        stagedSkillId: null,
        skillSlug: "handoff-brief",
        contentHash: "hash_1b",
        sourceId: 7,
        branch: "promote/handoff-brief",
        commitSha: "abc124",
        prUrl: "javascript:alert(1)",
        prNumber: 49,
        manualHint: null,
        warnings: [],
      })
      .mockResolvedValueOnce({
        status: "ok" as const,
        httpStatus: 202 as const,
        promoteStatus: "staged_hub_local",
        deduplicated: true,
        candidateId: "cand_2",
        stagedSkillId: "stg_2",
        skillSlug: "handoff-brief",
        contentHash: "hash_2",
        sourceId: null,
        branch: null,
        commitSha: null,
        prUrl: null,
        prNumber: null,
        manualHint: "Open Hub to attach a repository source.",
        warnings: [],
      })
      .mockResolvedValueOnce({
        status: "rejected_hub" as const,
        httpStatus: 422 as const,
        code: "SECURITY_GATE_REJECTED",
        candidateId: "cand_3",
        diagnostics: [
          {
            file: "scripts/verify-handoff.sh",
            path: "scripts/verify-handoff.sh",
            code: "SECRET_DETECTED",
            category: "secret",
            line: 12,
            message: "Possible credential pattern detected (value redacted).",
          },
        ],
      })
      .mockResolvedValueOnce({
        status: "conflict" as const,
        httpStatus: 409 as const,
        code: "CANDIDATE_CONFLICT",
        candidateId: "cand_4",
        stagedSkillId: "stg_4",
      })
      .mockResolvedValueOnce({
        status: "blocked_local" as const,
        code: "SCRIPTS_CONFIRMATION_REQUIRED",
        error: "Confirm script files before upload.",
        diagnostics: [],
        categories: ["scripts"],
        scriptPaths: ["scripts/reactive-check.sh"],
      });

    const hostReg = makeBotHostRegistration({ promoteHubSkill: promoteMock });
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotHubPromoteModal, {
          open: true,
          theme: TEST_THEME,
          hostEntry: hostReg.entry,
          bot,
          actorMemberId: "alex",
          proposal: skillProposal,
          skills: [SAMPLE_PRIVATE_SKILL],
          onClose: () => {},
        }),
      );
    });

    // Proactive scripts gate disables submit until checked
    expect(findByTestIdUnique(renderer.root, "hub-promote-scripts-gate")).toBeDefined();
    expect(findByTestIdUnique(renderer.root, "hub-promote-submit-btn").props.disabled).toBe(true);
    expect(collectNativeViolations(renderer.root)).toEqual([]);

    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-promote-confirm-scripts-toggle").props.onPress();
    });
    expect(findByTestIdUnique(renderer.root, "hub-promote-submit-btn").props.disabled).toBe(false);

    // 1. Clickable Git PR URL
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-promote-submit-btn").props.onPress();
    });
    expect(promoteMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        botId: bot.id,
        actorMemberId: "alex",
        proposalId: "evo-script-1",
        confirmScripts: true,
        confirmed: true,
      }),
    );
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-promote-pr-url-btn").props.onPress();
    });
    expect(openExternalUrlMock).toHaveBeenCalledWith(
      "https://git.acme.example/acme/team-skills/pulls/48",
    );

    // 1b. Non-HTTP PR URL is rendered as plain text and not clickable
    openExternalUrlMock.mockClear();
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-promote-submit-btn").props.onPress();
    });
    expect(findByTestIdUnique(renderer.root, "hub-promote-result-pr")).toBeDefined();
    expect(findAllByTestIdUnique(renderer.root, "hub-promote-pr-url-btn")).toHaveLength(0);
    expect(
      collectTextContent(findByTestIdUnique(renderer.root, "hub-promote-result-pr")).join(" "),
    ).toContain("javascript:alert(1)");
    expect(openExternalUrlMock).not.toHaveBeenCalled();

    // 2. staged_hub_local
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-promote-submit-btn").props.onPress();
    });
    expect(
      collectTextContent(findByTestIdUnique(renderer.root, "hub-promote-result-staged")).join(" "),
    ).toContain("staged_hub_local");

    // 3. 422 rejected_hub sanitized diagnostics
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-promote-submit-btn").props.onPress();
    });
    const rejText = collectTextContent(
      findByTestIdUnique(renderer.root, "hub-promote-result-rejected"),
    ).join(" ");
    expect(rejText).toContain("422");
    expect(rejText).toContain("SECRET_DETECTED");
    expect(rejText).toContain("scripts/verify-handoff.sh:12");
    expect(rejText).not.toContain("cdah_env_");

    // 4. 409 conflict
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-promote-submit-btn").props.onPress();
    });
    const confText = collectTextContent(
      findByTestIdUnique(renderer.root, "hub-promote-result-conflict"),
    ).join(" ");
    expect(confText).toContain("409");
    expect(confText).toContain("CANDIDATE_CONFLICT");

    await act(async () => renderer.unmount());

    // 5. Reactive blocked_local SCRIPTS_CONFIRMATION_REQUIRED when no proactive scripts known
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotHubPromoteModal, {
          open: true,
          theme: TEST_THEME,
          hostEntry: hostReg.entry,
          bot,
          actorMemberId: "alex",
          proposal: makeEvolutionProposal({
            proposalId: "evo-reactive-1",
            target: "private_skill",
            skillId: "unknown-skill",
            status: "accepted",
          }),
          skills: [],
          onClose: () => {},
        }),
      );
    });
    expect(findAllByTestIdUnique(renderer.root, "hub-promote-scripts-gate")).toHaveLength(0);
    await act(async () => {
      findByTestIdUnique(renderer.root, "hub-promote-submit-btn").props.onPress();
    });
    expect(findByTestIdUnique(renderer.root, "hub-promote-result-blocked-local")).toBeDefined();
    expect(findByTestIdUnique(renderer.root, "hub-promote-scripts-gate")).toBeDefined();
    expect(findByTestIdUnique(renderer.root, "hub-promote-submit-btn").props.disabled).toBe(true);
    await act(async () => renderer.unmount());
  });
});
