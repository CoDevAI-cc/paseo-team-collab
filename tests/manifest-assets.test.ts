// @vitest-environment node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BotRuntimeSummarySchema,
  BotTaskDelegationRunSchema,
  BotTaskDetailSchema,
  BotTaskRecordSchema,
  CacheWarmthEntrySchema,
  HostModelRoutingSettingsSchema,
  RosterMemberStatusSchema,
  SavedSidebarViewSchema,
  teamCollabAuditQueryRpc,
  teamCollabBotsBrainReadRpc,
  teamCollabBotsEvolutionListHistoryRpc,
  teamCollabBotsEvolutionListPendingRpc,
  teamCollabBotsTaskFlowRpc,
  teamCollabBotsTopologyRpc,
  teamCollabHandoffCrossHostProbeRpc,
  teamCollabHandoffDetailRpc,
  teamCollabModelRoutingPoolInspectRpc,
  teamCollabModelRoutingPreviewRpc,
  teamCollabSidebarSnapshotRpc,
  teamCollabTriageSnapshotRpc,
  teamCollabUsageQueryRpc,
} from "../shared/contracts.js";
import {
  buildShowcaseAuditOutput,
  buildShowcaseBotBrain,
  buildShowcaseBotTaskDetail,
  buildShowcaseBotTaskFlow,
  buildShowcaseBotTopology,
  buildShowcaseCrossHostProbe,
  buildShowcaseEvolutionHistory,
  buildShowcaseModelRoutingPoolInspect,
  buildShowcaseModelRoutingPreview,
  buildShowcasePendingEvolutions,
  buildShowcaseSidebarSnapshot,
  buildShowcaseTriageSnapshot,
  buildShowcaseUsageOutput,
  SHOWCASE_BOTS,
  SHOWCASE_BOT_TASKS,
  SHOWCASE_CACHE_WARMTH,
  SHOWCASE_HANDOFF_DETAIL,
  SHOWCASE_HOST_MODEL_ROUTING_SETTINGS,
  SHOWCASE_HOSTS,
  SHOWCASE_LEGACY_UNLINKED_DELEGATIONS,
  SHOWCASE_MEMBERS,
  SHOWCASE_ROSTER_MEMBERS,
  SHOWCASE_SAVED_VIEWS,
} from "../preview/showcase.js";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readJson<T>(relPath: string): T {
  return JSON.parse(readFileSync(path.join(pluginRoot, relPath), "utf8")) as T;
}

function collectFiles(directory: string, exts?: RegExp): string[] {
  if (!existsSync(directory)) return [];
  const results: string[] = [];
  for (const name of readdirSync(directory)) {
    const fullPath = path.join(directory, name);
    if (statSync(fullPath).isDirectory()) {
      results.push(...collectFiles(fullPath, exts));
    } else if (!exts || exts.test(name)) {
      results.push(fullPath);
    }
  }
  return results;
}

