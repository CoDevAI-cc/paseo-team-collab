import { describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import { WorkspaceHandoffBriefSchema } from "../shared/contracts.js";
import { makeWorkspaceKey, type SidebarWorkspaceItem } from "../shared/sidebar-model.js";
import { buildWorkspaceDetailModel } from "../shared/workspace-detail-model.js";

function lookupMessage(key: string, params?: Record<string, string | number>): string {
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

const TEST_COLORS = {
  foreground: "#fafafa",
  foregroundMuted: "#a1a1aa",
  accent: "#3b82f6",
  statusWarning: "#f59e0b",
  statusDanger: "#ef4444",
  statusSuccess: "#22c55e",
  ownerColor: "#38bdf8",
  mergedStatusColor: "#a855f7",
};

function makeItem(overrides: Partial<SidebarWorkspaceItem> = {}): SidebarWorkspaceItem {
  return {
    key: makeWorkspaceKey("m4", "ws_1"),
    hostId: "m4",
    hostName: "Mac mini M4",
    workspaceId: "ws_1",
    teamCollabEnabledOnHost: true,
    title: "Fix popup auto open",
    projectName: "paseo-team-collab",
    branch: "feat/popup-fix",
    cwd: "/Users/acme/repo/.worktrees/ws_1",
    projectKind: "git",
    isWorktree: true,
    gitStateKnown: true,
    gitDirty: false,
    gitAhead: 0,
    gitBehind: 0,
    owner: {
      id: "alice",
      name: "Alice Chen",
      email: "alice@acme.dev",
      kind: "member",
      assignedAt: "2026-12-01T00:00:00.000Z",
    },
    agentStatus: "idle",
    runningAgentCount: 0,
    labels: ["@alice", "backend", "p1"],
    createdAtMs: 1_000,
    lastActivityAtMs: 5_000,
    pinned: false,
    ...overrides,
  };
}

describe("buildWorkspaceDetailModel", () => {
  it("omits healthy/idle/empty boilerplate and inline-duplicated git, PR, and visible labels", () => {
    const model = buildWorkspaceDetailModel({
      item: makeItem({
        changeRequest: {
          forgeKind: "github",
          number: 42,
          url: "https://git.acme.dev/pulls/42",
          title: null,
          state: "open",
          checksStatus: "success",
          reviewDecision: null,
          hasConflict: false,
          isAuthoritative: true,
        },
        linkedIssues: [
          { kind: "issue", number: 12, label: "#12", url: "https://git.acme.dev/issues/12" },
        ],
      }),
      showHostBadge: false,
      densityMode: "standard",
      labelLimit: "2",
      nowMs: 61_000,
      colors: TEST_COLORS,
      t: lookupMessage,
      formatDuration: (ms) => `${Math.floor(ms / 1000)}s`,
      formatCompactNumber: (n) => String(n),
      formatUsd: (v) => `$${v.toFixed(2)}`,
    });

    expect(model.subtitle).toBe("Alice Chen (@alice) · alice@acme.dev · Worktree");
    expect(model.alerts).toEqual([]);
    // Only path + duration should remain when git is clean, agent is idle, usage is empty,
    // PR has no extra title/review beyond inline badge, and issue <= 3 is inline.
    expect(model.rows.map((r) => r.id)).toEqual(["path", "duration"]);
    // "alice" is filtered as owner duplicate; "backend" & "p1" fit in labelLimit="2", so 0 overflow labels
    expect(model.overflowLabels).toEqual([]);
    expect(model.emptyHint).toBeNull();
  });

  it("surfaces blocking alerts, git deltas, combined usage/duration, clickable links without raw URLs, and overflow labels", () => {
    const openUrl = vi.fn();
    const copyPath = vi.fn();
    const copyBranch = vi.fn();

    const model = buildWorkspaceDetailModel({
      item: makeItem({
        owner: null,
        guard: {
          workspaceId: "ws_1",
          isWorktree: false,
          isSharedMainCheckout: true,
          commitPushBlocked: true,
          blockReason: "unclaimed_workspace",
        },
        isWorktree: false,
        gitDirty: true,
        gitAhead: 2,
        gitBehind: 1,
        diffStat: { additions: 80, deletions: 12 },
        agentStatus: "running",
        runningAgentCount: 2,
        runningSubagentCount: 1,
        runningAgentSummary: "Claude 4.5",
        thinkingLabel: "High",
        currentModeId: "plan",
        usage: {
          workspaceId: "ws_1",
          turns: 14,
          inputTokens: 12000,
          cachedInputTokens: 0,
          outputTokens: 3400,
          totalCostUsd: 1.45,
          todayCostUsd: 0.45,
          commitCount: 0,
          lastTurnAt: null,
          totalDurationMs: 90_000,
        },
        changeRequest: {
          forgeKind: "github",
          number: 77,
          url: "https://git.acme.dev/pulls/77",
          title: "Refactor detail card",
          state: "open",
          checksStatus: "failure",
          reviewDecision: "changes_requested",
          hasConflict: true,
          isAuthoritative: true,
        },
        linkedIssues: [
          { kind: "issue", number: 1, label: "#1", url: "https://git.acme.dev/issues/1" },
          { kind: "issue", number: 2, label: "#2", url: "https://git.acme.dev/issues/2" },
          { kind: "issue", number: 3, label: "#3", url: "https://git.acme.dev/issues/3" },
          { kind: "issue", number: 4, label: "#4", url: "https://git.acme.dev/issues/4" },
        ],
        servicePorts: [
          { scriptName: "web", port: 5173, proxyUrl: "https://p.acme.dev", status: "healthy" },
        ],
        triage: {
          permissionCount: 0,
          questionCount: 0,
          errorCount: 0,
          liveIssueCount: 0,
          unreadCount: 1,
          delegatedRunningCount: 0,
          totalActionableCount: 1,
          topUrgencyBadge: { kind: "unread", tone: "accent", count: 1 },
          cacheWarmth: null,
          handoff: WorkspaceHandoffBriefSchema.parse({
            workspaceId: "ws_1",
            handoffId: "h_1",
            status: "handed_off",
            previousOwnerName: "Bob",
            resultSummary: "Needs review",
            prUrl: "https://git.acme.dev/pulls/77",
            changedFiles: {
              totalFiles: 3,
              files: ["a.ts", "b.ts", "c.ts"],
              editCount: 3,
              shellCount: 0,
            },
          }),
          budgetStatus: null,
        },
        labels: ["backend", "frontend", "urgent"],
      }),
      showHostBadge: true,
      densityMode: "standard",
      labelLimit: "2",
      nowMs: 121_000,
      colors: TEST_COLORS,
      t: lookupMessage,
      formatDuration: (ms) => `${Math.floor(ms / 1000)}s`,
      formatCompactNumber: (n) => String(n),
      formatUsd: (v) => `$${v.toFixed(2)}`,
      onCopyPath: copyPath,
      onCopyBranch: copyBranch,
      onOpenUrl: openUrl,
    });

    expect(model.subtitle).toContain("Unclaimed · Mac mini M4 · Shared dir");
    expect(model.alerts.map((a) => a.id)).toEqual(["guard-blocked", "pr-attention"]);
    expect(model.alerts[1].actionLabel).toBe("Open");
    model.alerts[1].onAction?.();
    expect(openUrl).toHaveBeenCalledWith("https://git.acme.dev/pulls/77");

    expect(model.rows.map((r) => r.id)).toEqual([
      "path",
      "git",
      "agent",
      "usage",
      "links",
      "ports",
      "handoff",
    ]);

    const gitRow = model.rows.find((r) => r.id === "git")!;
    expect(gitRow.value).toContain("feat/popup-fix");
    expect(gitRow.value).toContain("↑2 · ↓1 · +80 / -12");
    gitRow.copyAction?.onCopy();
    expect(copyBranch).toHaveBeenCalledTimes(1);

    const linksRow = model.rows.find((r) => r.id === "links")!;
    expect(linksRow.links?.map((l) => l.id)).toEqual(["pr", "issue:issue:4"]);
    expect(linksRow.value).toBeUndefined();

    const handoffRow = model.rows.find((r) => r.id === "handoff")!;
    expect(handoffRow.subvalue).not.toContain("https://git.acme.dev/pulls/77");

    expect(model.overflowLabels).toEqual(["urgent"]);
  });

  it("restores hidden inline fields in compact mode and renders emptyHint when completely blank", () => {
    const compactModel = buildWorkspaceDetailModel({
      item: makeItem({
        labels: ["@alice", "backend", "p1"],
      }),
      showHostBadge: false,
      densityMode: "compact",
      nowMs: 61_000,
      colors: TEST_COLORS,
      t: lookupMessage,
      formatDuration: (ms) => `${Math.floor(ms / 1000)}s`,
      formatCompactNumber: (n) => String(n),
      formatUsd: (v) => `$${v.toFixed(2)}`,
    });

    expect(compactModel.rows.some((r) => r.id === "git")).toBe(true);
    expect(compactModel.overflowLabels).toEqual(["backend", "p1"]);

    const blankModel = buildWorkspaceDetailModel({
      item: makeItem({
        projectKind: "directory",
        gitStateKnown: false,
        cwd: null,
        branch: null,
        projectName: null,
        labels: [],
        createdAtMs: 0,
      }),
      showHostBadge: false,
      densityMode: "standard",
      nowMs: 61_000,
      colors: TEST_COLORS,
      t: lookupMessage,
      formatDuration: (ms) => `${Math.floor(ms / 1000)}s`,
      formatCompactNumber: (n) => String(n),
      formatUsd: (v) => `$${v.toFixed(2)}`,
    });

    expect(blankModel.rows).toEqual([]);
    expect(blankModel.emptyHint).toBe("No extra status or details");
  });

  it("includes dispatched-bot detail row listing primary and secondary bots", () => {
    const model = buildWorkspaceDetailModel({
      item: makeItem({
        botAttribution: {
          primaryBotId: "qa-triage",
          primaryBot: {
            botId: "qa-triage",
            name: "QA Triage",
            shortName: "QA",
            color: "emerald",
            isInitial: false,
            hasActiveAgent: true,
            hasActiveTask: false,
            activeAtMs: 5_000,
            firstSeenAtMs: 2_000,
            lastActivityAtMs: 5_000,
          },
          otherBots: [
            {
              botId: "release-conductor",
              name: "Release Conductor",
              shortName: "RC",
              color: "indigo",
              isInitial: true,
              hasActiveAgent: false,
              hasActiveTask: false,
              activeAtMs: 0,
              firstSeenAtMs: 1_000,
              lastActivityAtMs: 1_000,
            },
          ],
          allBots: [
            {
              botId: "qa-triage",
              name: "QA Triage",
              shortName: "QA",
              color: "emerald",
              isInitial: false,
              hasActiveAgent: true,
              hasActiveTask: false,
              activeAtMs: 5_000,
              firstSeenAtMs: 2_000,
              lastActivityAtMs: 5_000,
            },
            {
              botId: "release-conductor",
              name: "Release Conductor",
              shortName: "RC",
              color: "indigo",
              isInitial: true,
              hasActiveAgent: false,
              hasActiveTask: false,
              activeAtMs: 0,
              firstSeenAtMs: 1_000,
              lastActivityAtMs: 1_000,
            },
          ],
          isSystemBotFallback: false,
        },
      }),
      showHostBadge: false,
      densityMode: "standard",
      nowMs: 61_000,
      colors: TEST_COLORS,
      t: lookupMessage,
      formatDuration: (ms) => `${Math.floor(ms / 1000)}s`,
      formatCompactNumber: (n) => String(n),
      formatUsd: (v) => `$${v.toFixed(2)}`,
    });

    const botRow = model.rows.find((r) => r.id === "dispatched-bot");
    expect(botRow).toBeDefined();
    expect(botRow?.value).toContain("QA Triage");
    expect(botRow?.subvalue).toContain("Release Conductor");

    const deletedModel = buildWorkspaceDetailModel({
      item: makeItem({
        botAttribution: {
          primaryBotId: "old-bot",
          primaryBot: {
            botId: "old-bot",
            name: "Old Bot",
            shortName: "Old",
            color: null,
            isInitial: true,
            hasActiveAgent: false,
            hasActiveTask: false,
            activeAtMs: 0,
            firstSeenAtMs: 1_000,
            lastActivityAtMs: 1_000,
            isDeleted: true,
          },
          otherBots: [],
          allBots: [
            {
              botId: "old-bot",
              name: "Old Bot",
              shortName: "Old",
              color: null,
              isInitial: true,
              hasActiveAgent: false,
              hasActiveTask: false,
              activeAtMs: 0,
              firstSeenAtMs: 1_000,
              lastActivityAtMs: 1_000,
              isDeleted: true,
            },
          ],
          isSystemBotFallback: false,
        },
      }),
      showHostBadge: false,
      densityMode: "standard",
      nowMs: 61_000,
      colors: TEST_COLORS,
      t: lookupMessage,
      formatDuration: (ms) => `${Math.floor(ms / 1000)}s`,
      formatCompactNumber: (n) => String(n),
      formatUsd: (v) => `$${v.toFixed(2)}`,
    });
    expect(deletedModel.rows.find((r) => r.id === "dispatched-bot")?.value).toBe(
      "Old Bot (deleted) (initial)",
    );
  });

  it("invokes each detail issue and service port onPress callback with its own URL", () => {
    const openUrl = vi.fn();
    const model = buildWorkspaceDetailModel({
      item: makeItem({
        linkedIssues: [
          { kind: "issue", number: 1, label: "#1", url: "https://git.acme.dev/issues/1" },
          { kind: "issue", number: 2, label: "#2", url: "https://git.acme.dev/issues/2" },
          { kind: "issue", number: 3, label: "#3", url: "https://git.acme.dev/issues/3" },
          { kind: "issue", number: 4, label: "#4", url: "https://git.acme.dev/issues/4" },
          { kind: "issue", number: 5, label: "#5", url: "https://git.acme.dev/issues/5" },
        ],
        servicePorts: [
          { scriptName: "web", port: 5173, proxyUrl: "https://web.acme.dev", status: "healthy" },
          { scriptName: "api", port: 8080, proxyUrl: "https://api.acme.dev", status: "running" },
          { scriptName: "docs", port: 4000, proxyUrl: "https://docs.acme.dev", status: "error" },
        ],
      }),
      showHostBadge: false,
      densityMode: "standard",
      nowMs: 61_000,
      colors: TEST_COLORS,
      t: lookupMessage,
      formatDuration: (ms) => `${Math.floor(ms / 1000)}s`,
      formatCompactNumber: (n) => String(n),
      formatUsd: (v) => `$${v.toFixed(2)}`,
      onOpenUrl: openUrl,
    });

    const linksRow = model.rows.find((r) => r.id === "links")!;
    expect(linksRow.links?.map((l) => l.id)).toEqual(["issue:issue:4", "issue:issue:5"]);
    for (const link of linksRow.links ?? []) {
      link.onPress();
    }
    expect(openUrl.mock.calls.map(([url]) => url)).toEqual([
      "https://git.acme.dev/issues/4",
      "https://git.acme.dev/issues/5",
    ]);

    openUrl.mockClear();

    const portsRow = model.rows.find((r) => r.id === "ports")!;
    expect(portsRow.links?.map((l) => l.id)).toEqual([
      "port:web:5173",
      "port:api:8080",
      "port:docs:4000",
    ]);
    for (const link of portsRow.links ?? []) {
      link.onPress();
    }
    expect(openUrl.mock.calls.map(([url]) => url)).toEqual([
      "https://web.acme.dev",
      "https://api.acme.dev",
      "https://docs.acme.dev",
    ]);
  });

  it("distinguishes waiting_permission and needs_input agent status copy", () => {
    const baseColors = {
      foreground: "#111",
      foregroundMuted: "#666",
      accent: "#3b82f6",
      statusWarning: "#f59e0b",
      statusDanger: "#ef4444",
      statusSuccess: "#10b981",
      ownerColor: "#2563eb",
      mergedStatusColor: "#7c3aed",
    };
    const permModel = buildWorkspaceDetailModel({
      item: makeItem({ agentStatus: "waiting_permission" }),
      showHostBadge: false,
      densityMode: "standard",
      nowMs: 1_700_000_000_000,
      colors: baseColors,
      t: (key) => key,
      formatDuration: () => "1m",
      formatCompactNumber: (n) => String(n),
      formatUsd: (v) => `$${v.toFixed(2)}`,
    });
    const replyModel = buildWorkspaceDetailModel({
      item: makeItem({ agentStatus: "needs_input" }),
      showHostBadge: false,
      densityMode: "standard",
      nowMs: 1_700_000_000_000,
      colors: baseColors,
      t: (key) => key,
      formatDuration: () => "1m",
      formatCompactNumber: (n) => String(n),
      formatUsd: (v) => `$${v.toFixed(2)}`,
    });

    expect(permModel.rows.find((r) => r.id === "agent")?.value).toBe(
      "sidebarRow.detailAgentWaitingPermission",
    );
    expect(replyModel.rows.find((r) => r.id === "agent")?.value).toBe(
      "sidebarRow.detailAgentNeedsInput",
    );
  });
});