describe("manifest, assets, version, and overview compliance", () => {
  it("declares valid local icon and media screenshots in paseo-plugin.json", () => {
    const manifest = readJson<{
      id: string;
      icon?: string;
      media?: string[];
      requirements?: { paseo?: string };
    }>("paseo-plugin.json");

    expect(manifest.icon).toBe("assets/logo.png");
    expect(existsSync(path.join(pluginRoot, manifest.icon!))).toBe(true);
    expect(existsSync(path.join(pluginRoot, "assets/logo.svg"))).toBe(true);
    expect(existsSync(path.join(pluginRoot, "assets/logo-mono.svg"))).toBe(true);

    expect(Array.isArray(manifest.media)).toBe(true);
    expect((manifest.media ?? []).length).toBeGreaterThanOrEqual(1);
    for (const item of manifest.media ?? []) {
      expect(item.startsWith("assets/screenshots/")).toBe(true);
      expect(item).toMatch(/\.(png|jpe?g|webp|gif)$/i);
      const abs = path.join(pluginRoot, item);
      expect(existsSync(abs)).toBe(true);
      expect(statSync(abs).size).toBeGreaterThan(1024);
    }
  });

  it("includes runtime entries, overviews, and assets in package.json files", () => {
    const pkg = readJson<{
      version: string;
      files: string[];
    }>("package.json");

    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
    for (const required of [
      "paseo-plugin.json",
      "OVERVIEW.md",
      "OVERVIEW.*.md",
      "assets/",
      "index.client.tsx",
      "index.server.ts",
      "client/",
      "server/",
      "shared/",
    ]) {
      expect(pkg.files).toContain(required);
    }
    expect(pkg.files).not.toContain("preview/");
    expect(pkg.files).not.toContain("tests/");
  });

  it("keeps README version badges aligned with package.json version", () => {
    const pkg = readJson<{ version: string }>("package.json");
    const badgeVersion = pkg.version.replaceAll("-", "--");
    for (const readmeName of ["README.md", "README.zh-CN.md"]) {
      const text = readFileSync(path.join(pluginRoot, readmeName), "utf8");
      expect(text).toContain(`version-${badgeVersion}-`);
    }
  });

  it("keeps OVERVIEW files compliant with Paseo Registry validator rules", () => {
    const forbidden = /\b(paseo\s+plugin\s+add|npm\s+install|npm\s+i)\b/i;
    for (const file of ["OVERVIEW.md", "OVERVIEW.zh-CN.md"]) {
      const content = readFileSync(path.join(pluginRoot, file), "utf8");
      expect(content).not.toMatch(forbidden);
    }
  });

  it("keeps preview showcase data 100% fictional and free of personal paths or credentials", () => {
    const filesToScan = [
      ...collectFiles(path.join(pluginRoot, "preview")),
      ...collectFiles(path.join(pluginRoot, "assets"), /\.svg$/i),
      ...collectFiles(path.join(pluginRoot, "docs"), /\.md$/i),
      path.join(pluginRoot, "AGENTS.md"),
      path.join(pluginRoot, "README.md"),
      path.join(pluginRoot, "README.zh-CN.md"),
      path.join(pluginRoot, "OVERVIEW.md"),
      path.join(pluginRoot, "OVERVIEW.zh-CN.md"),
      path.join(pluginRoot, "RELEASING.md"),
    ];

    // Generic structural checks: disallow non-fictional home dirs and real credential formats.
    const genericSecretPatterns = [
      /\/Users\/(?!dev\b)[^/\s"'`<>]+/i,
      /\/home\/(?!dev\b|runner\b)[^/\s"'`<>]+/i,
      /\bghp_[A-Za-z0-9]{20,}\b/,
      /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
      /\bglpat-[A-Za-z0-9_-]{16,}\b/,
      /\bsk-[A-Za-z0-9]{20,}\b/,
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    ];

    for (const file of filesToScan) {
      const text = readFileSync(file, "utf8");
      const rel = path.relative(pluginRoot, file);
      for (const pattern of genericSecretPatterns) {
        expect(text, `${rel} matched ${pattern}`).not.toMatch(pattern);
      }
    }

    // Strict allowlist on fictional showcase identities and hosts.
    expect(SHOWCASE_HOSTS.map((h) => h.serverId)).toEqual(["mac-studio-01", "linux-runner-eu"]);
    for (const member of SHOWCASE_MEMBERS) {
      expect(member.email).toMatch(/@acme\.example$/);
    }
  });

  it("validates showcase fixtures against shared Zod RPC contracts", () => {
    for (const view of SHOWCASE_SAVED_VIEWS) {
      expect(() => SavedSidebarViewSchema.parse(view)).not.toThrow();
    }
    for (const member of SHOWCASE_ROSTER_MEMBERS) {
      expect(() => RosterMemberStatusSchema.parse(member)).not.toThrow();
    }
    for (const entries of Object.values(SHOWCASE_CACHE_WARMTH)) {
      for (const entry of entries) {
        expect(() => CacheWarmthEntrySchema.parse(entry)).not.toThrow();
      }
    }
    expect(() => teamCollabHandoffDetailRpc.output.parse(SHOWCASE_HANDOFF_DETAIL)).not.toThrow();
    for (const host of SHOWCASE_HOSTS) {
      expect(() =>
        teamCollabSidebarSnapshotRpc.output.parse(buildShowcaseSidebarSnapshot(host.serverId)),
      ).not.toThrow();
      expect(() =>
        teamCollabTriageSnapshotRpc.output.parse(buildShowcaseTriageSnapshot(host.serverId)),
      ).not.toThrow();
      expect(() =>
        teamCollabHandoffCrossHostProbeRpc.output.parse(buildShowcaseCrossHostProbe(host.serverId)),
      ).not.toThrow();
      expect(() =>
        teamCollabUsageQueryRpc.output.parse(buildShowcaseUsageOutput(host.serverId)),
      ).not.toThrow();
      expect(() =>
        teamCollabAuditQueryRpc.output.parse(buildShowcaseAuditOutput(host.serverId)),
      ).not.toThrow();
      expect(() =>
        teamCollabBotsTopologyRpc.output.parse(
          buildShowcaseBotTopology(host.serverId, { includeHistory30d: false }),
        ),
      ).not.toThrow();
      const topoWithHistory = teamCollabBotsTopologyRpc.output.parse(
        buildShowcaseBotTopology(host.serverId, { includeHistory30d: true }),
      );
      expect((topoWithHistory.threads ?? []).length).toBeGreaterThanOrEqual(4);
      expect((topoWithHistory.tasks ?? []).length).toBeGreaterThanOrEqual(4);
      expect((topoWithHistory.handoffTargets ?? []).length).toBeGreaterThanOrEqual(2);
      const edgeKinds = new Set(topoWithHistory.edges.map((e) => e.kind));
      for (const expectedKind of [
        "member_thread",
        "trigger_thread",
        "thread_task",
        "delegation",
        "cross_bot_task",
        "task_event",
        "agent_dispatch",
        "workspace_link",
        "handoff",
      ] as const) {
        expect(edgeKinds.has(expectedKind), `missing edge kind ${expectedKind}`).toBe(true);
      }
      const edgeLayers = new Set(topoWithHistory.edges.map((e) => e.layer));
      expect(edgeLayers.has("active")).toBe(true);
      expect(edgeLayers.has("history_30d")).toBe(true);
      if (host.serverId === "mac-studio-01") {
        expect(topoWithHistory.rootTaskChoices.length).toBe(3);
        for (const choice of topoWithHistory.rootTaskChoices) {
          expect(choice.progress).toBeDefined();
        }
      }
      expect(() =>
        teamCollabBotsTaskFlowRpc.output.parse(
          buildShowcaseBotTaskFlow(host.serverId, "tsk_checkout_cutover"),
        ),
      ).not.toThrow();
      const multiFlow = teamCollabBotsTaskFlowRpc.output.parse(
        buildShowcaseBotTaskFlow(host.serverId, [
          "tsk_checkout_cutover",
          "tsk_release_notes_prep",
          "tsk_jwks_rollover_audit",
        ]),
      );
      expect((multiFlow.rootGroups ?? []).length).toBe(3);
      expect((multiFlow.crossRootEdges ?? []).length).toBeGreaterThanOrEqual(1);
      expect(
        multiFlow.tasks.some(
          (t) =>
            t.delegationDepth === 2 &&
            t.delegationDepthLimitReached === true &&
            t.delegationRunCount === 3 &&
            t.reopenCount === 1,
        ),
      ).toBe(true);
      expect(
        multiFlow.tasks.some(
          (t) =>
            t.driftReason === "subtree_finished_unconfirmed" &&
            t.progress?.subtree?.done === 3 &&
            t.progress?.subtree?.effectiveTotal === 3 &&
            (t.progress?.subtree?.cancelled ?? 0) > 0,
        ),
      ).toBe(true);
      expect(() =>
        teamCollabBotsEvolutionListPendingRpc.output.parse(
          buildShowcasePendingEvolutions(host.serverId),
        ),
      ).not.toThrow();
      expect(() =>
        teamCollabBotsEvolutionListHistoryRpc.output.parse(
          buildShowcaseEvolutionHistory(host.serverId),
        ),
      ).not.toThrow();
    }
    for (const task of SHOWCASE_BOT_TASKS) {
      expect(() => BotTaskRecordSchema.parse(task)).not.toThrow();
      expect(() =>
        BotTaskDetailSchema.parse(buildShowcaseBotTaskDetail(task, SHOWCASE_BOT_TASKS)),
      ).not.toThrow();
    }
    for (const orphan of SHOWCASE_LEGACY_UNLINKED_DELEGATIONS) {
      expect(() => BotTaskDelegationRunSchema.parse(orphan)).not.toThrow();
    }
    const announceDetail = BotTaskDetailSchema.parse(
      buildShowcaseBotTaskDetail(
        SHOWCASE_BOT_TASKS.find((t) => t.taskId === "tsk_cutover_announce")!,
        SHOWCASE_BOT_TASKS,
      ),
    );
    expect((announceDetail.delegations ?? []).map((d) => d.attemptIndex)).toEqual([1, 2, 3]);
    expect(new Set((announceDetail.completedItems ?? []).map((i) => i.source))).toEqual(
      new Set(["deliverable", "delegation", "openspec"]),
    );
    expect((announceDetail.completedItems ?? []).some((i) => i.isPriorAttempt === true)).toBe(true);
    for (const botSummary of SHOWCASE_BOTS) {
      expect(() => BotRuntimeSummarySchema.parse(botSummary)).not.toThrow();
      expect(() =>
        teamCollabBotsBrainReadRpc.output.parse(buildShowcaseBotBrain(botSummary.bot.id)),
      ).not.toThrow();
    }

    expect(() =>
      HostModelRoutingSettingsSchema.parse(SHOWCASE_HOST_MODEL_ROUTING_SETTINGS),
    ).not.toThrow();
    expect(() =>
      teamCollabModelRoutingPoolInspectRpc.output.parse(buildShowcaseModelRoutingPoolInspect()),
    ).not.toThrow();
    expect(() =>
      teamCollabModelRoutingPreviewRpc.output.parse(
        buildShowcaseModelRoutingPreview({
          draftSettings: SHOWCASE_HOST_MODEL_ROUTING_SETTINGS,
          presetId: "review",
          producerProvider: "acme-cloud/nova-pro",
        }),
      ),
    ).not.toThrow();
    const routedShowcaseBots = SHOWCASE_BOTS.filter((b) => Boolean(b.bot.routingPolicy));
    expect(routedShowcaseBots.length).toBeGreaterThanOrEqual(2);
    const macAuditActions = new Set(
      buildShowcaseAuditOutput("mac-studio-01").events.map((ev) => ev.action),
    );
    for (const expectedAction of [
      "bot.routing.selected",
      "bot.routing.fallback",
      "bot.routing.step_down",
      "bot.routing.escalated",
      "bot.dispatch.readonly_blocked",
      "bot.dispatch.leaf_blocked",
    ]) {
      expect(macAuditActions.has(expectedAction), `missing audit action ${expectedAction}`).toBe(
        true,
      );
    }
  });
});
