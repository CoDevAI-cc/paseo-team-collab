// @vitest-environment node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttributionGuard } from "../server/attribution-guard.js";
import { BotDelegationCoordinator } from "../server/bot-delegation.js";
import { BotMemoryStore, buildBotPromptInstructions } from "../server/bot-memory.js";
import { BotNotifier, formatWebhookPayload, validateWebhookUrl } from "../server/bot-notifier.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotScheduler } from "../server/bot-scheduler.js";
import {
  discoverHostSkills,
  parseSkillFrontmatter,
  resolveBotSkills,
} from "../server/bot-skills.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import { createBotBuiltinTools, resolveLocalDateWindow } from "../server/bot-tools.js";
import { CacheWarmthInspector } from "../server/cache-warmth.js";
import {
  clearDispatchToolCallBudget,
  recordObservedTurnToolCalls,
} from "../server/dispatch-guards.js";
import { GitConfigurator } from "../server/git-configurator.js";
import { ModelRouter } from "../server/model-router.js";
import { RoutingFailoverManager } from "../server/routing-failover.js";
import { SecretStore } from "../server/secret-store.js";
import { SoundAlertHub } from "../server/sound-alert-hub.js";
import { TriageMonitor } from "../server/triage-monitor.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  DEFAULT_BOT_GUARDRAILS,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  extractDurablePreferenceCandidate,
  parseBotSlashArgs,
  TEAM_BOT_WORKBENCH_SCREEN_ID,
  TEAM_COLLAB_ATTACHED_BOTS_META_KEY,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY,
  TEAM_COLLAB_DISPATCHED_BOT_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  parseWorkspaceDispatchedBotMetadata,
  type BotTriggerRunRecord,
  type SoundAlertEventPayload,
} from "../shared/contracts.js";

describe("Team Bots Phase 2: skills, built-in tools, /bot, and webhooks", () => {
  let tmpDir: string;
  let hostSkillRoot: string;
  let secretStore: SecretStore;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let usageLedger: UsageLedger;
  let triageMonitor: TriageMonitor;
  let attributionGuard: AttributionGuard;
  let soundAlertHub: SoundAlertHub;
  let botNotifier: BotNotifier;
  let runtime: BotRuntime;
  let sentNotifications: Array<{ title: string; body: string; open?: unknown; data?: unknown }>;
  let fetchedWebhooks: Array<{ url: string; body: Record<string, unknown> }>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-bot-p2-"));
    hostSkillRoot = path.join(tmpDir, "host-skills");
    fs.mkdirSync(path.join(hostSkillRoot, "release-gate"), { recursive: true });
    fs.writeFileSync(
      path.join(hostSkillRoot, "release-gate", "SKILL.md"),
      "---\nname: Release Gate\ndescription: Verify tests and packaging before tagging\n---\n\nAlways run npm run pack:check.\n",
      "utf8",
    );

    // Symlink escaping hostSkillRoot must be ignored
    const outsideSkill = path.join(tmpDir, "outside-skill");
    fs.mkdirSync(outsideSkill, { recursive: true });
    fs.writeFileSync(path.join(outsideSkill, "SKILL.md"), "---\nname: Outside\n---\nLeak", "utf8");
    try {
      fs.symlinkSync(outsideSkill, path.join(hostSkillRoot, "escaped-link"));
    } catch {
      // Ignore if symlink creation is unsupported in restricted environments
    }

    secretStore = new SecretStore({ dataDir: tmpDir });
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({
      dataDir: tmpDir,
      getRetentionDays: () => 30,
      getAuditRetentionDays: () => 90,
    });
    const cacheWarmth = new CacheWarmthInspector();
    triageMonitor = new TriageMonitor({
      usageLedger,
      cacheWarmth,
      getPolicies: () => ({ ...DEFAULT_TEAM_COLLAB_SETTINGS }),
    });
    const gitConfigurator = new GitConfigurator({ secretStore });
    attributionGuard = new AttributionGuard({
      secretStore,
      gitConfigurator,
      getPolicies: () => ({ ...DEFAULT_TEAM_COLLAB_SETTINGS }),
      getSettingsMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
        { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
      ],
    });
    soundAlertHub = new SoundAlertHub();

    sentNotifications = [];
    fetchedWebhooks = [];
    botNotifier = new BotNotifier({
      secretStore,
      soundAlertHub,
      notifications: {
        send: async (input) => {
          sentNotifications.push(input);
          return { status: "sent", notificationId: `notif_${sentNotifications.length}` };
        },
      },
      fetchImpl: async (url, init) => {
        fetchedWebhooks.push({
          url: String(url),
          body: JSON.parse(init?.body ?? "{}") as Record<string, unknown>,
        });
        return { ok: true, status: 200, text: async () => "ok" };
      },
    });

    runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
        { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
      ],
      usageLedger,
      triageMonitor,
      attributionGuard,
      botNotifier,
      hostSkillRoots: [hostSkillRoot],
    });
  });

  afterEach(() => {
    soundAlertHub.dispose();
    triageMonitor.dispose();
    usageLedger.close();
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parses /bot slash arguments across open, list, and send forms", () => {
    expect(parseBotSlashArgs("")).toEqual({ kind: "open_first" });
    expect(parseBotSlashArgs("list")).toEqual({ kind: "list" });
    expect(parseBotSlashArgs("@conductor")).toEqual({ kind: "open", botQuery: "conductor" });
    expect(parseBotSlashArgs("ops check pending permissions")).toEqual({
      kind: "send",
      botQuery: "ops",
      text: "check pending permissions",
    });
  });

  it("validates webhook SSRF guards and formats Feishu/DingTalk/WeCom/Slack/Generic payloads", () => {
    expect(() => validateWebhookUrl("file:///etc/passwd")).toThrow();
    expect(() => validateWebhookUrl("http://169.254.169.254/latest")).toThrow();
    expect(() => validateWebhookUrl("http://insecure.example/hook")).toThrow();
    expect(() => validateWebhookUrl("https://169.254.169.254/hook")).toThrow();
    expect(validateWebhookUrl("https://open.feishu.cn/open-apis/bot/v2/hook/abc").hostname).toBe(
      "open.feishu.cn",
    );

    const feishu = formatWebhookPayload("feishu", {
      botName: "Conductor",
      hostId: "m4",
      title: "Release Ready",
      body: "All checks green",
      severity: "info",
      targets: ["@alice"],
      signingSecret: "sec_123",
    });
    expect(feishu.msg_type).toBe("post");
    expect(typeof feishu.sign).toBe("string");
    expect(typeof feishu.timestamp).toBe("string");

    expect(
      formatWebhookPayload("dingtalk", {
        botName: "Ops",
        hostId: "m4",
        title: "Alert",
        body: "Disk high",
        severity: "urgent",
        targets: ["@team:infra"],
      }).msgtype,
    ).toBe("markdown");
    expect(
      formatWebhookPayload("wecom", {
        botName: "Ops",
        hostId: "m4",
        title: "Alert",
        body: "Disk high",
        severity: "urgent",
        targets: [],
      }).msgtype,
    ).toBe("markdown");
    expect(
      formatWebhookPayload("slack", {
        botName: "Messenger",
        hostId: "m4",
        title: "PR Merged",
        body: "#42",
        severity: "info",
        targets: [],
      }).text,
    ).toContain("PR Merged");
  });

  it("discovers host SKILL.md safely, manages private skills, and enforces tool guardrails & webhooks", async () => {
    expect(parseSkillFrontmatter("# Heading\nFirst useful line\n", "fallback")).toEqual({
      name: "fallback",
      description: "First useful line",
    });

    const hostSkills = discoverHostSkills([hostSkillRoot]);
    expect(hostSkills.map((s) => s.id)).toEqual(["release-gate"]);

    const sentPrompts: Array<{ agentId: string; text: string }> = [];
    const createdAgents: Array<{ wsId: string; prompt?: string }> = [];
    const metadataPatches = new Map<string, Record<string, unknown>>();

    const mockWorkspaces = [
      {
        id: "ws_storefront",
        name: "Storefront Checkout",
        projectId: "storefront",
        projectName: "storefront",
        branch: "feat/checkout",
        workspaceDirectory: "/tmp/storefront",
        background: false,
        archivingAt: null,
        metadata: {},
      },
      {
        id: "ws_secret",
        name: "Private Payments",
        projectId: "secret-repo",
        projectName: "secret-repo",
        branch: "main",
        workspaceDirectory: "/tmp/secret-repo",
        background: false,
        archivingAt: null,
        metadata: {},
      },
      {
        id: "ws_bot_internal",
        name: "Bot Dir",
        projectId: "bots",
        workspaceDirectory: "/tmp/bot",
        background: false,
        archivingAt: null,
        metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "conductor" },
      },
    ];

    const mockAgents = [
      {
        agent: {
          id: "ag_allowed",
          title: "Frontend Worker",
          workspaceId: "ws_storefront",
          provider: "claude",
          status: "idle",
          cwd: "/tmp/storefront",
          background: false,
          metadata: {},
        },
      },
      {
        agent: {
          id: "ag_forbidden",
          title: "Payments Worker",
          workspaceId: "ws_secret",
          provider: "claude",
          status: "idle",
          cwd: "/tmp/secret-repo",
          background: false,
          metadata: {},
        },
      },
      {
        agent: {
          id: "ag_bot_1",
          title: "Conductor",
          workspaceId: null,
          provider: "claude",
          status: "idle",
          cwd: path.join(tmpDir, "bots", "conductor"),
          background: false,
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "conductor" },
        },
      },
    ];

    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      workspaces: {
        list: async () => ({
          entries: mockWorkspaces,
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (wsId: string) => {
          const found = mockWorkspaces.find((w) => w.id === wsId) ?? null;
          return {
            refresh: async () => found,
            current: () => found,
            setMetadata: async (patch: Record<string, unknown>) => {
              metadataPatches.set(wsId, patch);
            },
            agents: {
              create: async (opts: { prompt?: string }) => {
                createdAgents.push({ wsId, prompt: opts.prompt });
                return { id: "ag_spawned_1" };
              },
            },
          };
        },
      },
      agents: {
        list: async () => ({
          entries: mockAgents,
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        create: async () => ({ id: "ag_bot_1" }),
        ref: (agentId: string) => {
          const found = mockAgents.find((a) => a.agent.id === agentId)?.agent ?? null;
          return {
            refresh: async () => (found ? { agent: found, project: null } : null),
            current: () => found,
            send: async (text: string) => {
              sentPrompts.push({ agentId, text });
            },
            archive: async () => ({ archivedAt: new Date().toISOString() }),
          };
        },
      },
    } as unknown as PluginHookContext["paseo"];

    await runtime.createBot(
      {
        id: "conductor",
        name: "Conductor",
        templateId: "conductor",
        scope: "team",
        actorMemberId: "jerry",
        enabledHostSkillIds: ["release-gate"],
        enabledBuiltinToolGroups: ["orchestration", "ops", "notify"],
        webhooks: [
          {
            id: "feishu-main",
            name: "Core Feishu",
            provider: "feishu",
            urlSecretKey: "bot:conductor:webhook:feishu-main",
            enabled: true,
          },
        ],
        inlineSecretValues: {
          "bot:conductor:webhook:feishu-main": "https://open.feishu.cn/open-apis/bot/v2/hook/test",
        },
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 60,
          writePolicy: "confirm",
          allowedProjectKeys: ["storefront"],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      },
      mockPaseo,
    );

    // Unauthorized edit rejected for private skill
    expect(() =>
      runtime.savePrivateSkill({
        botId: "conductor",
        actorMemberId: "alice",
        skillId: "custom-check",
        markdown: "---\nname: Custom Check\n---\nBody",
      }),
    ).toThrow(/Permission denied/);

    const savedSkill = runtime.savePrivateSkill({
      botId: "conductor",
      actorMemberId: "jerry",
      skillId: "custom-check",
      markdown:
        "---\nname: Custom Check\ndescription: Checks canary logs\n---\nInspect canary logs.",
    });
    expect(savedSkill.skills.map((s) => `${s.source}:${s.id}:${s.enabled}`)).toEqual([
      "host:release-gate:true",
      "private:custom-check:true",
      "builtin:team-collab-delegation:true",
      "builtin:team-collab-tasks:true",
      "builtin:team-collab-memory-knowledge:true",
      "builtin:team-collab-setup:true",
    ]);

    const brain = runtime.readBrain({ botId: "conductor", actorMemberId: "jerry" });
    expect(brain.skills).toHaveLength(6);
    expect(brain.recentRuns satisfies BotTriggerRunRecord[]).toEqual([]);

    // Inject tools & skills on agent.open.before
    const openRes = await runtime.handleAgentOpenBefore(
      {
        request: {
          agentId: "ag_bot_1",
          workspaceId: null,
          provider: "claude",
          cwd: botStore.resolveBotDir("conductor"),
          reason: "resume",
          purpose: "interactive",
          title: "Conductor",
          background: false,
          labels: {},
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "conductor" },
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      { paseo: mockPaseo, signal: new AbortController().signal },
    );
    expect(openRes?.appendSystemPrompt?.[0]).toContain("[Bot Skills]");
    expect(openRes?.appendSystemPrompt?.[0]).toContain("Release Gate");
    expect(openRes?.appendSystemPrompt?.[0]).toContain("Custom Check");
    expect(openRes?.appendSystemPrompt?.[0]).toContain("[Bot Guardrails]");
    expect(openRes?.appendSystemPrompt?.[0]).toContain("storefront");

    const toolsByName = new Map(openRes?.tools.map((t) => [t.name, t]));
    expect(Array.from(toolsByName.keys())).toEqual(
      expect.arrayContaining([
        "bot_memory_read",
        "bot_memory_write",
        "bot_memory_search",
        "bot_list_workspaces",
        "bot_list_agents",
        "bot_dispatch_agent",
        "bot_handoff_workspace",
        "bot_triage_summary",
        "bot_usage_summary",
        "bot_usage_turns",
        "bot_audit_recent",
        "bot_notify_teammates",
      ]),
    );

    const toolCtx = {
      agent: mockAgents[2]!.agent as never,
      paseo: mockPaseo,
      signal: new AbortController().signal,
    };

    // AllowedProjectKeys strictly filters workspaces & agents (and hides bots)
    const wsRes = await toolsByName.get("bot_list_workspaces")!.execute({ limit: 20 }, toolCtx);
    expect(
      (wsRes.structuredContent as { workspaces: Array<{ id: string }> }).workspaces.map(
        (w) => w.id,
      ),
    ).toEqual(["ws_storefront"]);

    const agRes = await toolsByName.get("bot_list_agents")!.execute({ limit: 20 }, toolCtx);
    expect(
      (agRes.structuredContent as { agents: Array<{ id: string }> }).agents.map((a) => a.id),
    ).toEqual(["ag_allowed"]);

    // writePolicy: "confirm" refuses unconfirmed dispatch
    const unconfirmedRes = await toolsByName.get("bot_dispatch_agent")!.execute(
      {
        action: "send",
        agentId: "ag_allowed",
        prompt: "Run unit tests",
        confirmed: false,
      },
      toolCtx,
    );
    expect(unconfirmedRes.structuredContent).toEqual({ confirmationRequired: true });
    expect(sentPrompts).toHaveLength(0);

    // Out-of-scope target blocked even when confirmed=true
    const outOfScopeRes = await toolsByName.get("bot_dispatch_agent")!.execute(
      {
        action: "send",
        agentId: "ag_forbidden",
        prompt: "Read secret logs",
        confirmed: true,
      },
      toolCtx,
    );
    expect(outOfScopeRes.isError).toBe(true);
    expect(sentPrompts).toHaveLength(0);

    // Confirmed in-scope dispatch succeeds & records audit
    const confirmedRes = await toolsByName.get("bot_dispatch_agent")!.execute(
      {
        action: "send",
        agentId: "ag_allowed",
        prompt: "Run vitest suite",
        confirmed: true,
      },
      toolCtx,
    );
    expect(confirmedRes.isError).toBeUndefined();
    expect(sentPrompts).toEqual([
      { agentId: "ag_allowed", text: "[dispatched by bot:conductor] Run vitest suite" },
    ]);

    // Confirmed handoff succeeds inside storefront
    const handoffRes = await toolsByName.get("bot_handoff_workspace")!.execute(
      {
        workspaceId: "ws_storefront",
        targetKind: "member",
        targetMemberId: "alice",
        note: "Please review checkout fix",
        confirmed: true,
      },
      toolCtx,
    );
    expect(handoffRes.isError).toBeUndefined();
    expect(metadataPatches.has("ws_storefront")).toBe(true);

    // Sound alert + Paseo notification + Feishu Webhook
    const emittedSounds: SoundAlertEventPayload[] = [];
    const unsubSound = soundAlertHub.addSubscriber((ev) => {
      emittedSounds.push(ev);
    });
    const notifyRes = await toolsByName.get("bot_notify_teammates")!.execute(
      {
        targetMemberIds: ["alice"],
        title: "Storefront Ready for QA",
        body: "PR checks green on ws_storefront",
        severity: "info",
        sendWebhooks: true,
      },
      toolCtx,
    );
    unsubSound();
    expect(notifyRes.isError).toBeUndefined();
    expect(sentNotifications).toHaveLength(1);
    expect(sentNotifications[0]?.open).toEqual({
      type: "screen",
      screenId: TEAM_BOT_WORKBENCH_SCREEN_ID,
      params: { hostId: "m4", botId: "conductor" },
    });
    expect(emittedSounds[0]?.eventKind).toBe("waiting.handoff");
    expect(emittedSounds[0]?.handoffTargetId).toBe("alice");
    expect(fetchedWebhooks).toHaveLength(1);
    expect(fetchedWebhooks[0]?.url).toBe("https://open.feishu.cn/open-apis/bot/v2/hook/test");
    expect(fetchedWebhooks[0]?.body.msg_type).toBe("post");

    // Audit & Usage query tools return recorded bot events
    const auditRes = await toolsByName.get("bot_audit_recent")!.execute({ limit: 10 }, toolCtx);
    const auditEvents = (auditRes.structuredContent as { events: Array<{ action: string }> })
      .events;
    expect(auditEvents.map((e) => e.action)).toEqual(
      expect.arrayContaining([
        "bot.dispatch_agent.send",
        "bot.handoff_workspace",
        "bot.notify_teammates",
      ]),
    );

    const usageRes = await toolsByName.get("bot_usage_summary")!.execute({ days: 7 }, toolCtx);
    expect((usageRes.structuredContent as { totals: { turns: number } }).totals.turns).toBe(0);

    const triageRes = await toolsByName
      .get("bot_triage_summary")!
      .execute({ maxItems: 10 }, toolCtx);
    expect((triageRes.structuredContent as { items: unknown[] }).items).toEqual([]);

    // Webhook test RPC & private skill delete + prompt size cap
    const whTest = await runtime.testWebhookChannel({
      botId: "conductor",
      actorMemberId: "jerry",
      channelId: "feishu-main",
      message: "Ping test",
    });
    expect(whTest.ok).toBe(true);
    expect(whTest.statusCode).toBe(200);

    // Private skill uses progressive indexing by default (no 16KB prompt truncation) and caps always_load > 16KB
    botStore.writePrivateSkill("conductor", "huge-skill", "x".repeat(20_000));
    const progressivePrompt = resolveBotSkills(
      runtime.readBrain({ botId: "conductor", actorMemberId: "jerry" }).bot,
      botStore,
      [hostSkillRoot],
    );
    expect(progressivePrompt.promptBlock).toContain("bot_skill_read");
    expect(progressivePrompt.promptBlock).not.toContain("...(truncated)");

    botStore.writePrivateSkill(
      "conductor",
      "huge-skill",
      `---\nname: huge-skill\nalways_load: true\n---\n${"x".repeat(20_000)}`,
    );
    const resolvedPrompt = resolveBotSkills(
      runtime.readBrain({ botId: "conductor", actorMemberId: "jerry" }).bot,
      botStore,
      [hostSkillRoot],
    );
    expect(resolvedPrompt.promptBlock).toContain("...(truncated)");
    runtime.deletePrivateSkill({
      botId: "conductor",
      actorMemberId: "jerry",
      skillId: "huge-skill",
    });

    const delSkill = runtime.deletePrivateSkill({
      botId: "conductor",
      actorMemberId: "jerry",
      skillId: "custom-check",
    });
    expect(delSkill.deleted).toBe(true);
  });

  it("provides bot_manage_schedule, bot_create_workspace, and bot_assign_workspace with guardrails and audit tracking", async () => {
    const bot = botStore.upsertBot({
      id: "ops-guard",
      name: "Ops Guard",
      templateId: "ops",
      avatar: { kind: "preset", presetId: "ops", color: "teal" },
      scope: "personal",
      ownerMemberId: "jerry",
      teamSlug: null,
      maintainerMemberIds: [],
      primaryAgentId: "ag_ops",
      memoryPolicy: {
        mode: "local",
        externalMcpIds: [],
        autoExtractMemory: false,
        coreMemoryMaxBytes: 8192,
      },
      mcpBindings: [],
      enabledHostSkillIds: [],
      enabledBuiltinToolGroups: ["orchestration", "ops"],
      webhooks: [],
      schedules: [],
      eventSubscriptions: [],
      guardrails: {
        dailyBudgetUsd: 5,
        maxAutoRunsPerHour: 12,
        eventCooldownSec: 120,
        writePolicy: "confirm",
        allowedProjectKeys: ["storefront"],
        pausedByGuardrail: false,
        taskReconcileGraceMinutes: 10,
        unattendedChildModeGuard: "coerce",
      },
      planGateEnabled: true,
      hidden: false,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    });

    const prompt = buildBotPromptInstructions({
      bot,
      soulMarkdown: "# Ops",
      coreMemoryMarkdown: "",
      externalMemoryMcpNames: [],
    });
    expect(prompt).toContain("[Bot Tooling Conventions]");
    expect(prompt).toContain("bot_manage_schedule");
    expect(prompt).toContain("bot_create_workspace");

    const createdWsCalls: Array<Record<string, unknown>> = [];
    const assignedNotifications: string[] = [];
    const workspacesById = new Map<
      string,
      {
        id: string;
        name: string;
        projectId: string;
        projectName: string;
        workspaceDirectory: string;
        metadata: Record<string, unknown>;
        labels: string[];
      }
    >([
      [
        "wks_bot_leak",
        {
          id: "wks_bot_leak",
          name: "bot-ops",
          projectId: "prj_bot",
          projectName: "bot-ops",
          workspaceDirectory: "/Users/jerry/.paseo/plugin-data/team-collab/bots/ops-guard",
          metadata: {},
          labels: [],
        },
      ],
    ]);

    const mockPaseo = {
      projects: {
        list: async () => ({
          projects: [
            {
              projectId: "prj_storefront",
              projectDisplayName: "storefront",
              projectRootPath: "/tmp/storefront",
              projectKind: "git",
            },
            {
              projectId: "prj_other",
              projectDisplayName: "other-repo",
              projectRootPath: "/tmp/other-repo",
              projectKind: "git",
            },
          ],
        }),
      },
      workspaces: {
        create: async (opts: Record<string, unknown>) => {
          createdWsCalls.push(opts);
          const id = "wks_created_1";
          workspacesById.set(id, {
            id,
            name: "Storefront CI",
            projectId: "prj_storefront",
            projectName: "storefront",
            workspaceDirectory: "/tmp/storefront",
            metadata: {},
            labels: [],
          });
          return { id };
        },
        ref: (wsId: string) => {
          const entry = workspacesById.get(wsId) ?? null;
          return {
            refresh: async () => entry,
            current: () => entry,
            setMetadata: async (patch: Record<string, unknown>) => {
              if (!entry) return;
              for (const [k, v] of Object.entries(patch)) {
                if (v === null) delete entry.metadata[k];
                else entry.metadata[k] = v;
              }
            },
            setLabel: async (name: string, opts: { assigned: boolean }) => {
              if (!entry) return { labels: [] };
              if (opts.assigned && !entry.labels.includes(name)) entry.labels.push(name);
              if (!opts.assigned) entry.labels = entry.labels.filter((l) => l !== name);
              return { labels: entry.labels };
            },
          };
        },
      },
    } as unknown as PluginHookContext["paseo"];

    const tools = createBotBuiltinTools({
      bot,
      hostId: "m4",
      botStore,
      usageLedger,
      attributionGuard,
      triggeredByMemberId: "jerry",
      getPolicies: () => ({ enforceWorktreeOnCreate: false }),
      onWorkspaceAssigned: (workspaceId) => {
        assignedNotifications.push(workspaceId);
      },
    });
    const byName = new Map(tools.map((t) => [t.name, t]));
    const ctx = {
      agent: { id: "ag_ops" },
      paseo: mockPaseo,
      signal: new AbortController().signal,
    } as unknown as Parameters<(typeof tools)[number]["execute"]>[1];

    // 1. bot_manage_schedule respects confirm gate, persists schedules, pauses/resumes/deletes
    const schedBlocked = await byName.get("bot_manage_schedule")!.execute(
      {
        action: "upsert",
        label: "Daily Check",
        kind: "cron",
        cron: "0 9 * * *",
        prompt: "Inspect host",
        confirmed: false,
      },
      ctx,
    );
    expect(schedBlocked.structuredContent).toEqual({ confirmationRequired: true });

    // notify group disabled on ops-guard -> non-empty notifyMemberIds is rejected
    const notifyGroupBlocked = await byName.get("bot_manage_schedule")!.execute(
      {
        action: "upsert",
        scheduleId: "blocked-notify",
        label: "Blocked Notify",
        kind: "cron",
        cron: "0 9 * * *",
        prompt: "Inspect host",
        notifyMemberIds: ["jerry"],
        confirmed: true,
      },
      ctx,
    );
    expect(notifyGroupBlocked.isError).toBe(true);
    expect(notifyGroupBlocked.text).toContain("notify tool group is disabled for this bot");

    const schedUpsert = await byName.get("bot_manage_schedule")!.execute(
      {
        action: "upsert",
        scheduleId: "daily-host",
        label: "Daily Check",
        kind: "cron",
        cron: "0 9 * * *",
        prompt: "Inspect host",
        confirmed: true,
      },
      ctx,
    );
    expect(schedUpsert.isError).toBeUndefined();
    expect(botStore.getBot("ops-guard")?.schedules).toHaveLength(1);
    expect(botStore.getBot("ops-guard")?.schedules[0]?.cronExpr).toBe("0 9 * * *");
    expect(
      (schedUpsert.structuredContent as { schedule: { threadRotation?: string } }).schedule
        .threadRotation,
    ).toBe("none");

    const schedPaused = await byName
      .get("bot_manage_schedule")!
      .execute({ action: "pause", scheduleId: "daily-host", confirmed: true }, ctx);
    expect(botStore.getBot("ops-guard")?.schedules[0]?.enabled).toBe(false);
    expect(
      (schedPaused.structuredContent as { schedule: { threadRotation?: string } }).schedule
        .threadRotation,
    ).toBe("none");

    const schedResumed = await byName
      .get("bot_manage_schedule")!
      .execute({ action: "resume", scheduleId: "daily-host", confirmed: true }, ctx);
    expect(botStore.getBot("ops-guard")?.schedules[0]?.enabled).toBe(true);
    expect(
      (schedResumed.structuredContent as { schedule: { threadRotation?: string } }).schedule
        .threadRotation,
    ).toBe("none");

    const schedList = await byName
      .get("bot_manage_schedule")!
      .execute({ action: "list", confirmed: false }, ctx);
    const listedGuardSchedules = (
      schedList.structuredContent as { schedules: Array<{ threadRotation?: string }> }
    ).schedules;
    expect(listedGuardSchedules).toHaveLength(1);
    expect(listedGuardSchedules[0]?.threadRotation).toBe("none");

    await byName
      .get("bot_manage_schedule")!
      .execute({ action: "delete", scheduleId: "daily-host", confirmed: true }, ctx);
    expect(botStore.getBot("ops-guard")?.schedules).toHaveLength(0);

    // 1b. With notify tool group enabled, bot_manage_schedule validates roster and round-trips notify fields
    const notifyBot = botStore.upsertBot({
      ...bot,
      id: "ops-notify",
      scope: "team",
      enabledBuiltinToolGroups: ["orchestration", "ops", "notify"],
      schedules: [],
    });
    const notifyTools = createBotBuiltinTools({
      bot: notifyBot,
      hostId: "m4",
      botStore,
      usageLedger,
      attributionGuard,
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
        { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
        { id: "bob", name: "Bob", email: "bob@acme.example", teams: ["core"], enabled: false },
      ],
    });
    const manageNotifySched = notifyTools.find((t) => t.name === "bot_manage_schedule")!;

    const badDisabledMember = await manageNotifySched.execute(
      {
        action: "upsert",
        scheduleId: "bad-member",
        label: "Bad Member",
        kind: "cron",
        cron: "0 9 * * *",
        prompt: "Inspect",
        notifyMemberIds: ["bob"],
        confirmed: true,
      },
      ctx,
    );
    expect(badDisabledMember.isError).toBe(true);
    expect(badDisabledMember.text).toContain("Unknown or disabled team member 'bob'");

    const badUnknownMember = await manageNotifySched.execute(
      {
        action: "upsert",
        scheduleId: "bad-unknown",
        label: "Bad Unknown",
        kind: "cron",
        cron: "0 9 * * *",
        prompt: "Inspect",
        notifyMemberIds: ["ghost"],
        confirmed: true,
      },
      ctx,
    );
    expect(badUnknownMember.isError).toBe(true);
    expect(badUnknownMember.text).toContain("Unknown or disabled team member 'ghost'");

    const okNotifyUpsert = await manageNotifySched.execute(
      {
        action: "upsert",
        scheduleId: "daily-notify",
        label: "Daily Notify",
        kind: "cron",
        cron: "0 9 * * *",
        prompt: "Inspect host",
        notifyMemberIds: ["jerry", "alice"],
        notifySeverity: "urgent",
        confirmed: true,
      },
      ctx,
    );
    expect(okNotifyUpsert.isError).toBeUndefined();
    expect(botStore.getBot("ops-notify")?.schedules[0]?.notifyMemberIds).toEqual([
      "jerry",
      "alice",
    ]);
    expect(botStore.getBot("ops-notify")?.schedules[0]?.notifySeverity).toBe("urgent");

    const preserveOnRename = await manageNotifySched.execute(
      {
        action: "upsert",
        scheduleId: "daily-notify",
        label: "Daily Notify Renamed",
        confirmed: true,
      },
      ctx,
    );
    expect(preserveOnRename.isError).toBeUndefined();
    expect(botStore.getBot("ops-notify")?.schedules[0]?.notifyMemberIds).toEqual([
      "jerry",
      "alice",
    ]);
    expect(botStore.getBot("ops-notify")?.schedules[0]?.notifySeverity).toBe("urgent");

    const listedNotify = await manageNotifySched.execute({ action: "list", confirmed: false }, ctx);
    const listedNotifySchedules = (
      listedNotify.structuredContent as {
        schedules: Array<{ notifyMemberIds?: string[]; notifySeverity?: string }>;
      }
    ).schedules;
    expect(listedNotifySchedules[0]?.notifyMemberIds).toEqual(["jerry", "alice"]);
    expect(listedNotifySchedules[0]?.notifySeverity).toBe("urgent");

    // 1b-2. bot_manage_schedule supports setting, preserving, and updating threadRotation
    const perRunUpsert = await manageNotifySched.execute(
      {
        action: "upsert",
        scheduleId: "rot-per-run",
        label: "Per Run Patrol",
        kind: "interval",
        intervalMinutes: 30,
        prompt: "Inspect per run",
        threadMode: "dedicated",
        threadRotation: "per_run",
        confirmed: true,
      },
      ctx,
    );
    expect(perRunUpsert.isError).toBeUndefined();
    expect(
      botStore.getBot("ops-notify")?.schedules.find((s) => s.id === "rot-per-run")?.threadRotation,
    ).toBe("per_run");
    expect(
      (perRunUpsert.structuredContent as { schedule: { threadRotation?: string } }).schedule
        .threadRotation,
    ).toBe("per_run");

    const perRunList = await manageNotifySched.execute({ action: "list", confirmed: false }, ctx);
    const perRunListed = (
      perRunList.structuredContent as {
        schedules: Array<{ id: string; threadRotation?: string }>;
      }
    ).schedules.find((s) => s.id === "rot-per-run");
    expect(perRunListed?.threadRotation).toBe("per_run");

    // Omitting threadRotation on rename preserves existing threadRotation
    const perRunRename = await manageNotifySched.execute(
      {
        action: "upsert",
        scheduleId: "rot-per-run",
        label: "Per Run Patrol Renamed",
        confirmed: true,
      },
      ctx,
    );
    expect(perRunRename.isError).toBeUndefined();
    expect(
      botStore.getBot("ops-notify")?.schedules.find((s) => s.id === "rot-per-run")?.threadRotation,
    ).toBe("per_run");

    // Updating threadRotation to daily then back to none works cleanly
    const dailyUpdate = await manageNotifySched.execute(
      {
        action: "upsert",
        scheduleId: "rot-per-run",
        threadRotation: "daily",
        confirmed: true,
      },
      ctx,
    );
    expect(dailyUpdate.isError).toBeUndefined();
    expect(
      botStore.getBot("ops-notify")?.schedules.find((s) => s.id === "rot-per-run")?.threadRotation,
    ).toBe("daily");
    expect(
      (dailyUpdate.structuredContent as { schedule: { threadRotation?: string } }).schedule
        .threadRotation,
    ).toBe("daily");

    const noneUpdate = await manageNotifySched.execute(
      {
        action: "upsert",
        scheduleId: "rot-per-run",
        threadRotation: "none",
        confirmed: true,
      },
      ctx,
    );
    expect(noneUpdate.isError).toBeUndefined();
    expect(
      botStore.getBot("ops-notify")?.schedules.find((s) => s.id === "rot-per-run")?.threadRotation,
    ).toBe("none");

    await manageNotifySched.execute(
      { action: "delete", scheduleId: "rot-per-run", confirmed: true },
      ctx,
    );

    const clearedNotify = await manageNotifySched.execute(
      {
        action: "upsert",
        scheduleId: "daily-notify",
        notifyMemberIds: null,
        confirmed: true,
      },
      ctx,
    );
    expect(clearedNotify.isError).toBeUndefined();
    expect(botStore.getBot("ops-notify")?.schedules[0]?.notifyMemberIds).toBeUndefined();

    // 1c. MEDIUM-3: notify group disabled allows omitting notifyMemberIds on rename/toggle preserving existing targets,
    //     while rejecting explicitly passing a different non-empty list
    await manageNotifySched.execute(
      {
        action: "upsert",
        scheduleId: "daily-notify",
        notifyMemberIds: ["jerry"],
        confirmed: true,
      },
      ctx,
    );
    const liveNotifyBot = botStore.getBot("ops-notify")!;
    botStore.upsertBot({ ...liveNotifyBot, enabledBuiltinToolGroups: [] });
    const renameWithoutNotifyGroup = await manageNotifySched.execute(
      {
        action: "upsert",
        scheduleId: "daily-notify",
        label: "Renamed With Group Off",
        enabled: false,
        confirmed: true,
      },
      ctx,
    );
    expect(renameWithoutNotifyGroup.isError).toBeUndefined();
    expect(botStore.getBot("ops-notify")?.schedules[0]?.name).toBe("Renamed With Group Off");
    expect(botStore.getBot("ops-notify")?.schedules[0]?.enabled).toBe(false);
    expect(botStore.getBot("ops-notify")?.schedules[0]?.notifyMemberIds).toEqual(["jerry"]);

    const changeWithNotifyGroupOff = await manageNotifySched.execute(
      {
        action: "upsert",
        scheduleId: "daily-notify",
        notifyMemberIds: ["alice"],
        confirmed: true,
      },
      ctx,
    );
    expect(changeWithNotifyGroupOff.isError).toBe(true);
    expect(changeWithNotifyGroupOff.text).toMatch(/notify tool group is disabled/i);

    // 1d. MEDIUM-3: personal bot only allows notifying ownerMemberId
    const personalBot = botStore.getBot("ops-notify")!;
    botStore.upsertBot({
      ...personalBot,
      scope: "personal",
      ownerMemberId: "jerry",
      enabledBuiltinToolGroups: ["notify"],
    });
    const personalAllowOwner = await manageNotifySched.execute(
      {
        action: "upsert",
        scheduleId: "personal-ok",
        label: "Personal Ok",
        kind: "interval",
        intervalMinutes: 60,
        prompt: "Check personal",
        notifyMemberIds: ["jerry"],
        confirmed: true,
      },
      ctx,
    );
    expect(personalAllowOwner.isError).toBeUndefined();
    const personalRejectOther = await manageNotifySched.execute(
      {
        action: "upsert",
        scheduleId: "personal-bad",
        label: "Personal Bad",
        kind: "interval",
        intervalMinutes: 60,
        prompt: "Check personal",
        notifyMemberIds: ["alice"],
        confirmed: true,
      },
      ctx,
    );
    expect(personalRejectOther.isError).toBe(true);
    expect(personalRejectOther.text).toMatch(/owner/i);
    const noOwnerBot = { ...botStore.getBot("ops-notify")!, ownerMemberId: "" };
    const getBotSpy = vi.spyOn(botStore, "getBot").mockReturnValue(noOwnerBot);
    try {
      const personalRejectNoOwner = await manageNotifySched.execute(
        {
          action: "upsert",
          scheduleId: "personal-no-owner",
          label: "Personal No Owner",
          kind: "interval",
          intervalMinutes: 60,
          prompt: "Check personal",
          notifyMemberIds: ["jerry"],
          confirmed: true,
        },
        ctx,
      );
      expect(personalRejectNoOwner.isError).toBe(true);
      expect(personalRejectNoOwner.text).toMatch(/ownerMemberId/i);
    } finally {
      getBotSpy.mockRestore();
    }

    // 2. bot_create_workspace blocks managed bot dir & out-of-scope projects, resolves projectId allowlist & assigns owner
    const botDirRejected = await byName.get("bot_create_workspace")!.execute(
      {
        path: "/Users/jerry/.paseo/plugin-data/team-collab/bots/ops-guard",
        confirmed: true,
      },
      ctx,
    );
    expect(botDirRejected.isError).toBe(true);

    const outOfScopeRejected = await byName.get("bot_create_workspace")!.execute(
      {
        projectId: "prj_other",
        confirmed: true,
      },
      ctx,
    );
    expect(outOfScopeRejected.isError).toBe(true);

    const createdWs = await byName.get("bot_create_workspace")!.execute(
      {
        projectId: "prj_storefront",
        title: "Storefront CI",
        confirmed: true,
      },
      ctx,
    );
    expect(createdWs.isError).toBeUndefined();
    expect(createdWsCalls[0]).toEqual({
      source: { kind: "directory", path: "/tmp/storefront", projectId: "prj_storefront" },
      title: "Storefront CI",
    });
    expect(assignedNotifications).toEqual(["wks_created_1"]);

    // 3. bot_assign_workspace rejects leaked bot directory and audits valid reassignment
    const assignBotDirErr = await byName
      .get("bot_assign_workspace")!
      .execute({ workspaceId: "wks_bot_leak", memberId: "alice", confirmed: true }, ctx);
    expect(assignBotDirErr.isError).toBe(true);

    const reassigned = await byName
      .get("bot_assign_workspace")!
      .execute({ workspaceId: "wks_created_1", memberId: "alice", confirmed: true }, ctx);
    expect(reassigned.isError).toBeUndefined();
    expect((reassigned.structuredContent as { owner: { id: string } | null }).owner?.id).toBe(
      "alice",
    );

    // Anti-tampering: jerry-triggered bot CANNOT rebind alice's claimed workspace to a third party or release it
    const thirdPartyBlocked = await byName.get("bot_assign_workspace")!.execute(
      {
        workspaceId: "wks_created_1",
        memberId: "jerry",
        handoffFromMemberId: "alice",
        confirmed: true,
      },
      ctx,
    );
    expect(thirdPartyBlocked.isError).toBe(true);
    expect(thirdPartyBlocked.text).toContain("triggeredByMemberId === 'alice'");
    expect(
      (workspacesById.get("wks_created_1")?.metadata["team-collab.owner"] as { id?: string })?.id,
    ).toBe("alice");

    // Unattended bot (triggeredByMemberId = null) ALSO cannot rebind alice's workspace
    const unattendedTools = createBotBuiltinTools({
      bot,
      hostId: "m4",
      botStore,
      usageLedger,
      attributionGuard,
      triggeredByMemberId: null,
      getPolicies: () => ({ enforceWorktreeOnCreate: false }),
    });
    const unattendedAssign = unattendedTools.find((t) => t.name === "bot_assign_workspace")!;
    const noTriggerBlocked = await unattendedAssign.execute(
      { workspaceId: "wks_created_1", memberId: null, confirmed: true },
      ctx,
    );
    expect(noTriggerBlocked.isError).toBe(true);
    expect(noTriggerBlocked.text).toContain("current trigger: none");

    const auditActions = usageLedger
      .queryAuditEvents({ limit: 20, offset: 0 })
      .events.map((e) => e.action);
    expect(auditActions).toEqual(
      expect.arrayContaining([
        "bot.schedule.upsert",
        "bot.schedule.pause",
        "bot.schedule.resume",
        "bot.schedule.delete",
        "bot.create_workspace",
        "bot.assign_workspace",
      ]),
    );

    // 4. Regression guards:
    // (a) Mixed valid projectId + out-of-root/unauthorized path is refused
    const mixedBypass = await byName.get("bot_create_workspace")!.execute(
      {
        projectId: "prj_storefront",
        path: "/tmp/other-repo",
        confirmed: true,
      },
      ctx,
    );
    expect(mixedBypass.isError).toBe(true);
    expect(createdWsCalls).toHaveLength(1);

    // (b) Invalid 5-field cron expression is refused by bot_manage_schedule
    for (const badCron of ["not a cron", "99 9 * * *", "0 9 * * 5-7"]) {
      const badSched = await byName.get("bot_manage_schedule")!.execute(
        {
          action: "upsert",
          scheduleId: "bad-cron",
          label: "Bad Cron",
          kind: "cron",
          cron: badCron,
          prompt: "Inspect host",
          confirmed: true,
        },
        ctx,
      );
      expect(badSched.isError).toBe(true);
    }

    // (c) Unknown ownerMemberId is refused BEFORE workspaces.create runs, and live bot updates apply mid-session
    let rosterCreateCalls = 0;
    const rosterPaseo = {
      ...mockPaseo,
      workspaces: {
        ...mockPaseo.workspaces,
        create: async () => {
          rosterCreateCalls += 1;
          return { id: "wks_should_not_create" };
        },
      },
    } as unknown as PluginHookContext["paseo"];
    const rosterTools = createBotBuiltinTools({
      bot,
      hostId: "m4",
      botStore,
      usageLedger,
      attributionGuard,
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
        { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
      ],
    });
    const rosterCreateWs = rosterTools.find((t) => t.name === "bot_create_workspace")!;
    const unknownOwnerRes = await rosterCreateWs.execute(
      {
        projectId: "prj_storefront",
        ownerMemberId: "unknown-member",
        confirmed: true,
      },
      { ...ctx, paseo: rosterPaseo },
    );
    expect(unknownOwnerRes.isError).toBe(true);
    expect(rosterCreateCalls).toBe(0);

    // Updating allowedProjectKeys in botStore takes effect on existing tool instances
    botStore.upsertBot({
      ...botStore.getBot("ops-guard")!,
      guardrails: {
        ...botStore.getBot("ops-guard")!.guardrails,
        allowedProjectKeys: ["payments"],
      },
    });
    const staleAllowedRes = await rosterCreateWs.execute(
      {
        projectId: "prj_storefront",
        confirmed: true,
      },
      { ...ctx, paseo: rosterPaseo },
    );
    expect(staleAllowedRes.isError).toBe(true);
    expect(rosterCreateCalls).toBe(0);
  });

  it("scopes bot_recent_work_digest by bot ownership/guardrails, queues evolution proposals, and extracts durable preferences", async () => {
    botStore.ensureBotDir("personal-digest-bot", "# Digest Soul", "- Baseline memory");
    const bot = botStore.upsertBot({
      id: "personal-digest-bot",
      name: "Digest Bot",
      templateId: "custom",
      avatar: { kind: "preset", presetId: "conductor", color: "indigo" },
      scope: "personal",
      ownerMemberId: "jerry",
      teamSlug: null,
      maintainerMemberIds: [],
      primaryAgentId: "ag_digest",
      memoryPolicy: {
        mode: "local",
        externalMcpIds: [],
        autoExtractMemory: true,
        coreMemoryMaxBytes: 8192,
      },
      mcpBindings: [],
      enabledHostSkillIds: [],
      enabledBuiltinToolGroups: ["orchestration", "ops"],
      webhooks: [],
      schedules: [],
      eventSubscriptions: [],
      guardrails: {
        ...DEFAULT_BOT_GUARDRAILS,
        allowedProjectKeys: ["prj_allowed"],
      },
      planGateEnabled: true,
      hidden: false,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    });
    botStore.writePrivateSkill(
      bot.id,
      "release-skill",
      "---\nname: Release Skill\ndescription: Check release invariants\n---\nOriginal step.\n",
    );

    const nowIso = new Date().toISOString();
    // 1) Owner turn in allowed project with user correction nudge -> included
    usageLedger.recordTurnEnd({
      agentId: "ag_u1",
      turnId: "t1",
      finishedAt: nowIso,
      owner: {
        id: "jerry",
        name: "Jerry",
        email: "jerry@acme.example",
        kind: "member",
        assignedAt: nowIso,
      },
      workspaceId: "prj_allowed",
      branch: "feat/bots",
      provider: "antigravity",
      outcome: "completed",
      promptPreview: "请记住以后运行 npm test 前先跑 typecheck",
      resultSummary: "Ran tests cleanly.",
      changedFiles: {
        files: ["server/bot-tools.ts"],
        totalFiles: 1,
        editCount: 1,
        shellCount: 0,
      },
      stopKind: "completed",
      nudgeKind: "keep-going",
      nudgeQuote: "Wait, run typecheck first.",
    });
    // 2) Owner turn in disallowed project -> filtered by allowedProjectKeys guardrail
    usageLedger.recordTurnEnd({
      agentId: "ag_u2",
      turnId: "t2",
      finishedAt: nowIso,
      owner: {
        id: "jerry",
        name: "Jerry",
        email: "jerry@acme.example",
        kind: "member",
        assignedAt: nowIso,
      },
      workspaceId: "prj_secret_other",
      branch: "main",
      provider: "antigravity",
      outcome: "failed",
      promptPreview: "Deploy secret billing service",
      resultSummary: "Failed",
      stopKind: "failed",
    });
    // 3) Teammate turn -> filtered out by personal bot scope
    usageLedger.recordTurnEnd({
      agentId: "ag_u3",
      turnId: "t3",
      finishedAt: nowIso,
      owner: {
        id: "alice",
        name: "Alice",
        email: "alice@acme.example",
        kind: "member",
        assignedAt: nowIso,
      },
      workspaceId: "prj_allowed",
      branch: "main",
      provider: "claude",
      outcome: "completed",
      promptPreview: "Alice private question",
      resultSummary: "Done",
      stopKind: "completed",
    });
    // 4) Bot-authored turn -> excluded by default when includeBotTurns=false
    usageLedger.recordTurnEnd({
      agentId: "ag_u4",
      turnId: "t4",
      finishedAt: nowIso,
      owner: {
        id: "jerry",
        name: "Jerry",
        email: "jerry@acme.example",
        kind: "bot",
        assignedAt: nowIso,
      },
      workspaceId: "prj_allowed",
      branch: "main",
      provider: "antigravity",
      outcome: "completed",
      promptPreview: "[Scheduled: Nightly] check",
      resultSummary: "OK",
      stopKind: "completed",
    });

    const tools = createBotBuiltinTools({
      bot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
      attributionGuard,
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
        { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
      ],
    });
    const byName = new Map(tools.map((t) => [t.name, t]));
    const ctx = {
      agent: { id: "ag_bot_run" },
      paseo: {
        workspaces: {
          list: async () => ({
            entries: [
              { id: "prj_allowed", projectDisplayName: "prj_allowed" },
              { id: "prj_secret_other", projectDisplayName: "prj_secret_other" },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          }),
        },
      } as unknown as PluginHookContext["paseo"],
      signal: new AbortController().signal,
    } as unknown as Parameters<(typeof tools)[number]["execute"]>[1];

    const digestTool = byName.get("bot_recent_work_digest")!;
    const digestRes = await digestTool.execute(
      { days: 7, maxItems: 25, includeBotTurns: false },
      ctx,
    );
    expect(digestRes.isError).toBeUndefined();
    const digestPayload = digestRes.structuredContent as {
      counts: { turnsScanned: number; correctionsOrFailures: number };
      correctionsAndFailures: Array<{ ownerId: string; workspaceId: string | null }>;
    };
    expect(digestPayload.counts.turnsScanned).toBe(1);
    expect(digestPayload.counts.correctionsOrFailures).toBe(1);
    expect(digestPayload.correctionsAndFailures[0]).toEqual(
      expect.objectContaining({
        turnId: "t1",
        ownerId: "jerry",
        workspaceId: "prj_allowed",
      }),
    );

    const proposeTool = byName.get("bot_propose_evolution")!;
    const missingSkillId = await proposeTool.execute(
      {
        target: "private_skill",
        title: "Missing id",
        rationale: "Test validation",
        proposedMarkdown: "# Skill",
      },
      ctx,
    );
    expect(missingSkillId.isError).toBe(true);

    const queued = await proposeTool.execute(
      {
        target: "soul",
        title: "Always verify typecheck",
        rationale: "User corrected twice",
        proposedMarkdown: "# Soul\n- Always run npm run typecheck before vitest.",
      },
      ctx,
    );
    expect(queued.isError).toBeUndefined();
    expect(memoryStore.listEvolutionProposals(bot.id, { status: "pending" })).toHaveLength(1);

    // Durable preference heuristic extraction (strip [from @member] BEFORE automated prefix check)
    expect(
      extractDurablePreferenceCandidate("[from @jerry] 请记住以后优先使用 pnpm 而不是 npm"),
    ).toBe("请记住以后优先使用 pnpm 而不是 npm");
    expect(
      extractDurablePreferenceCandidate(
        "[from @jerry] [Scheduled: Nightly] Always use strict mode",
      ),
    ).toBeNull();
    expect(
      extractDurablePreferenceCandidate("[from @alice] [Manual Run] remember to check logs"),
    ).toBeNull();
    expect(extractDurablePreferenceCandidate("[Scheduled: Daily] inspect")).toBeNull();
    expect(extractDurablePreferenceCandidate("好的，谢谢！")).toBeNull();

    // 5. Privacy & guardrail isolation regression checks:
    // (a) Team bot with includeBotTurns=true must NOT see another member's personal bot turns, only its own bot:* turns + member non-bot turns
    botStore.ensureBotDir("team-core-bot", "# Core Team Bot", "- Baseline");
    const teamBot = botStore.upsertBot({
      id: "team-core-bot",
      name: "Core Team Bot",
      templateId: "conductor",
      avatar: { kind: "preset", presetId: "conductor", color: "indigo" },
      scope: "team",
      ownerMemberId: "jerry",
      teamSlug: "core",
      maintainerMemberIds: [],
      primaryAgentId: "ag_team_core",
      memoryPolicy: {
        mode: "local",
        externalMcpIds: [],
        autoExtractMemory: true,
        coreMemoryMaxBytes: 8192,
      },
      mcpBindings: [],
      enabledHostSkillIds: [],
      enabledBuiltinToolGroups: ["orchestration", "ops"],
      webhooks: [],
      schedules: [],
      eventSubscriptions: [],
      guardrails: {
        ...DEFAULT_BOT_GUARDRAILS,
        allowedProjectKeys: ["prj_allowed"],
      },
      planGateEnabled: true,
      hidden: false,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    });

    usageLedger.recordTurnEnd({
      agentId: "ag_alice_personal_bot",
      turnId: "t_pbot",
      finishedAt: nowIso,
      owner: {
        id: "alice",
        name: "Alice",
        email: "alice@acme.example",
        kind: "member",
        assignedAt: nowIso,
      },
      workspaceId: "bot:alice-secret-personal",
      branch: null,
      provider: "claude",
      outcome: "completed",
      promptPreview: "Alice secret personal bot prompt",
      resultSummary: "Alice secret bot reply",
      stopKind: "completed",
    });
    usageLedger.recordTurnEnd({
      agentId: "ag_team_core",
      turnId: "t_tbot",
      finishedAt: nowIso,
      owner: {
        id: "bot:team-core-bot",
        name: "Core Team Bot",
        email: "team-core-bot@bot.local",
        kind: "bot",
        assignedAt: nowIso,
      },
      workspaceId: "bot:team-core-bot",
      branch: null,
      provider: "antigravity",
      outcome: "completed",
      promptPreview: "Own team bot digest turn",
      resultSummary: "Team digest ready",
      stopKind: "completed",
    });

    // (b) Over 30 non-permission handoff audit events must not crowd out permissionAudit, and disallowed workspaceId is filtered out
    usageLedger.recordAuditEvent({
      timestamp: nowIso,
      category: "permission",
      action: "permission.approve",
      riskLevel: "medium",
      actorSource: "in_place_ui",
      actorId: "jerry",
      workspaceId: "prj_allowed",
      summary: "Allowed workspace permission",
    });
    usageLedger.recordAuditEvent({
      timestamp: nowIso,
      category: "permission",
      action: "permission.approve",
      riskLevel: "high",
      actorSource: "in_place_ui",
      actorId: "jerry",
      workspaceId: "prj_secret_other",
      summary: "Secret workspace permission must be filtered",
    });
    for (let i = 0; i < 32; i += 1) {
      usageLedger.recordAuditEvent({
        timestamp: nowIso,
        category: "handoff",
        action: "handoff.create",
        riskLevel: "info",
        actorSource: "plugin_rpc",
        actorId: "jerry",
        workspaceId: "prj_allowed",
        summary: `Noise handoff ${i}`,
      });
    }

    const teamTools = createBotBuiltinTools({
      bot: teamBot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
      attributionGuard,
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
        { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
      ],
    });
    const teamDigestTool = teamTools.find((t) => t.name === "bot_recent_work_digest")!;
    const teamDigestRes = await teamDigestTool.execute(
      { days: 7, maxItems: 50, includeBotTurns: true },
      ctx,
    );
    const teamPayload = teamDigestRes.structuredContent as {
      recentHighlights: Array<{ workspaceId: string | null }>;
      permissionPatterns: Array<{ summary: string }>;
    };
    const seenWorkspaces = teamPayload.recentHighlights.map((h) => h.workspaceId);
    expect(seenWorkspaces).toContain("bot:team-core-bot");
    expect(seenWorkspaces).not.toContain("bot:alice-secret-personal");
    expect(teamPayload.permissionPatterns.map((p) => p.summary)).toEqual([
      "Allowed workspace permission",
    ]);
  });

  it("bot_handoff_workspace runs shared pipeline preserving prior human owner, writing HANDOFF.md, and notifying without self-loop", async () => {
    const repoDir = path.join(tmpDir, "repo-handoff-p0");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "feat/bot-handoff"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Alice"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "alice@acme.example"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    fs.writeFileSync(path.join(repoDir, "README.md"), "base\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "patch.ts"), "export const fixed = true;\n", "utf8");

    const wsMetadata: Record<string, unknown> = {
      [TEAM_COLLAB_OWNER_META_KEY]: {
        kind: "member",
        id: "alice",
        name: "Alice",
        email: "alice@acme.example",
        assignedAt: "2026-12-16T00:00:00.000Z",
      },
    };
    const sentToBots: Array<{ agentId: string; text: string }> = [];
    let botSeq = 0;
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      workspaces: {
        ref: (wsId: string) => ({
          refresh: async () => ({
            id: wsId,
            name: "Storefront Handoff",
            projectId: "proj_sf",
            projectDisplayName: "storefront",
            projectRootPath: repoDir,
            workspaceDirectory: repoDir,
            workspaceKind: "worktree",
            gitRuntime: { currentBranch: "feat/bot-handoff" },
            metadata: wsMetadata,
          }),
          current: () => ({
            id: wsId,
            name: "Storefront Handoff",
            workspaceDirectory: repoDir,
            projectRootPath: repoDir,
            metadata: wsMetadata,
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete wsMetadata[k];
              else wsMetadata[k] = v;
            }
          },
          setLabels: async () => {},
          agents: {
            list: async () => ({ entries: [] }),
          },
        }),
      },
      agents: {
        create: async () => ({ id: `ag_bot_${++botSeq}` }),
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: (agentId: string) => ({
          send: async (text: string) => {
            sentToBots.push({ agentId, text });
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const localScheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: runtime,
      usageLedger,
      botNotifier,
      getHostId: () => "m4",
    });

    const receivedOriginBotIds: Array<string | null> = [];
    const localTriage = new TriageMonitor({
      usageLedger,
      cacheWarmth: new CacheWarmthInspector(),
      getPolicies: () => ({ ...DEFAULT_TEAM_COLLAB_SETTINGS }),
      onHandoffNotified: (info) => {
        receivedOriginBotIds.push(info.originBotId ?? null);
        void localScheduler.handlePluginEvent(
          {
            kind: "handoff.created",
            hostId: "m4",
            projectKey: "storefront",
            projectName: "storefront",
            workspaceId: info.workspaceId,
            workspaceName: info.workspaceTitle ?? info.workspaceId,
            workspaceDir: repoDir,
            summary: info.event.note || "handoff",
            isBotOrigin: false,
            originBotId: info.originBotId ?? null,
          },
          mockPaseo,
        );
      },
    });

    await runtime.createBot(
      {
        id: "conductor",
        name: "Conductor",
        templateId: "conductor",
        scope: "team",
        actorMemberId: "jerry",
        enabledBuiltinToolGroups: ["orchestration", "notify"],
        eventSubscriptions: [
          {
            id: "cond-watch",
            eventKind: "handoff.created",
            promptTemplate: "Handle handoff {summary}",
            enabled: true,
          },
        ],
      },
      mockPaseo,
    );
    await runtime.createBot(
      {
        id: "messenger",
        name: "Messenger",
        templateId: "messenger",
        scope: "team",
        actorMemberId: "jerry",
        enabledBuiltinToolGroups: ["notify"],
        eventSubscriptions: [
          {
            id: "msg-watch",
            eventKind: "handoff.created",
            promptTemplate: "Broadcast {workspace}: {summary}",
            enabled: true,
          },
        ],
      },
      mockPaseo,
    );

    try {
      const conductorAgentId = botStore.getBot("conductor")!.primaryAgentId!;
      const messengerAgentId = botStore.getBot("messenger")!.primaryAgentId!;
      const tools = createBotBuiltinTools({
        bot: botStore.getBot("conductor")!,
        hostId: "m4",
        botStore,
        memoryStore,
        usageLedger,
        triageMonitor: localTriage,
        attributionGuard,
        botNotifier,
        triggeredByMemberId: "alice",
        getRosterMembers: () => [
          {
            id: "jerry",
            name: "Jerry",
            email: "jerry@acme.example",
            teams: ["core"],
            enabled: true,
          },
          {
            id: "alice",
            name: "Alice",
            email: "alice@acme.example",
            teams: ["core"],
            enabled: true,
          },
          { id: "carol", name: "Carol", email: "carol@acme.example", teams: ["qa"], enabled: true },
        ],
      });
      const revBefore = localTriage.getRevision();
      const handoffTool = tools.find((t) => t.name === "bot_handoff_workspace")!;
      const res = await handoffTool.execute(
        {
          workspaceId: "ws_handoff_p0",
          targetKind: "team",
          targetTeamSlug: "qa",
          note: "Ready for QA verification",
          interruptRunning: false,
          confirmed: true,
        },
        { agent: {} as never, paseo: mockPaseo, signal: new AbortController().signal },
      );

      expect(res.isError).toBeUndefined();
      const latestEvent = usageLedger.getLatestHandoffEvent("ws_handoff_p0");
      expect(latestEvent?.fromOwnerId).toBe("alice");
      expect(latestEvent?.changedFiles).toContain("patch.ts");
      expect(
        usageLedger.deriveSuggestedReturnTarget("ws_handoff_p0", { actorMemberId: "carol" })
          ?.memberId,
      ).toBe("alice");
      expect(fs.existsSync(path.join(repoDir, ".paseo", "HANDOFF.md"))).toBe(true);
      expect(localTriage.getRevision()).not.toBe(revBefore);

      // Flush async handlePluginEvent dedicated thread creation + send
      await new Promise((r) => setTimeout(r, 15));
      expect(receivedOriginBotIds).toEqual(["conductor"]);
      expect(sentToBots.some((m) => m.agentId === conductorAgentId)).toBe(false);
      const messengerEvtThread = memoryStore
        .listThreads("messenger")
        .find((t) => t.threadId.startsWith("thr_evt_"));
      expect(messengerEvtThread).toBeDefined();
      expect(messengerEvtThread?.isPrimary).toBe(false);
      expect(sentToBots.some((m) => m.agentId === messengerEvtThread!.agentId)).toBe(true);
      expect(sentToBots.some((m) => m.agentId === messengerAgentId)).toBe(false);
    } finally {
      localScheduler.dispose();
    }
  });

  it("bot_create_workspace rejects team bots without ownerMemberId and lists enabled roster + system-bot", async () => {
    let createCalls = 0;
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      projects: {
        list: async () => ({
          entries: [{ id: "proj_sf", displayName: "storefront", rootPath: "/repos/storefront" }],
        }),
      },
      workspaces: {
        create: async () => {
          createCalls += 1;
          return { id: "ws_should_not_create" };
        },
      },
      agents: {
        create: async () => ({ id: "ag_team_ws_guard" }),
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: () => ({ archive: async () => ({ archivedAt: new Date().toISOString() }) }),
      },
    } as unknown as PluginHookContext["paseo"];

    const bot = await runtime.createBot(
      {
        id: "team-ws-guard",
        name: "Team WS Guard",
        templateId: "conductor",
        scope: "team",
        actorMemberId: "jerry",
        enabledBuiltinToolGroups: ["orchestration"],
      },
      mockPaseo,
    );

    const tools = createBotBuiltinTools({
      bot: bot.summary.bot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
      attributionGuard,
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
        { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
        { id: "bob", name: "Bob", email: "bob@acme.example", teams: ["core"], enabled: false },
      ],
    });
    const createWsTool = tools.find((t) => t.name === "bot_create_workspace")!;

    const resOmitted = await createWsTool.execute(
      { projectId: "proj_sf", confirmed: true },
      { agent: {} as never, paseo: mockPaseo, signal: new AbortController().signal },
    );
    expect(resOmitted.isError).toBe(true);
    expect(resOmitted.text).toContain("jerry");
    expect(resOmitted.text).toContain("alice");
    expect(resOmitted.text).toContain("system-bot");
    expect(resOmitted.text).not.toContain("bob");
    expect(createCalls).toBe(0);

    const resNull = await createWsTool.execute(
      { projectId: "proj_sf", ownerMemberId: null, confirmed: true },
      { agent: {} as never, paseo: mockPaseo, signal: new AbortController().signal },
    );
    expect(resNull.isError).toBe(true);
    expect(createCalls).toBe(0);
  });

  it("persists bot_dispatches for idempotent callbacks to source thread and scopes ops tools", async () => {
    const sentMessages: Array<{ agentId: string; text: string }> = [];
    let botSeq = 0;
    const mockWorkspaces = [
      {
        id: "ws_storefront",
        name: "Storefront",
        projectDisplayName: "storefront",
        projectRootPath: "/repos/storefront",
        metadata: {
          [TEAM_COLLAB_OWNER_META_KEY]: {
            kind: "member",
            id: "jerry",
            name: "Jerry",
            email: "jerry@acme.example",
            assignedAt: "2026-12-16T00:00:00.000Z",
          },
        },
      },
      {
        id: "ws_secret",
        name: "Secret",
        projectDisplayName: "secret-repo",
        projectRootPath: "/repos/secret-repo",
        metadata: {
          [TEAM_COLLAB_OWNER_META_KEY]: {
            kind: "member",
            id: "alice",
            name: "Alice",
            email: "alice@acme.example",
            assignedAt: "2026-12-16T00:00:00.000Z",
          },
        },
      },
    ];
    const mockAgentsList = [
      { agent: { id: "ag_sf", workspaceId: "ws_storefront", cwd: "/repos/storefront" } },
      { agent: { id: "ag_secret", workspaceId: "ws_secret", cwd: "/repos/secret-repo" } },
    ];
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      workspaces: {
        list: async () => ({
          entries: mockWorkspaces,
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (wsId: string) => {
          const found = mockWorkspaces.find((w) => w.id === wsId) ?? null;
          return { refresh: async () => found, current: () => found };
        },
      },
      agents: {
        create: async () => ({ id: `ag_bot_cb_${++botSeq}` }),
        list: async () => ({
          entries: mockAgentsList,
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (agentId: string) => {
          const found = mockAgentsList.find((a) => a.agent.id === agentId)?.agent ?? null;
          return {
            refresh: async () => (found ? { agent: found } : null),
            current: () => found,
            send: async (text: string) => {
              sentMessages.push({ agentId, text });
            },
            archive: async () => ({ archivedAt: new Date().toISOString() }),
          };
        },
      },
    } as unknown as PluginHookContext["paseo"];

    const created = await runtime.createBot(
      {
        id: "dispatch-cb-bot",
        name: "Dispatch CB Bot",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
        enabledBuiltinToolGroups: ["orchestration", "ops"],
        guardrails: {
          ...DEFAULT_BOT_GUARDRAILS,
          writePolicy: "auto",
          allowedProjectKeys: ["storefront"],
        },
      },
      mockPaseo,
    );
    const secondThread = await runtime.createThread(
      {
        botId: "dispatch-cb-bot",
        actorMemberId: "jerry",
        title: "Release Track",
      },
      mockPaseo,
    );

    const botDef = botStore.getBot(created.summary.bot.id)!;
    const tools = createBotBuiltinTools({
      bot: botDef,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
      triageMonitor,
      attributionGuard,
      sourceThreadId: secondThread.thread.threadId,
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
        { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
      ],
    });
    const dispatchTool = tools.find((t) => t.name === "bot_dispatch_agent")!;
    const toolCtx = {
      agent: {} as never,
      paseo: mockPaseo,
      signal: new AbortController().signal,
    };

    const res1 = await dispatchTool.execute(
      { action: "send", agentId: "ag_sf", prompt: "Build feature", notifyOnComplete: true },
      toolCtx,
    );
    const dispatchId1 = (res1.structuredContent as { dispatchId: string }).dispatchId;
    expect(memoryStore.getBotDispatch(dispatchId1)?.sourceThreadId).toBe(
      secondThread.thread.threadId,
    );

    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_sf",
      workspaceId: "ws_storefront",
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultSummary: "Implemented checkout validation",
      changedFiles: ["src/checkout.ts"],
      paseo: mockPaseo,
    });
    // Calling turn-after a second time is a no-op (single delivery)
    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_sf",
      workspaceId: "ws_storefront",
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultSummary: "Duplicate",
      paseo: mockPaseo,
    });

    const threadCallbacks = sentMessages.filter(
      (m) =>
        m.agentId === secondThread.thread.agentId && m.text.includes("[Dispatched Agent Result]"),
    );
    expect(threadCallbacks).toHaveLength(1);
    expect(threadCallbacks[0]?.text).toContain("src/checkout.ts");

    // notifyOnComplete=false skips callback
    const resSilent = await dispatchTool.execute(
      { action: "send", agentId: "ag_sf", prompt: "Silent run", notifyOnComplete: false },
      toolCtx,
    );
    const dispatchId2 = (resSilent.structuredContent as { dispatchId: string }).dispatchId;
    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_sf",
      workspaceId: "ws_storefront",
      outcomeKind: "failed",
      stopKind: "error",
      asksUser: false,
      errorMessage: "OOM",
      paseo: mockPaseo,
    });
    expect(memoryStore.getBotDispatch(dispatchId2)?.status).toBe("failed");
    expect(
      sentMessages.filter(
        (m) => m.agentId === secondThread.thread.agentId && m.text.includes(dispatchId2),
      ),
    ).toHaveLength(0);

    // Closed/archived dispatched agent delivers closed notice once
    await dispatchTool.execute(
      { action: "send", agentId: "ag_sf", prompt: "Long task", notifyOnComplete: true },
      toolCtx,
    );
    await runtime.handleDispatchedAgentClosedOrArchived("ag_sf", mockPaseo);
    await runtime.handleDispatchedAgentClosedOrArchived("ag_sf", mockPaseo);
    expect(
      sentMessages.filter(
        (m) =>
          m.agentId === secondThread.thread.agentId && m.text.includes("[Dispatched Agent Closed]"),
      ),
    ).toHaveLength(1);

    // Personal + project scoping on ops tools
    const usageTool = tools.find((t) => t.name === "bot_usage_summary")!;
    const otherMemberUsage = await usageTool.execute({ days: 7, memberId: "alice" }, toolCtx);
    expect(otherMemberUsage.isError).toBe(true);

    const nowIso = new Date().toISOString();
    usageLedger.recordAuditEvent({
      timestamp: nowIso,
      category: "permission",
      action: "permission.approve",
      riskLevel: "info",
      actorSource: "in_place_ui",
      actorId: "jerry",
      workspaceId: "ws_storefront",
      summary: "Jerry storefront audit",
    });
    usageLedger.recordAuditEvent({
      timestamp: nowIso,
      category: "permission",
      action: "permission.approve",
      riskLevel: "high",
      actorSource: "in_place_ui",
      actorId: "alice",
      workspaceId: "ws_secret",
      summary: "Alice secret audit",
    });
    const auditTool = tools.find((t) => t.name === "bot_audit_recent")!;
    const auditRes = await auditTool.execute({ limit: 20 }, toolCtx);
    const auditSummaries = (
      auditRes.structuredContent as { events: Array<{ summary: string }> }
    ).events.map((e) => e.summary);
    expect(auditSummaries).toContain("Jerry storefront audit");
    expect(auditSummaries).not.toContain("Alice secret audit");
  });

  it("provides bot_inspect_agent, bot_triage_ack, bot_stop_agent, bot_handoff_annotate, and multi-target bot_notify_teammates navigation", async () => {
    const repoDir = path.join(tmpDir, "repo-p1-tools");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "feat/p1-tools"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Jerry"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "jerry@acme.example"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "app.ts"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    let stoppedAgentIds: string[] = [];
    const wsMetadata: Record<string, unknown> = {
      [TEAM_COLLAB_OWNER_META_KEY]: {
        kind: "member",
        id: "jerry",
        name: "Jerry",
        email: "jerry@acme.example",
        assignedAt: "2026-12-16T00:00:00.000Z",
      },
    };
    const mockWorkspaces = [
      {
        id: "ws_sf_p1",
        name: "Storefront P1",
        projectDisplayName: "storefront",
        projectRootPath: repoDir,
        workspaceDirectory: repoDir,
        metadata: wsMetadata,
      },
      {
        id: "ws_other_p1",
        name: "Other Project",
        projectDisplayName: "payments",
        projectRootPath: "/repos/payments",
        workspaceDirectory: "/repos/payments",
        metadata: {},
      },
    ];
    const mockAgents = [
      {
        agent: {
          id: "ag_worker_p1",
          workspaceId: "ws_sf_p1",
          cwd: repoDir,
          title: "Storefront Worker",
          status: "running",
          pendingPermissions: [{ id: "perm_1" }],
          metadata: {},
        },
      },
      {
        agent: {
          id: "ag_other_p1",
          workspaceId: "ws_other_p1",
          cwd: "/repos/payments",
          title: "Payments Worker",
          status: "running",
          pendingPermissions: [],
          metadata: {},
        },
      },
      {
        agent: {
          id: "ag_bot_internal",
          workspaceId: "bot:full-p1-bot",
          cwd: path.join(tmpDir, "bots", "full-p1-bot"),
          title: "Bot Thread",
          status: "idle",
          metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "full-p1-bot" },
        },
      },
    ];

    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      workspaces: {
        list: async () => ({
          entries: mockWorkspaces,
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (wsId: string) => {
          const found = mockWorkspaces.find((w) => w.id === wsId) ?? null;
          return { refresh: async () => found, current: () => found };
        },
      },
      agents: {
        create: async () => ({ id: "ag_full_p1" }),
        list: async () => ({
          entries: mockAgents,
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (agentId: string) => {
          const found = mockAgents.find((a) => a.agent.id === agentId)?.agent ?? null;
          return {
            refresh: async () => (found ? { agent: found } : null),
            current: () => found,
            stop: async () => {
              stoppedAgentIds.push(agentId);
            },
            archive: async () => ({ archivedAt: new Date().toISOString() }),
          };
        },
      },
    } as unknown as PluginHookContext["paseo"];

    await runtime.createBot(
      {
        id: "full-p1-bot",
        name: "Full P1 Bot",
        templateId: "conductor",
        scope: "team",
        actorMemberId: "jerry",
        enabledBuiltinToolGroups: ["orchestration", "ops", "notify"],
        guardrails: {
          ...DEFAULT_BOT_GUARDRAILS,
          writePolicy: "confirm",
          allowedProjectKeys: ["storefront"],
        },
      },
      mockPaseo,
    );

    usageLedger.recordTurnEnd({
      agentId: "ag_worker_p1",
      turnId: "turn_p1_1",
      finishedAt: new Date().toISOString(),
      owner: {
        kind: "member",
        id: "jerry",
        name: "Jerry",
        email: "jerry@acme.example",
        assignedAt: new Date().toISOString(),
      },
      workspaceId: "ws_sf_p1",
      provider: "claude",
      outcome: "completed",
      resultSummary: "Built P1 hook",
      stopKind: "completed",
    });

    const tools = new Map(
      createBotBuiltinTools({
        bot: botStore.getBot("full-p1-bot")!,
        hostId: "m4",
        botStore,
        memoryStore,
        usageLedger,
        triageMonitor,
        attributionGuard,
        botNotifier,
        getRosterMembers: () => [
          {
            id: "jerry",
            name: "Jerry",
            email: "jerry@acme.example",
            teams: ["core"],
            enabled: true,
          },
          { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["qa"], enabled: true },
        ],
      }).map((t) => [t.name, t]),
    );
    const toolCtx = {
      agent: {} as never,
      paseo: mockPaseo,
      signal: new AbortController().signal,
    };

    // 1. bot_inspect_agent inspects allowed worker & blocks out-of-scope / internal bot
    const inspectOk = await tools
      .get("bot_inspect_agent")!
      .execute({ agentId: "ag_worker_p1" }, toolCtx);
    expect(inspectOk.isError).toBeUndefined();
    const inspected = inspectOk.structuredContent as {
      agentId: string;
      pendingPermissionCount: number;
      recentTurns: Array<{ turnId: string }>;
    };
    expect(inspected.agentId).toBe("ag_worker_p1");
    expect(inspected.pendingPermissionCount).toBe(1);
    expect(inspected.recentTurns.map((t) => t.turnId)).toContain("turn_p1_1");

    const inspectOut = await tools
      .get("bot_inspect_agent")!
      .execute({ agentId: "ag_other_p1" }, toolCtx);
    expect(inspectOut.isError).toBe(true);
    const inspectBot = await tools
      .get("bot_inspect_agent")!
      .execute({ agentId: "ag_bot_internal" }, toolCtx);
    expect(inspectBot.isError).toBe(true);

    // 2. bot_triage_ack marks read & records audit
    const ackRes = await tools
      .get("bot_triage_ack")!
      .execute({ agentId: "ag_worker_p1", workspaceId: "ws_sf_p1", action: "ack" }, toolCtx);
    expect(ackRes.isError).toBeUndefined();

    // 3. bot_stop_agent obeys writePolicy="confirm", stops in-scope worker, blocks out-of-scope
    const stopUnconfirmed = await tools
      .get("bot_stop_agent")!
      .execute({ agentId: "ag_worker_p1", confirmed: false }, toolCtx);
    expect(stopUnconfirmed.structuredContent).toEqual({ confirmationRequired: true });
    expect(stoppedAgentIds).toEqual([]);

    const stopOk = await tools
      .get("bot_stop_agent")!
      .execute({ agentId: "ag_worker_p1", reason: "Loop detected", confirmed: true }, toolCtx);
    expect(stopOk.isError).toBeUndefined();
    expect(stoppedAgentIds).toEqual(["ag_worker_p1"]);

    const stopOut = await tools
      .get("bot_stop_agent")!
      .execute({ agentId: "ag_other_p1", confirmed: true }, toolCtx);
    expect(stopOut.isError).toBe(true);

    // 4. bot_handoff_annotate writes annotation & updates .paseo/HANDOFF.md
    const annRes = await tools.get("bot_handoff_annotate")!.execute(
      {
        workspaceId: "ws_sf_p1",
        anchorType: "file",
        anchorKey: "app.ts",
        kind: "action_required",
        body: "Verify P1 edge test",
        confirmed: true,
      },
      toolCtx,
    );
    expect(annRes.isError).toBeUndefined();
    expect(fs.readFileSync(path.join(repoDir, ".paseo", "HANDOFF.md"), "utf8")).toContain(
      "Verify P1 edge test",
    );

    // 5. bot_notify_teammates routes per-target sound alerts and supports workspace/agent deep-link
    const emitted: SoundAlertEventPayload[] = [];
    const unsub = soundAlertHub.addSubscriber((ev) => {
      emitted.push(ev);
    });
    const prevNotifs = sentNotifications.length;
    await tools.get("bot_notify_teammates")!.execute(
      {
        targetMemberIds: ["alice", "jerry"],
        title: "Handoff Ready",
        body: "Inspect ws_sf_p1",
        severity: "warning",
        workspaceId: "ws_sf_p1",
      },
      toolCtx,
    );
    await tools.get("bot_notify_teammates")!.execute(
      {
        targetTeamSlugs: ["qa"],
        title: "Agent Blocked",
        body: "Needs check",
        severity: "urgent",
        agentId: "ag_worker_p1",
      },
      toolCtx,
    );
    unsub();

    expect(emitted.filter((e) => e.handoffTargetId === "alice")).toHaveLength(1);
    expect(emitted.filter((e) => e.handoffTargetId === "jerry")).toHaveLength(1);
    expect(sentNotifications[prevNotifs]?.open).toEqual({
      type: "workspace",
      workspaceId: "ws_sf_p1",
    });
    expect(sentNotifications[prevNotifs + 1]?.open).toEqual({
      type: "agent",
      agentId: "ag_worker_p1",
    });

    const auditActions = usageLedger.queryAuditEvents({ limit: 30 }).events.map((ev) => ev.action);
    expect(auditActions).toEqual(
      expect.arrayContaining(["bot.triage_ack", "bot.stop_agent", "bot.handoff_annotate"]),
    );
  });

  it("supports groupBy='bot' on bot_usage_summary, bot_usage_turns filtering/scoping, high-limit bot_audit_recent, and untruncated bot_recent_work_digest with turnId", async () => {
    const teamCurator = botStore.upsertBot({
      id: "curator-test",
      name: "Curator Test",
      templateId: "ops",
      avatar: { kind: "preset", presetId: "ops", color: "indigo" },
      scope: "team",
      ownerMemberId: "jerry",
      teamSlug: null,
      maintainerMemberIds: [],
      primaryAgentId: "ag_curator",
      memoryPolicy: {
        mode: "local",
        externalMcpIds: [],
        autoExtractMemory: true,
        coreMemoryMaxBytes: 8192,
      },
      mcpBindings: [],
      enabledHostSkillIds: [],
      enabledBuiltinToolGroups: ["ops"],
      webhooks: [],
      schedules: [],
      eventSubscriptions: [],
      guardrails: {
        ...DEFAULT_BOT_GUARDRAILS,
        allowedProjectKeys: [],
      },
      planGateEnabled: true,
      hidden: false,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    });

    const personalBot = botStore.upsertBot({
      id: "jerry-personal-usage",
      name: "Jerry Personal Usage",
      templateId: "ops",
      avatar: { kind: "preset", presetId: "ops", color: "indigo" },
      scope: "personal",
      ownerMemberId: "jerry",
      teamSlug: null,
      maintainerMemberIds: [],
      primaryAgentId: "ag_jerry_u",
      memoryPolicy: {
        mode: "local",
        externalMcpIds: [],
        autoExtractMemory: true,
        coreMemoryMaxBytes: 8192,
      },
      mcpBindings: [],
      enabledHostSkillIds: [],
      enabledBuiltinToolGroups: ["ops"],
      webhooks: [],
      schedules: [],
      eventSubscriptions: [],
      guardrails: {
        ...DEFAULT_BOT_GUARDRAILS,
        allowedProjectKeys: [],
      },
      planGateEnabled: true,
      hidden: false,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    });

    const nowMs = Date.now();
    const recentIso = new Date(nowMs - 3_600_000).toISOString();
    const staleIso = new Date(nowMs - 10 * 86_400_000).toISOString();

    const jerryOwner = {
      id: "jerry",
      name: "Jerry",
      email: "jerry@acme.example",
      kind: "member" as const,
      assignedAt: recentIso,
    };
    const aliceOwner = {
      id: "alice",
      name: "Alice",
      email: "alice@acme.example",
      kind: "member" as const,
      assignedAt: recentIso,
    };

    // Bot & non-bot turns for groupBy="bot" and bot_usage_turns
    usageLedger.recordTurnEnd({
      agentId: "ag_cur_1",
      turnId: "turn_cur_1",
      finishedAt: recentIso,
      owner: jerryOwner,
      workspaceId: "bot:curator-test",
      provider: "claude",
      model: "claude-sonnet-4-5",
      outcome: "completed",
      currentUsage: {
        inputTokens: 1000,
        cachedInputTokens: 200,
        outputTokens: 300,
        totalCostUsd: 0.4,
      },
    });
    usageLedger.recordTurnEnd({
      agentId: "ag_ops_1",
      turnId: "turn_ops_fail",
      finishedAt: recentIso,
      owner: jerryOwner,
      workspaceId: "bot:ops-guard",
      provider: "claude",
      model: "claude-opus-4-5",
      outcome: "failed",
      stopKind: "failed",
      currentUsage: {
        inputTokens: 2000,
        cachedInputTokens: 100,
        outputTokens: 400,
        totalCostUsd: 0.9,
      },
    });
    usageLedger.recordTurnEnd({
      agentId: "ag_ws_1",
      turnId: "turn_ws_1",
      finishedAt: recentIso,
      owner: jerryOwner,
      workspaceId: "ws_alpha",
      provider: "claude",
      model: "claude-sonnet-4-5",
      outcome: "completed",
      currentUsage: {
        inputTokens: 500,
        cachedInputTokens: 50,
        outputTokens: 150,
        totalCostUsd: 0.2,
      },
    });
    usageLedger.recordTurnEnd({
      agentId: "ag_ws_2",
      turnId: "turn_ws_2_fail",
      finishedAt: recentIso,
      owner: aliceOwner,
      workspaceId: "ws_beta",
      provider: "claude",
      model: "claude-opus-4-5",
      outcome: "failed",
      stopKind: "failed",
      currentUsage: {
        inputTokens: 1500,
        cachedInputTokens: 0,
        outputTokens: 250,
        totalCostUsd: 0.7,
      },
    });
    // Old turn outside 3-day window
    usageLedger.recordTurnEnd({
      agentId: "ag_old",
      turnId: "turn_old_expensive",
      finishedAt: staleIso,
      owner: jerryOwner,
      workspaceId: "ws_alpha",
      provider: "claude",
      model: "claude-opus-4-5",
      outcome: "failed",
      stopKind: "failed",
      currentUsage: {
        inputTokens: 5000,
        cachedInputTokens: 0,
        outputTokens: 1000,
        totalCostUsd: 2.5,
      },
    });

    const teamTools = createBotBuiltinTools({
      bot: teamCurator,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
    });
    const teamByName = new Map(teamTools.map((t) => [t.name, t]));
    const personalTools = createBotBuiltinTools({
      bot: personalBot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
    });
    const personalByName = new Map(personalTools.map((t) => [t.name, t]));
    const toolCtx = {
      agent: { id: "ag_curator" },
      paseo: {} as PluginHookContext["paseo"],
      signal: new AbortController().signal,
    } as never;

    // 1. bot_usage_summary groupBy="bot"
    const botSummaryRes = await teamByName
      .get("bot_usage_summary")!
      .execute({ days: 7, groupBy: "bot" }, toolCtx);
    expect(botSummaryRes.isError).toBeUndefined();
    const byBot = (
      botSummaryRes.structuredContent as {
        byBot: Array<{
          botId: string;
          turns: number;
          failedTurns: number;
          inputTokens: number;
          cachedInputTokens: number;
          outputTokens: number;
          totalCostUsd: number;
        }>;
      }
    ).byBot;
    expect(byBot.find((b) => b.botId === "ops-guard")).toEqual({
      botId: "ops-guard",
      turns: 1,
      failedTurns: 1,
      inputTokens: 2000,
      cachedInputTokens: 100,
      outputTokens: 400,
      totalCostUsd: 0.9,
    });
    expect(byBot.find((b) => b.botId === "non-bot")).toEqual({
      botId: "non-bot",
      turns: 2,
      failedTurns: 1,
      inputTokens: 2000,
      cachedInputTokens: 50,
      outputTokens: 400,
      totalCostUsd: 0.9,
    });
    expect(byBot.find((b) => b.botId === "curator-test")).toEqual({
      botId: "curator-test",
      turns: 1,
      failedTurns: 0,
      inputTokens: 1000,
      cachedInputTokens: 200,
      outputTokens: 300,
      totalCostUsd: 0.4,
    });

    // 2. bot_usage_turns: window, failedOnly, minCostUsd, limit vs total, and personal scope isolation
    const allRecentTurns = await teamByName
      .get("bot_usage_turns")!
      .execute({ days: 3, limit: 2 }, toolCtx);
    const allRecentSc = allRecentTurns.structuredContent as {
      days: number;
      total: number;
      turns: Array<{
        turnId: string | null;
        totalCostUsd: number;
        startedAt: string;
        outcome: string;
      }>;
    };
    expect(allRecentSc.days).toBe(3);
    expect(allRecentSc.total).toBe(4);
    expect(allRecentSc.turns).toHaveLength(2);
    expect(allRecentSc.turns.map((t) => t.turnId)).toEqual(["turn_ops_fail", "turn_ws_2_fail"]);
    expect(allRecentSc.turns[0]?.startedAt).toBe(recentIso);

    const failedMinCostTurns = await teamByName
      .get("bot_usage_turns")!
      .execute({ days: 3, failedOnly: true, minCostUsd: 0.8, limit: 50 }, toolCtx);
    const failedMinSc = failedMinCostTurns.structuredContent as {
      total: number;
      turns: Array<{ turnId: string | null }>;
    };
    expect(failedMinSc.total).toBe(1);
    expect(failedMinSc.turns.map((t) => t.turnId)).toEqual(["turn_ops_fail"]);

    const windowTurns = await teamByName
      .get("bot_usage_turns")!
      .execute({ days: 15, minCostUsd: 2.0, limit: 50 }, toolCtx);
    expect(
      (windowTurns.structuredContent as { turns: Array<{ turnId: string | null }> }).turns.map(
        (t) => t.turnId,
      ),
    ).toEqual(["turn_old_expensive"]);

    // Personal bot must NOT see alice's turn_ws_2_fail
    const personalTurns = await personalByName
      .get("bot_usage_turns")!
      .execute({ days: 3, limit: 50 }, toolCtx);
    const personalIds = (
      personalTurns.structuredContent as { turns: Array<{ turnId: string | null }> }
    ).turns.map((t) => t.turnId);
    expect(personalIds).toEqual(["turn_ops_fail", "turn_cur_1", "turn_ws_1"]);
    expect(personalIds).not.toContain("turn_ws_2_fail");

    // 3. bot_audit_recent supports limit up to 500 (no longer capped at 50)
    for (let i = 0; i < 65; i += 1) {
      usageLedger.recordAuditEvent({
        timestamp: recentIso,
        category: "policy_guard",
        action: `audit.bulk.${i}`,
        riskLevel: "info",
        actorSource: "system",
        actorId: "jerry",
        summary: `Bulk audit ${i}`,
      });
    }
    const bulkAuditRes = await teamByName.get("bot_audit_recent")!.execute({ limit: 120 }, toolCtx);
    expect(
      (bulkAuditRes.structuredContent as { events: unknown[] }).events.length,
    ).toBeGreaterThanOrEqual(65);

    // 4. bot_recent_work_digest large window (> 100 turns) no longer truncates and includes turnId
    for (let i = 0; i < 126; i += 1) {
      usageLedger.recordTurnEnd({
        agentId: `ag_bulk_${i}`,
        turnId: `turn_bulk_${i}`,
        finishedAt: recentIso,
        owner: jerryOwner,
        workspaceId: "ws_alpha",
        provider: "claude",
        model: "claude-sonnet-4-5",
        outcome: i === 0 ? "failed" : "completed",
        stopKind: i === 0 ? "failed" : "completed",
        promptPreview: `Bulk task ${i}`,
        resultSummary: `Summary ${i}`,
      });
    }
    const largeDigestRes = await teamByName
      .get("bot_recent_work_digest")!
      .execute({ days: 7, maxItems: 200, includeBotTurns: true }, toolCtx);
    const largeDigestSc = largeDigestRes.structuredContent as {
      counts: { turnsScanned: number };
      correctionsAndFailures: Array<{ turnId?: string | null }>;
      recentHighlights: Array<{ turnId?: string | null }>;
    };
    // 4 recent turns from above (including bot:curator-test) + 126 bulk turns = 129 (bot:ops-guard excluded unless own bot)
    // Wait: teamCurator's ownBotWorkspaceId is "bot:curator-test", so bot:ops-guard is excluded by queryWorkDigest;
    // 3 non-ops-guard recent turns + 126 bulk turns = 129 turns in scope!
    expect(largeDigestSc.counts.turnsScanned).toBe(129);
    expect(largeDigestSc.correctionsAndFailures.some((r) => r.turnId === "turn_bulk_0")).toBe(true);
    expect(largeDigestSc.recentHighlights.some((r) => typeof r.turnId === "string")).toBe(true);
  });

  function upsertScopedOpsBot(
    id: string,
    primaryAgentId: string,
    options: { scope?: "personal" | "team"; allowedProjectKeys?: string[] } = {},
  ) {
    return botStore.upsertBot({
      id,
      name: `${id} bot`,
      templateId: "ops",
      avatar: { kind: "preset", presetId: "ops", color: "indigo" },
      scope: options.scope ?? "personal",
      ownerMemberId: "jerry",
      teamSlug: null,
      maintainerMemberIds: [],
      primaryAgentId,
      memoryPolicy: {
        mode: "local",
        externalMcpIds: [],
        autoExtractMemory: true,
        coreMemoryMaxBytes: 8192,
      },
      mcpBindings: [],
      enabledHostSkillIds: [],
      enabledBuiltinToolGroups: ["ops"],
      webhooks: [],
      schedules: [],
      eventSubscriptions: [],
      guardrails: {
        ...DEFAULT_BOT_GUARDRAILS,
        allowedProjectKeys: options.allowedProjectKeys ?? [],
      },
      planGateEnabled: true,
      hidden: false,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    });
  }

  function recordPermissionAudit(
    actorId: string,
    ageMs: number,
    index: number,
    extras: { riskLevel?: "info" | "medium" | "high"; workspaceId?: string | null } = {},
  ) {
    usageLedger.recordAuditEvent({
      timestamp: new Date(Date.now() - ageMs).toISOString(),
      category: "permission",
      action: "permission.approve",
      riskLevel: extras.riskLevel ?? "medium",
      actorSource: "in_place_ui",
      actorId,
      workspaceId: extras.workspaceId ?? null,
      summary: `Permission decision ${index}`,
    });
  }

  const opsToolCtx = (agentId: string, paseo: unknown = {}) =>
    ({
      agent: { id: agentId },
      paseo: paseo as PluginHookContext["paseo"],
      signal: new AbortController().signal,
    }) as never;

  it("fails closed on allowedProjectKeys for bot_usage_summary, bot_usage_turns, and bot_audit_recent when workspaces.list is missing or throws", async () => {
    const scopedBot = upsertScopedOpsBot("scoped-fail-closed", "ag_sfc", {
      scope: "team",
      allowedProjectKeys: ["storefront"],
    });
    const recentIso = new Date().toISOString();
    usageLedger.recordTurnEnd({
      agentId: "ag_secret",
      turnId: "turn_secret_ws",
      finishedAt: recentIso,
      owner: {
        id: "alice",
        name: "Alice",
        email: "alice@acme.example",
        kind: "member",
        assignedAt: recentIso,
      },
      workspaceId: "ws_secret_repo",
      provider: "claude",
      model: "claude-sonnet-4-5",
      outcome: "completed",
      currentUsage: { inputTokens: 1000, outputTokens: 200, totalCostUsd: 1.5 },
    });
    recordPermissionAudit("alice", 1000, 1, {
      riskLevel: "high",
      workspaceId: "ws_secret_repo",
    });

    const tools = createBotBuiltinTools({
      bot: scopedBot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
    });
    const byName = new Map(tools.map((t) => [t.name, t]));
    const refusedMsg =
      "Refused: unable to verify allowedProjectKeys because workspaces.list is unavailable.";

    const contexts = [
      opsToolCtx("ag_sfc", {}),
      opsToolCtx("ag_sfc", {
        workspaces: {
          list: async () => {
            throw new Error("daemon disconnected");
          },
        },
      }),
    ];

    for (const ctx of contexts) {
      const summaryRes = await byName.get("bot_usage_summary")!.execute({ days: 7 }, ctx);
      expect(summaryRes.isError).toBe(true);
      expect(summaryRes.text).toBe(refusedMsg);

      const turnsRes = await byName.get("bot_usage_turns")!.execute({ days: 7, limit: 50 }, ctx);
      expect(turnsRes.isError).toBe(true);
      expect(turnsRes.text).toBe(refusedMsg);

      const auditRes = await byName.get("bot_audit_recent")!.execute({ limit: 50 }, ctx);
      expect(auditRes.isError).toBe(true);
      expect(auditRes.text).toBe(refusedMsg);
    }
  });

  it("bot_audit_recent scopes personal and project bots in SQL with exact totalCount/hasMore/countsByRisk", async () => {
    const personalBot = upsertScopedOpsBot("jerry-personal-audit", "ag_jerry_a", {
      scope: "personal",
    });
    // Owner + own-bot events are older than 300 high-risk events from other members.
    for (let i = 0; i < 30; i += 1) {
      recordPermissionAudit("jerry", 10_000_000 + i * 1000, i, { riskLevel: "medium" });
    }
    recordPermissionAudit("bot:jerry-personal-audit", 10_000_000, 99, { riskLevel: "info" });
    for (let i = 0; i < 300; i += 1) {
      recordPermissionAudit("alice", i * 1000, i, { riskLevel: "high" });
    }

    const personalTools = createBotBuiltinTools({
      bot: personalBot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
    });
    const personalAudit = personalTools.find((t) => t.name === "bot_audit_recent")!;
    const toolCtx = opsToolCtx("ag_jerry_a");

    const paged = (await personalAudit.execute({ limit: 20 }, toolCtx)).structuredContent as {
      totalCount: number;
      hasMore: boolean;
      truncated?: boolean;
      countsByRisk: { high: number; medium: number; info: number };
      events: Array<{ actorId: string }>;
    };
    expect(paged.events).toHaveLength(20);
    expect(
      paged.events.every((e) => e.actorId === "jerry" || e.actorId === "bot:jerry-personal-audit"),
    ).toBe(true);
    expect(paged.totalCount).toBe(31);
    expect(paged.hasMore).toBe(true);
    expect(paged.truncated).toBe(true);
    expect(paged.countsByRisk).toEqual({ high: 0, medium: 30, info: 1 });

    const full = (await personalAudit.execute({ limit: 50 }, toolCtx)).structuredContent as {
      totalCount: number;
      hasMore: boolean;
      truncated?: boolean;
      countsByRisk: { high: number; medium: number; info: number };
      events: unknown[];
    };
    expect(full.events).toHaveLength(31);
    expect(full.totalCount).toBe(31);
    expect(full.hasMore).toBe(false);
    expect(full.truncated).toBe(false);
    expect(full.countsByRisk).toEqual({ high: 0, medium: 30, info: 1 });

    // Project-scoped team bot must NOT leak disallowed-workspace high-risk counts
    const projectBot = upsertScopedOpsBot("proj-audit-bot", "ag_proj_a", {
      scope: "team",
      allowedProjectKeys: ["storefront"],
    });
    recordPermissionAudit("jerry", 25_000_000, 1, {
      riskLevel: "info",
      workspaceId: "ws_sf_allowed",
    });
    recordPermissionAudit("bot:proj-audit-bot", 25_000_000, 2, {
      riskLevel: "medium",
      workspaceId: null,
    });
    recordPermissionAudit("alice", 1000, 3, {
      riskLevel: "high",
      workspaceId: "ws_other_forbidden",
    });
    recordPermissionAudit("alice", 1000, 4, {
      riskLevel: "high",
      workspaceId: null,
    });

    const projectTools = createBotBuiltinTools({
      bot: projectBot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
    });
    const projectAuditRes = await projectTools
      .find((t) => t.name === "bot_audit_recent")!
      .execute(
        { limit: 10 },
        opsToolCtx("ag_proj_a", {
          workspaces: {
            list: async () => ({
              entries: [
                { id: "ws_sf_allowed", projectDisplayName: "storefront" },
                { id: "ws_other_forbidden", projectDisplayName: "billing" },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            }),
          },
        }),
      );
    const projectSc = projectAuditRes.structuredContent as {
      totalCount: number;
      hasMore: boolean;
      countsByRisk: { high: number; medium: number; info: number };
      events: Array<{ workspaceId: string | null; actorId: string }>;
    };
    expect(projectSc.totalCount).toBe(2);
    expect(projectSc.hasMore).toBe(false);
    expect(projectSc.countsByRisk).toEqual({ high: 0, medium: 1, info: 1 });
    expect(projectSc.events).toHaveLength(2);
    expect(
      projectSc.events.every(
        (e) => e.workspaceId === "ws_sf_allowed" || e.actorId === "bot:proj-audit-bot",
      ),
    ).toBe(true);
  });

  it("bot_usage_turns exposes toolCallCount, cachedInputTokens, and nudgeKind from turn_events", async () => {
    const teamBot = upsertScopedOpsBot("curator-turn-fields", "ag_tf", { scope: "team" });
    const recentIso = new Date(Date.now() - 60_000).toISOString();
    usageLedger.recordTurnEnd({
      agentId: "ag_tf_1",
      turnId: "turn_with_fields",
      finishedAt: recentIso,
      owner: {
        id: "jerry",
        name: "Jerry",
        email: "jerry@acme.example",
        kind: "member",
        assignedAt: recentIso,
      },
      workspaceId: "ws_alpha",
      provider: "claude",
      model: "claude-sonnet-4-5",
      outcome: "completed",
      toolCallCount: 17,
      nudgeKind: "keep-going",
      currentUsage: {
        inputTokens: 4000,
        cachedInputTokens: 1500,
        outputTokens: 600,
        totalCostUsd: 0.75,
      },
    });

    const tools = createBotBuiltinTools({
      bot: teamBot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
    });
    const res = await tools
      .find((t) => t.name === "bot_usage_turns")!
      .execute({ days: 7, limit: 10 }, opsToolCtx("ag_tf"));
    const turn = (
      res.structuredContent as {
        turns: Array<{
          turnId: string | null;
          toolCallCount: number;
          cachedInputTokens: number;
          nudgeKind: string | null;
        }>;
      }
    ).turns.find((t) => t.turnId === "turn_with_fields");
    expect(turn).toMatchObject({
      turnId: "turn_with_fields",
      toolCallCount: 17,
      cachedInputTokens: 1500,
      nudgeKind: "keep-going",
    });

    // Non-finite limits safely clamp instead of failing SQLite LIMIT binding
    expect(
      usageLedger.queryWorkDigest({ sinceIso: "2020-01-01T00:00:00.000Z", limit: Number.NaN })
        .length,
    ).toBeGreaterThanOrEqual(1);
    expect(
      usageLedger.queryUsageTurns({
        sinceIso: "2020-01-01T00:00:00.000Z",
        limit: Number.POSITIVE_INFINITY,
      }).turns.length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("bot_usage_summary derives its day window from local dates so today's partial-day turns are included", async () => {
    const personalBot = upsertScopedOpsBot("jerry-personal-usage-dates", "ag_jerry_ud", {
      scope: "personal",
    });
    const previousTz = process.env.TZ;
    vi.useFakeTimers({ now: Date.parse("2026-12-18T17:00:00.000Z"), toFake: ["Date"] });
    try {
      // Local now = 2026-12-19 01:00 (Asia/Shanghai); the ledger stores `date` in local time.
      process.env.TZ = "Asia/Shanghai";
      usageLedger.recordTurnEnd({
        agentId: "ag_jerry_ud",
        turnId: "turn_ud_local_day",
        finishedAt: "2026-12-18T16:30:00.000Z",
        owner: {
          id: "jerry",
          name: "Jerry",
          email: "jerry@acme.example",
          kind: "member",
          assignedAt: "2026-12-15T00:00:00.000Z",
        },
        workspaceId: "bot:jerry-personal-usage-dates",
        provider: "claude",
        model: "claude-sonnet-4-5",
        outcome: "completed",
        currentUsage: {
          inputTokens: 1000,
          cachedInputTokens: 200,
          outputTokens: 300,
          totalCostUsd: 0.4,
        },
      });
      const tools = createBotBuiltinTools({
        bot: personalBot,
        hostId: "m4",
        botStore,
        memoryStore,
        usageLedger,
      });
      const summaryRes = await tools
        .find((t) => t.name === "bot_usage_summary")!
        .execute({ days: 1, groupBy: "bot" }, opsToolCtx("ag_jerry_ud"));
      const window = JSON.parse(summaryRes.text ?? "{}") as { fromDate: string; toDate: string };
      const sc = summaryRes.structuredContent as {
        totals: { turns: number };
        byBot: Array<{ botId: string; turns: number }>;
      };
      expect(window.fromDate).toBe("2026-12-19");
      expect(window.toDate).toBe("2026-12-19");
      expect(sc.totals.turns).toBe(1);
      expect(sc.byBot.find((b) => b.botId === "jerry-personal-usage-dates")?.turns).toBe(1);
    } finally {
      if (previousTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = previousTz;
      }
      vi.useRealTimers();
    }
  });

  it("bot_recent_work_digest reports exact turnsInWindow/truncated, caps recentHighlights at 15, and scopes owner permission events in SQL", async () => {
    const personalBot = upsertScopedOpsBot("jerry-personal-digest", "ag_jerry_d", {
      scope: "personal",
    });
    const recentIso = new Date(Date.now() - 60_000).toISOString();
    const jerryOwner = {
      id: "jerry",
      name: "Jerry",
      email: "jerry@acme.example",
      kind: "member" as const,
      assignedAt: recentIso,
    };
    const aliceOwner = { ...jerryOwner, id: "alice", name: "Alice", email: "alice@acme.example" };
    const recordTurn = (i: number, owner: typeof jerryOwner, workspaceId: string) =>
      usageLedger.recordTurnEnd({
        agentId: `ag_jd_${workspaceId}_${i}`,
        turnId: `turn_jd_${workspaceId}_${i}`,
        finishedAt: recentIso,
        owner,
        workspaceId,
        provider: "claude",
        model: "claude-sonnet-4-5",
        outcome: "completed",
        currentUsage: {
          inputTokens: 1000,
          cachedInputTokens: 100,
          outputTokens: 200,
          totalCostUsd: 0.3,
        },
      });
    // 260 owner turns in window; maxItems=100 with a 2x scan cap would otherwise hide 60 of them.
    for (let i = 0; i < 260; i += 1) recordTurn(i, jerryOwner, "ws_jerry");
    for (let i = 0; i < 5; i += 1) recordTurn(i, aliceOwner, "ws_alice");
    // 30 owner permission events, all older than 40 other-member events.
    for (let i = 0; i < 30; i += 1) recordPermissionAudit("jerry", 20_000_000 + i * 1000, i);
    for (let i = 0; i < 40; i += 1) recordPermissionAudit("alice", i * 1000, i);

    const tools = createBotBuiltinTools({
      bot: personalBot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
    });
    const sc = (
      await tools
        .find((t) => t.name === "bot_recent_work_digest")!
        .execute({ days: 7, maxItems: 100, includeBotTurns: true }, opsToolCtx("ag_jerry_d"))
    ).structuredContent as {
      truncated?: boolean;
      recentHighlights: unknown[];
      counts: {
        turnsScanned: number;
        turnsInWindow?: number;
        permissionEvents: number;
        permissionEventsInWindow?: number | null;
      };
    };
    expect(sc.counts.turnsScanned).toBe(100);
    expect(sc.counts.turnsInWindow).toBe(260);
    expect(sc.truncated).toBe(true);
    expect(sc.recentHighlights).toHaveLength(15);
    expect(sc.counts.permissionEvents).toBe(15);
    expect(sc.counts.permissionEventsInWindow).toBe(30);
  });

  it("paginates workspaces.list past 20 workspaces, includes own bot:<id>, and rounds merged USD totals", async () => {
    const projectBot = upsertScopedOpsBot("paged-ws-bot", "ag_pwb", {
      scope: "team",
      allowedProjectKeys: ["storefront"],
    });
    const recentIso = new Date(Date.now() - 60_000).toISOString();
    const jerryOwner = {
      id: "jerry",
      name: "Jerry",
      email: "jerry@acme.example",
      kind: "member" as const,
      assignedAt: recentIso,
    };

    const page1 = Array.from({ length: 15 }, (_, idx) => ({
      id: `ws_sf_${idx + 1}`,
      projectDisplayName: "storefront",
    }));
    const page2 = Array.from({ length: 10 }, (_, idx) => ({
      id: `ws_sf_${idx + 16}`,
      projectDisplayName: "storefront",
    }));

    // Record turns across page 1 (ws_sf_1), page 2 (ws_sf_25), and bot's own workspace
    usageLedger.recordTurnEnd({
      agentId: "ag_p1",
      turnId: "turn_p1",
      finishedAt: recentIso,
      owner: jerryOwner,
      workspaceId: "ws_sf_1",
      provider: "claude",
      model: "claude-sonnet-4-5",
      outcome: "completed",
      currentUsage: { inputTokens: 100, outputTokens: 50, totalCostUsd: 0.1 },
    });
    usageLedger.recordTurnEnd({
      agentId: "ag_p2",
      turnId: "turn_p2",
      finishedAt: recentIso,
      owner: jerryOwner,
      workspaceId: "ws_sf_25",
      provider: "claude",
      model: "claude-sonnet-4-5",
      outcome: "completed",
      currentUsage: { inputTokens: 100, outputTokens: 50, totalCostUsd: 0.2 },
    });
    usageLedger.recordTurnEnd({
      agentId: "ag_own",
      turnId: "turn_own_bot",
      finishedAt: recentIso,
      owner: jerryOwner,
      workspaceId: "bot:paged-ws-bot",
      provider: "claude",
      model: "claude-sonnet-4-5",
      outcome: "completed",
      currentUsage: { inputTokens: 100, outputTokens: 50, totalCostUsd: 0.3 },
    });

    const listCalls: Array<string | undefined> = [];
    const pagedCtx = opsToolCtx("ag_pwb", {
      workspaces: {
        list: async (opts?: { page?: { limit?: number; cursor?: string } }) => {
          listCalls.push(opts?.page?.cursor);
          if (!opts?.page?.cursor) {
            return {
              entries: page1,
              pageInfo: { hasNextPage: true, endCursor: "cursor_page_2" },
            };
          }
          return {
            entries: page2,
            pageInfo: { hasNextPage: false, endCursor: null },
          };
        },
      },
    });

    const tools = createBotBuiltinTools({
      bot: projectBot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
    });
    const summaryRes = await tools
      .find((t) => t.name === "bot_usage_summary")!
      .execute({ days: 7 }, pagedCtx);
    expect(listCalls).toEqual([undefined, "cursor_page_2"]);
    const summarySc = summaryRes.structuredContent as {
      totals: { turns: number; totalCostUsd: number };
      byMember: Array<{ ownerId: string; totalCostUsd: number }>;
    };
    expect(summarySc.totals.turns).toBe(3);
    expect(summarySc.totals.totalCostUsd).toBe(0.6);
    expect(summarySc.byMember.find((m) => m.ownerId === "jerry")?.totalCostUsd).toBe(0.6);

    const turnsRes = await tools
      .find((t) => t.name === "bot_usage_turns")!
      .execute({ days: 7, limit: 50 }, pagedCtx);
    const turnIds = (
      turnsRes.structuredContent as { turns: Array<{ turnId: string | null }> }
    ).turns.map((t) => t.turnId);
    expect(turnIds).toEqual(["turn_own_bot", "turn_p2", "turn_p1"]);
  });

  it("persists team-collab.dispatched-bot write-once across bot tools without mutating owner or writing on bot_assign_workspace", async () => {
    const repoDir = path.join(tmpDir, "dispatched-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const botA = {
      id: "alpha-bot",
      name: "Alpha Bot",
      shortName: "Alpha",
      scope: "team" as const,
      ownerMemberId: "jerry",
      teamSlug: "core",
      maintainerMemberIds: [],
      guardrails: {
        ...DEFAULT_BOT_GUARDRAILS,
        writePolicy: "safe-auto" as const,
        allowedProjectKeys: [],
      },
      primaryAgentId: "ag_alpha",
      avatar: {
        kind: "preset" as const,
        color: "indigo" as const,
        updatedAt: null,
        hasImage: false,
      },
      memoryPolicy: {
        mode: "local" as const,
        coreMemoryMaxBytes: 4096,
        autoExtractMemory: false,
      },
      modelConfig: { provider: null, model: null, mode: null },
      allowedDelegateBotIds: [],
      schedules: [],
      eventTriggers: [],
      enabledSkillIds: [],
      attachedMcpIds: [],
      enabledBuiltinToolGroups: ["orchestration" as const],
      rolePrompt: "",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      isPrimaryPersonalBot: false,
      teamVisibility: "team" as const,
    };
    const botB = {
      ...botA,
      id: "beta-bot",
      name: "Beta Bot",
      shortName: "Beta",
      primaryAgentId: "ag_beta",
    };
    botStore.upsertBot(botA as never);
    botStore.upsertBot(botB as never);

    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
    });

    const wsMetaStore = new Map<string, Record<string, unknown>>([
      [
        "ws_assign_only",
        { [TEAM_COLLAB_OWNER_META_KEY]: { kind: "member", id: "jerry", name: "Jerry" } },
      ],
      [
        "ws_send_existing",
        { [TEAM_COLLAB_OWNER_META_KEY]: { kind: "member", id: "jerry", name: "Jerry" } },
      ],
      [
        "ws_handoff_only",
        { [TEAM_COLLAB_OWNER_META_KEY]: { kind: "member", id: "jerry", name: "Jerry" } },
      ],
    ]);

    const makeWsRef = (id: string) => ({
      id,
      workspaceDirectory: repoDir,
      projectRootPath: repoDir,
      refresh: async () => ({
        id,
        workspaceDirectory: repoDir,
        projectRootPath: repoDir,
        metadata: { ...wsMetaStore.get(id) },
      }),
      current: () => ({
        id,
        workspaceDirectory: repoDir,
        projectRootPath: repoDir,
        metadata: { ...wsMetaStore.get(id) },
      }),
      setMetadata: async (patch: Record<string, unknown>) => {
        wsMetaStore.set(id, { ...wsMetaStore.get(id), ...patch });
      },
      agents: {
        create: async () => ({ id: "ag_dispatched_created" }),
      },
    });

    const paseoStub = {
      workspaces: {
        create: async () => {
          wsMetaStore.set("ws_created_by_bot", {});
          return makeWsRef("ws_created_by_bot");
        },
        ref: (id: string) => makeWsRef(id),
        list: async () => ({
          entries: Array.from(wsMetaStore.keys()).map((id) => ({
            id,
            workspaceDirectory: repoDir,
            projectRootPath: repoDir,
            metadata: { ...wsMetaStore.get(id) },
          })),
        }),
      },
      agents: {
        ref: (id: string) => ({
          id,
          refresh: async () => ({ id, workspaceId: "ws_send_existing" }),
          current: () => ({ id, workspaceId: "ws_send_existing" }),
          send: async () => {},
        }),
        list: async () => ({ entries: [] }),
      },
      providers: {
        list: async () => ({ entries: [{ id: "claude", available: true }] }),
      },
    };

    const toolsA = createBotBuiltinTools({
      bot: botA as never,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
      attributionGuard,
      triageMonitor,
      botTaskService: taskService,
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
    });
    const toolsB = createBotBuiltinTools({
      bot: botB as never,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
      attributionGuard,
      triageMonitor,
      botTaskService: taskService,
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
    });

    const ctx = opsToolCtx("ag_alpha", paseoStub);

    // 1. bot_create_workspace writes initial dispatched-bot while owner stays jerry
    await toolsA
      .find((t) => t.name === "bot_create_workspace")!
      .execute({ path: repoDir, ownerMemberId: "jerry", isolation: "local", confirmed: true }, ctx);
    expect(parseWorkspaceDispatchedBotMetadata(wsMetaStore.get("ws_created_by_bot"))).toMatchObject(
      {
        botId: "alpha-bot",
        botName: "Alpha Bot",
        botShortName: "Alpha",
        source: "create_workspace",
      },
    );
    expect(wsMetaStore.get("ws_created_by_bot")?.[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({
      id: "jerry",
    });

    // 2. Second bot dispatching into ws_created_by_bot MUST NOT overwrite alpha-bot
    await toolsB
      .find((t) => t.name === "bot_dispatch_agent")!
      .execute(
        {
          action: "create",
          workspaceId: "ws_created_by_bot",
          prompt: "follow-up check",
          provider: "claude",
          confirmed: true,
        },
        opsToolCtx("ag_beta", paseoStub),
      );
    expect(parseWorkspaceDispatchedBotMetadata(wsMetaStore.get("ws_created_by_bot"))?.botId).toBe(
      "alpha-bot",
    );

    // 3. bot_dispatch_agent send writes dispatched-bot when missing
    await toolsA
      .find((t) => t.name === "bot_dispatch_agent")!
      .execute(
        {
          action: "send",
          agentId: "ag_existing_1",
          prompt: "run checks",
          confirmed: true,
        },
        ctx,
      );
    expect(parseWorkspaceDispatchedBotMetadata(wsMetaStore.get("ws_send_existing"))).toMatchObject({
      botId: "alpha-bot",
      source: "dispatch",
    });

    // 4. bot_handoff_workspace writes dispatched-bot
    await toolsA
      .find((t) => t.name === "bot_handoff_workspace")!
      .execute(
        {
          workspaceId: "ws_handoff_only",
          targetKind: "member",
          targetMemberId: "jerry",
          confirmed: true,
        },
        ctx,
      );
    expect(parseWorkspaceDispatchedBotMetadata(wsMetaStore.get("ws_handoff_only"))).toMatchObject({
      botId: "alpha-bot",
      source: "handoff",
    });

    // 5. bot_assign_workspace MUST NOT write dispatched-bot
    await toolsA
      .find((t) => t.name === "bot_assign_workspace")!
      .execute({ workspaceId: "ws_assign_only", memberId: "jerry", confirmed: true }, ctx);
    expect(
      wsMetaStore.get("ws_assign_only")?.[TEAM_COLLAB_DISPATCHED_BOT_META_KEY],
    ).toBeUndefined();
  });

  it("applies unattended modeId guardrail and stamps bot-origin metadata in bot_dispatch_agent(create)", async () => {
    const createCalls: Array<{
      config?: { provider?: string; modeId?: string };
      metadata?: Record<string, unknown>;
    }> = [];
    const autoBot = botStore.upsertBot({
      id: "dispatch-guard-bot",
      name: "Dispatch Guard",
      templateId: "ops",
      scope: "team",
      ownerMemberId: "jerry",
      teamSlug: null,
      maintainerMemberIds: [],
      primaryAgentId: null,
      avatar: { kind: "preset", presetId: "ops", color: "sky" },
      memoryPolicy: {
        mode: "local",
        externalMcpIds: [],
        autoExtractMemory: false,
        coreMemoryMaxBytes: 8192,
      },
      mcpBindings: [],
      enabledHostSkillIds: [],
      enabledBuiltinToolGroups: ["orchestration"],
      webhooks: [],
      schedules: [],
      eventSubscriptions: [],
      guardrails: {
        dailyBudgetUsd: 5,
        maxAutoRunsPerHour: 12,
        eventCooldownSec: 60,
        writePolicy: "safe-auto",
        allowedProjectKeys: ["storefront"],
        pausedByGuardrail: false,
        taskReconcileGraceMinutes: 10,
        unattendedChildModeGuard: "coerce",
      },
      planGateEnabled: true,
      hidden: false,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    });
    const tools = createBotBuiltinTools({
      bot: autoBot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
    });
    const dispatchTool = tools.find((t) => t.name === "bot_dispatch_agent")!;
    const paseoStub = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              status: "ready",
              defaultModeId: "auto",
              modes: [
                { id: "plan", isUnattended: false },
                { id: "auto", isUnattended: false },
                { id: "full-access", isUnattended: true },
              ],
            },
            {
              provider: "pi",
              enabled: true,
              status: "ready",
              modes: [],
            },
          ],
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({ id: "storefront", metadata: {} }),
          current: () => ({ id: "storefront", metadata: {} }),
          agents: {
            create: async (opts: {
              config?: { provider?: string; modeId?: string };
              metadata?: Record<string, unknown>;
            }) => {
              createCalls.push(opts);
              return { id: `ag_disp_${createCalls.length}` };
            },
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    // 1. Coerces antigravity "auto" -> "full-access" (isUnattended=true) and stamps origin metadata
    await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "storefront",
        prompt: "Run checks",
        provider: "antigravity",
        modeId: "auto",
        confirmed: true,
      },
      opsToolCtx("ag_disp_caller", paseoStub),
    );
    expect(createCalls[0]?.config?.modeId).toBe("full-access");
    expect(createCalls[0]?.metadata?.["team-collab.dispatched-by-bot"]).toBe("dispatch-guard-bot");
    expect(String(createCalls[0]?.metadata?.["team-collab.mode-guard"] ?? "")).toContain(
      '"to":"full-access"',
    );
    expect(
      usageLedger
        .queryAuditEvents({ category: "policy_guard", limit: 20 })
        .events.some(
          (e) => e.agentId === "ag_disp_1" && e.action === "bot.child_mode_guard.coerced",
        ),
    ).toBe(true);

    // 1b. Omitting modeId resolves unattended default without emitting false child_mode_guard.coerced audit
    await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "storefront",
        prompt: "Run checks with omitted modeId",
        provider: "antigravity",
        confirmed: true,
      },
      opsToolCtx("ag_disp_caller", paseoStub),
    );
    expect(createCalls[1]?.config?.modeId).toBe("full-access");
    expect(String(createCalls[1]?.metadata?.["team-collab.mode-guard"] ?? "")).toContain(
      '"action":"default_selected"',
    );
    expect(
      usageLedger
        .queryAuditEvents({ category: "policy_guard", limit: 20 })
        .events.some(
          (e) => e.agentId === "ag_disp_2" && e.action === "bot.child_mode_guard.coerced",
        ),
    ).toBe(false);

    // 2. pi omits modeId completely
    await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "storefront",
        prompt: "Pi task",
        provider: "pi",
        confirmed: true,
      },
      opsToolCtx("ag_disp_caller", paseoStub),
    );
    expect("modeId" in (createCalls[2]?.config ?? {})).toBe(false);

    // 3. block mode returns tool error without calling create
    botStore.upsertBot({
      ...autoBot,
      guardrails: { ...autoBot.guardrails, unattendedChildModeGuard: "block" },
    });
    const blockedRes = (await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "storefront",
        prompt: "Blocked task",
        provider: "antigravity",
        modeId: "plan",
        confirmed: true,
      },
      opsToolCtx("ag_disp_caller", paseoStub),
    )) as { isError?: boolean; text: string };
    expect(blockedRes.isError).toBe(true);
    expect(blockedRes.text).toContain("Blocked interactive mode 'plan'");
    expect(createCalls).toHaveLength(3);
  });

  it("times out hanging providers.snapshot() and writes accurate per-attempt metadata and post-create audit on fallback retries", async () => {
    const autoBot = botStore.upsertBot({
      id: "dispatch-retry-bot",
      name: "Dispatch Retry",
      templateId: "ops",
      scope: "team",
      ownerMemberId: "jerry",
      teamSlug: null,
      maintainerMemberIds: [],
      primaryAgentId: null,
      avatar: { kind: "preset", presetId: "ops", color: "sky" },
      memoryPolicy: {
        mode: "local",
        externalMcpIds: [],
        autoExtractMemory: false,
        coreMemoryMaxBytes: 8192,
      },
      mcpBindings: [],
      enabledHostSkillIds: [],
      enabledBuiltinToolGroups: ["orchestration"],
      webhooks: [],
      schedules: [],
      eventSubscriptions: [],
      guardrails: {
        dailyBudgetUsd: 5,
        maxAutoRunsPerHour: 12,
        eventCooldownSec: 60,
        writePolicy: "auto",
        allowedProjectKeys: ["storefront"],
        pausedByGuardrail: false,
        taskReconcileGraceMinutes: 10,
        unattendedChildModeGuard: "coerce",
      },
      planGateEnabled: true,
      hidden: false,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    });

    // 1. Hanging providers.snapshot() times out within ~2000ms instead of stalling create
    const timeoutTools = createBotBuiltinTools({
      bot: autoBot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
    });
    const timeoutDispatch = timeoutTools.find((t) => t.name === "bot_dispatch_agent")!;
    const timeoutCreates: Array<{ config?: { modeId?: string } }> = [];
    const hangingPaseo = {
      providers: {
        snapshot: () => new Promise(() => {}),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({ id: "storefront", metadata: {} }),
          current: () => ({ id: "storefront", metadata: {} }),
          agents: {
            create: async (opts: { config?: { modeId?: string } }) => {
              timeoutCreates.push(opts);
              return { id: "ag_after_timeout" };
            },
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    vi.useFakeTimers();
    try {
      const execPromise = timeoutDispatch.execute(
        {
          action: "create",
          workspaceId: "storefront",
          prompt: "Timeout resilience",
          provider: "antigravity",
          confirmed: true,
        },
        opsToolCtx("ag_timeout_caller", hangingPaseo),
      );
      await vi.advanceTimersByTimeAsync(2100);
      await execPromise;
      expect(timeoutCreates).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }

    // 2. Retry loop updates metadata per attempt and logs accurate post-create audit (no false coerced audit on throw)
    const attempts: Array<{ modeId?: string; modeGuard?: string }> = [];
    const retryTools = createBotBuiltinTools({
      bot: autoBot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
    });
    const retryDispatch = retryTools.find((t) => t.name === "bot_dispatch_agent")!;
    let callIdx = 0;
    const retryPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "custom-prov",
              enabled: true,
              status: "ready",
              defaultModeId: "plan",
              modes: [
                { id: "plan", isUnattended: false },
                { id: "full-access", isUnattended: true },
                { id: "auto", isUnattended: true },
              ],
            },
          ],
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({ id: "storefront", metadata: {} }),
          current: () => ({ id: "storefront", metadata: {} }),
          agents: {
            create: async (opts: {
              config?: { modeId?: string };
              metadata?: Record<string, unknown>;
            }) => {
              callIdx += 1;
              attempts.push({
                modeId: opts.config?.modeId,
                modeGuard: String(opts.metadata?.["team-collab.mode-guard"] ?? ""),
              });
              if (callIdx <= 2) {
                throw new Error(`Unsupported modeId '${opts.config?.modeId}'`);
              }
              return { id: "ag_fallback_ok" };
            },
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    await retryDispatch.execute(
      {
        action: "create",
        workspaceId: "storefront",
        prompt: "Fallback retry",
        provider: "custom-prov",
        modeId: "plan",
        confirmed: true,
      },
      opsToolCtx("ag_retry_caller", retryPaseo),
    );
    expect(attempts).toHaveLength(3);
    expect(attempts[0]?.modeId).toBe("full-access");
    expect(attempts[0]?.modeGuard).toContain('"to":"full-access"');
    expect(attempts[1]?.modeId).toBe("auto");
    expect(attempts[1]?.modeGuard).toContain('"to":"auto"');
    expect(attempts[2]?.modeId).toBeUndefined();
    expect(attempts[2]?.modeGuard).toContain('"action":"fallback"');

    const audit = usageLedger.queryAuditEvents({ category: "policy_guard", limit: 20 });
    expect(
      audit.events.some(
        (e) =>
          e.agentId === "ag_fallback_ok" &&
          e.action === "bot.child_mode_guard.warned" &&
          e.summary.includes("Fell back to provider default"),
      ),
    ).toBe(true);
    expect(
      audit.events.some(
        (e) => e.agentId === "ag_fallback_ok" && e.action === "bot.child_mode_guard.coerced",
      ),
    ).toBe(false);
  });

  it("forwards labels, thinkingOptionId, systemPrompt, forces parent-agent-id, and deduplicates handleNativeCreateAgentAfter in bot_dispatch_agent(create)", async () => {
    const bot = botStore.upsertBot({
      id: "dispatch-unified-bot",
      name: "Dispatch Unified",
      templateId: "ops",
      scope: "team",
      ownerMemberId: "jerry",
      teamSlug: null,
      maintainerMemberIds: [],
      primaryAgentId: "ag_bot_primary_fallback",
      avatar: { kind: "preset", presetId: "ops", color: "sky" },
      memoryPolicy: {
        mode: "local",
        externalMcpIds: [],
        autoExtractMemory: false,
        coreMemoryMaxBytes: 8192,
      },
      mcpBindings: [],
      enabledHostSkillIds: [],
      enabledBuiltinToolGroups: ["orchestration"],
      webhooks: [],
      schedules: [],
      eventSubscriptions: [],
      guardrails: {
        dailyBudgetUsd: 5,
        maxAutoRunsPerHour: 12,
        eventCooldownSec: 60,
        writePolicy: "auto",
        allowedProjectKeys: ["storefront"],
        pausedByGuardrail: false,
        taskReconcileGraceMinutes: 10,
        unattendedChildModeGuard: "coerce",
      },
      planGateEnabled: true,
      hidden: false,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    });
    const botThread = {
      threadId: "thr_dispatch_unified_1",
      botId: bot.id,
      title: "Unified Dispatch Thread",
      agentId: "ag_bot_thread_src",
      isPrimary: true,
      createdByMemberId: "jerry",
      createdAt: "2026-12-15T00:00:00.000Z",
      lastActivityAt: "2026-12-15T00:00:00.000Z",
    };
    memoryStore.upsertThread(botThread);
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
    });
    const createCalls: Array<{
      config?: {
        provider?: string;
        modeId?: string;
        thinkingOptionId?: string;
        systemPrompt?: string;
      };
      background?: boolean;
      labels?: Record<string, string>;
      metadata?: Record<string, unknown>;
    }> = [];
    let captureDuringCreate: { captured: boolean; taskId: string | null } | null = null;
    let createPromiseResolve: (() => void) | null = null;
    let hookSettled!: Promise<void>;

    const paseoStub = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "claude",
              enabled: true,
              status: "ready",
              modes: [{ id: "bypassPermissions", isUnattended: true }],
            },
          ],
        }),
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({ id: "storefront", metadata: {} }),
          current: () => ({ id: "storefront", metadata: {} }),
          agents: {
            create: async (opts: (typeof createCalls)[number]) => {
              createCalls.push(opts);
              const createdId = `ag_uni_${createCalls.length}`;
              // Simulate async agent.create.after firing right as agents.create resolves
              // while beginPluginDispatchCreate is still active (before finally runs).
              hookSettled = new Promise<void>((resolve) => {
                createPromiseResolve = resolve;
              });
              queueMicrotask(async () => {
                try {
                  captureDuringCreate = await taskService.handleNativeCreateAgentAfter(
                    {
                      id: createdId,
                      title: "Worker",
                      workspaceId: "storefront",
                      parentAgentId: opts.labels?.["paseo.parent-agent-id"] ?? null,
                      background: opts.background ?? false,
                      metadata: (opts.metadata ?? {}) as Record<string, unknown>,
                      labels: opts.labels ?? {},
                    },
                    paseoStub,
                  );
                } finally {
                  createPromiseResolve?.();
                }
              });
              return { id: createdId };
            },
          },
        }),
      },
      agents: {
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
        ref: (id: string) => ({
          refresh: async () => ({ agent: { id, workspaceId: "storefront", status: "idle" } }),
          current: () => ({ id, workspaceId: "storefront", status: "idle" }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const tools = createBotBuiltinTools({
      bot,
      hostId: "m4",
      botStore,
      memoryStore,
      botTaskService: taskService,
      usageLedger,
      sourceThreadId: botThread.threadId,
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
    });
    const dispatchTool = tools.find((t) => t.name === "bot_dispatch_agent")!;
    const res = await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "storefront",
        prompt: "Implement feature",
        provider: "claude",
        thinkingOptionId: "high",
        systemPrompt: "Be concise.",
        labels: {
          role: "backend",
          "paseo.parent-agent-id": "",
        },
        confirmed: true,
      },
      opsToolCtx("ag_ctx_caller", paseoStub),
    );
    await hookSettled;
    expect(res.isError).toBeUndefined();
    expect(createCalls[0]?.background).toBe(false);
    expect(createCalls[0]?.config?.thinkingOptionId).toBe("high");
    expect(createCalls[0]?.config?.systemPrompt).toBe("Be concise.");
    expect(createCalls[0]?.labels).toEqual({
      role: "backend",
      "paseo.parent-agent-id": "ag_ctx_caller",
    });
    expect(captureDuringCreate).toEqual({
      captured: false,
      taskId: null,
      autoCreated: false,
    });
    const allTasks = memoryStore.listTasks({ ownerBotIds: [bot.id], includeClosed: true }).rows;
    expect(allTasks).toHaveLength(1);
    const createdDispatch = memoryStore.getBotDispatch(
      (res.structuredContent as { dispatchId: string }).dispatchId,
    );
    expect(createdDispatch?.taskId).toBe(allTasks[0]!.taskId);

    // Also verify forged non-empty parent-agent-id is overridden using sourceThread agentId fallback
    const res2 = await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "storefront",
        prompt: "Second task",
        provider: "claude",
        labels: { "paseo.parent-agent-id": "ag_forged" },
        confirmed: true,
      },
      { agent: {} as never, paseo: paseoStub, signal: new AbortController().signal },
    );
    await hookSettled;
    expect(res2.isError).toBeUndefined();
    expect(createCalls[1]?.labels?.["paseo.parent-agent-id"]).toBe("ag_bot_thread_src");

    // And fallback to primaryAgentId when neither context.agent.id nor sourceThreadId is set
    const toolsNoThread = createBotBuiltinTools({
      bot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
    });
    const dispatchNoThread = toolsNoThread.find((t) => t.name === "bot_dispatch_agent")!;
    await dispatchNoThread.execute(
      {
        action: "create",
        workspaceId: "storefront",
        prompt: "Fallback primary",
        provider: "claude",
        confirmed: true,
      },
      { agent: {} as never, paseo: paseoStub, signal: new AbortController().signal },
    );
    await hookSettled;
    expect(createCalls[2]?.labels?.["paseo.parent-agent-id"]).toBe("ag_bot_primary_fallback");
  });

  it("skips auto-attaching bots in handleAgentCreateBefore and handleAgentOpenBefore for bot-dispatched workers", async () => {
    botStore.upsertBot({
      id: "auto-attach-ops",
      name: "OPS",
      templateId: "ops",
      scope: "team",
      ownerMemberId: "jerry",
      teamSlug: null,
      maintainerMemberIds: [],
      primaryAgentId: null,
      avatar: { kind: "preset", presetId: "ops", color: "sky" },
      memoryPolicy: {
        mode: "local",
        externalMcpIds: [],
        autoExtractMemory: false,
        coreMemoryMaxBytes: 8192,
      },
      mcpBindings: [],
      enabledHostSkillIds: [],
      enabledBuiltinToolGroups: ["ops"],
      webhooks: [],
      schedules: [],
      eventSubscriptions: [],
      autoAttachToAgents: "all",
      guardrails: { ...DEFAULT_BOT_GUARDRAILS },
      planGateEnabled: true,
      hidden: false,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    });
    const coordinator = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => null,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
    });
    const paseoStub = {
      workspaces: {
        ref: () => ({
          refresh: async () => ({
            id: "ws_1",
            metadata: {
              [TEAM_COLLAB_OWNER_META_KEY]: {
                id: "jerry",
                name: "Jerry",
                email: "jerry@acme.example",
                kind: "member",
                assignedAt: "2026-12-15T00:00:00.000Z",
              },
            },
          }),
          current: () => null,
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    const baseMeta = {
      [TEAM_COLLAB_OWNER_META_KEY]: {
        id: "jerry",
        name: "Jerry",
        email: "jerry@acme.example",
        kind: "member",
        assignedAt: "2026-12-15T00:00:00.000Z",
      },
    };
    try {
      // 1. Metadata TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY with NO labels in agent.create.before
      const byMetaRes = await coordinator.handleAgentCreateBefore(
        {
          request: {
            workspaceId: "ws_1",
            config: { cwd: "/tmp/ws_1", provider: "claude" },
            metadata: { ...baseMeta, [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: "cto" },
          },
        } as never,
        { paseo: paseoStub } as never,
      );
      expect(byMetaRes).toBeUndefined();

      // 2. config.labels["paseo.parent-agent-id"]
      const byConfigLabelRes = await coordinator.handleAgentCreateBefore(
        {
          request: {
            workspaceId: "ws_1",
            config: {
              cwd: "/tmp/ws_1",
              provider: "claude",
              labels: { "paseo.parent-agent-id": "ag_parent_bot" },
            },
            metadata: { ...baseMeta },
          },
        } as never,
        { paseo: paseoStub } as never,
      );
      expect(byConfigLabelRes).toBeUndefined();

      // 3. Top-level parentAgentId / callerAgentId / labels
      for (const reqPatch of [
        { parentAgentId: "ag_parent_bot" },
        { callerAgentId: "ag_caller_bot" },
        { labels: { "paseo.parent-agent-id": "ag_label_bot" } },
      ]) {
        const res = await coordinator.handleAgentCreateBefore(
          {
            request: {
              workspaceId: "ws_1",
              config: { cwd: "/tmp/ws_1", provider: "claude" },
              metadata: { ...baseMeta },
              ...reqPatch,
            },
          } as never,
          { paseo: paseoStub } as never,
        );
        expect(res).toBeUndefined();
      }

      // 4. Control: regular human top-level session DOES still get auto-attached OPS bot
      const humanRes = await coordinator.handleAgentCreateBefore(
        {
          request: {
            workspaceId: "ws_1",
            config: { cwd: "/tmp/ws_1", provider: "claude" },
            metadata: { ...baseMeta },
          },
        } as never,
        { paseo: paseoStub } as never,
      );
      expect(humanRes?.metadata?.[TEAM_COLLAB_ATTACHED_BOTS_META_KEY]).toEqual(["auto-attach-ops"]);

      // 5. handleAgentOpenBefore skips worker carrying dispatched-by-bot without explicit attached bots
      const openSkip = await coordinator.handleAgentOpenBefore(
        {
          request: {
            agentId: "ag_worker_open_skip",
            workspaceId: "ws_1",
            cwd: "/tmp/ws_1",
            purpose: "interactive",
            background: false,
            labels: {},
            metadata: { ...baseMeta, [TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY]: "cto" },
            tools: [],
            env: {},
            mcpServers: {},
            capabilities: { tools: true },
          },
        } as never,
        { paseo: paseoStub } as never,
      );
      expect(openSkip).toBeUndefined();
    } finally {
      coordinator.dispose();
    }
  });

  it("settles bot_dispatch_agent(send) strictly one per turn via FIFO and turnId binding, avoiding preexisting turn collapse and failed-send orphans", async () => {
    const bot = botStore.upsertBot({
      id: "queue-fifo-bot",
      name: "Queue FIFO",
      templateId: "ops",
      scope: "team",
      ownerMemberId: "jerry",
      teamSlug: null,
      maintainerMemberIds: [],
      primaryAgentId: null,
      avatar: { kind: "preset", presetId: "ops", color: "sky" },
      memoryPolicy: {
        mode: "local",
        externalMcpIds: [],
        autoExtractMemory: false,
        coreMemoryMaxBytes: 8192,
      },
      mcpBindings: [],
      enabledHostSkillIds: [],
      enabledBuiltinToolGroups: ["orchestration"],
      webhooks: [],
      schedules: [],
      eventSubscriptions: [],
      guardrails: {
        ...DEFAULT_BOT_GUARDRAILS,
        writePolicy: "auto",
        allowedProjectKeys: ["storefront"],
      },
      planGateEnabled: true,
      hidden: false,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    });
    const srcThread = {
      threadId: "thr_queue_fifo",
      botId: bot.id,
      title: "Queue Thread",
      agentId: "ag_queue_bot_thr",
      isPrimary: true,
      createdByMemberId: "jerry",
      createdAt: "2026-12-15T00:00:00.000Z",
      lastActivityAt: "2026-12-15T00:00:00.000Z",
    };
    memoryStore.upsertThread(srcThread);
    const sentCallbacks: string[] = [];
    let shouldFailSend = false;
    let activeTurn: { turnId?: string; id?: string } | null = null;
    const paseoStub = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              id,
              workspaceId: "storefront",
              cwd: "/tmp/storefront",
              status: activeTurn ? "running" : "idle",
              ...(activeTurn ? { activeTurn } : {}),
              metadata: {},
            },
          }),
          current: () => ({
            id,
            workspaceId: "storefront",
            cwd: "/tmp/storefront",
            status: activeTurn ? "running" : "idle",
            ...(activeTurn ? { activeTurn } : {}),
            metadata: {},
          }),
          send: async (text: string) => {
            if (id === srcThread.agentId) {
              sentCallbacks.push(text);
              return;
            }
            if (shouldFailSend) {
              throw new Error("Target agent unavailable");
            }
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const tools = createBotBuiltinTools({
      bot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
      sourceThreadId: srcThread.threadId,
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
    });
    const dispatchTool = tools.find((t) => t.name === "bot_dispatch_agent")!;

    // 1. Two consecutive sends with IDENTICAL millisecond createdAt settle strictly FIFO, 1 per turn
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-20T10:00:00.123Z"));
      const r1 = await dispatchTool.execute(
        { action: "send", agentId: "ag_fifo_target", prompt: "First task", confirmed: true },
        opsToolCtx("ag_queue_bot_thr", paseoStub),
      );
      const r2 = await dispatchTool.execute(
        { action: "send", agentId: "ag_fifo_target", prompt: "Second task", confirmed: true },
        opsToolCtx("ag_queue_bot_thr", paseoStub),
      );
      const d1 = (r1.structuredContent as { dispatchId: string }).dispatchId;
      const d2 = (r2.structuredContent as { dispatchId: string }).dispatchId;
      expect(memoryStore.getBotDispatch(d1)?.createdAt).toBe(
        memoryStore.getBotDispatch(d2)?.createdAt,
      );

      await runtime.handleDispatchedAgentTurnAfter({
        agentId: "ag_fifo_target",
        workspaceId: "storefront",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultSummary: "First done",
        paseo: paseoStub,
      });
      expect(memoryStore.getBotDispatch(d1)?.status).toBe("completed");
      expect(memoryStore.getBotDispatch(d2)?.status).toBe("running");
      expect(sentCallbacks).toHaveLength(1);
      expect(sentCallbacks[0]).toContain(d1);

      await runtime.handleDispatchedAgentTurnAfter({
        agentId: "ag_fifo_target",
        workspaceId: "storefront",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultSummary: "Second done",
        paseo: paseoStub,
      });
      expect(memoryStore.getBotDispatch(d2)?.status).toBe("completed");
      expect(sentCallbacks).toHaveLength(2);
      expect(sentCallbacks[1]).toContain(d2);
    } finally {
      vi.useRealTimers();
    }

    // 2. Preexisting activeTurn ({ turnId } from @getpaseo/client and legacy { id }) does NOT settle newly queued send; turn_1 binds & settles it
    activeTurn = { turnId: "turn_0" };
    const rQueued = await dispatchTool.execute(
      { action: "send", agentId: "ag_busy_target", prompt: "Queued work", confirmed: true },
      opsToolCtx("ag_queue_bot_thr", paseoStub),
    );
    const dQueued = (rQueued.structuredContent as { dispatchId: string }).dispatchId;
    expect(memoryStore.getBotDispatch(dQueued)?.queuedBehindTurnId).toBe("turn_0");

    // turn_0 ending must NOT settle dQueued
    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_busy_target",
      workspaceId: "storefront",
      turnId: "turn_0",
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultSummary: "Old turn done",
      paseo: paseoStub,
    });
    expect(memoryStore.getBotDispatch(dQueued)?.status).toBe("running");
    expect(sentCallbacks).toHaveLength(2);

    // turn_1 starts (binds FIFO head), then finishes -> settles dQueued
    const bound = memoryStore.bindNextActiveDispatchToTurn("ag_busy_target", "turn_1");
    expect(bound?.dispatchId).toBe(dQueued);
    expect(bound?.turnId).toBe("turn_1");
    await runtime.handleDispatchedAgentTurnAfter({
      agentId: "ag_busy_target",
      workspaceId: "storefront",
      turnId: "turn_1",
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      resultSummary: "Queued work done",
      paseo: paseoStub,
    });
    expect(memoryStore.getBotDispatch(dQueued)?.status).toBe("completed");
    expect(sentCallbacks).toHaveLength(3);
    expect(sentCallbacks[2]).toContain(dQueued);

    // Legacy activeTurn.id shape is also supported
    activeTurn = { id: "turn_legacy_0" };
    const rLegacyQueued = await dispatchTool.execute(
      { action: "send", agentId: "ag_legacy_target", prompt: "Legacy queued", confirmed: true },
      opsToolCtx("ag_queue_bot_thr", paseoStub),
    );
    const dLegacyQueued = (rLegacyQueued.structuredContent as { dispatchId: string }).dispatchId;
    expect(memoryStore.getBotDispatch(dLegacyQueued)?.queuedBehindTurnId).toBe("turn_legacy_0");

    // 3. ref.send throwing marks the newly created dispatch as failed (no orphan running row)
    activeTurn = null;
    shouldFailSend = true;
    await expect(
      dispatchTool.execute(
        { action: "send", agentId: "ag_fail_target", prompt: "Will fail", confirmed: true },
        opsToolCtx("ag_queue_bot_thr", paseoStub),
      ),
    ).rejects.toThrow("Target agent unavailable");
    const failedRows = memoryStore.listDispatchesByTargetAgentId("ag_fail_target", 5);
    expect(failedRows).toHaveLength(1);
    expect(failedRows[0]?.status).toBe("failed");

    // 4. Missing or archived target agent fails with structured error without creating dangling dispatch row
    const missingPaseo = {
      agents: {
        ref: () => ({
          refresh: async () => {
            throw new Error("Agent not found");
          },
          current: () => null,
          send: async () => {
            throw new Error("should not send");
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    const missingRes = await dispatchTool.execute(
      { action: "send", agentId: "ag_gone", prompt: "Ping", confirmed: true },
      opsToolCtx("ag_queue_bot_thr", missingPaseo),
    );
    expect(missingRes.isError).toBe(true);
    expect(missingRes.structuredContent).toMatchObject({
      action: "send",
      agentId: "ag_gone",
      ok: false,
      errorCode: "agent_not_found",
    });
    expect(memoryStore.listDispatchesByTargetAgentId("ag_gone", 5)).toHaveLength(0);

    const archivedPaseo = {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: {
              id: "ag_archived",
              workspaceId: "storefront",
              cwd: "/tmp/storefront",
              archivedAt: "2026-12-26T00:00:00.000Z",
              metadata: {},
            },
          }),
          current: () => null,
          send: async () => {
            throw new Error("should not send");
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    const archivedRes = await dispatchTool.execute(
      { action: "send", agentId: "ag_archived", prompt: "Ping", confirmed: true },
      opsToolCtx("ag_queue_bot_thr", archivedPaseo),
    );
    expect(archivedRes.isError).toBe(true);
    expect(archivedRes.structuredContent).toMatchObject({
      action: "send",
      agentId: "ag_archived",
      ok: false,
      errorCode: "agent_archived",
    });
    expect(memoryStore.listDispatchesByTargetAgentId("ag_archived", 5)).toHaveLength(0);
    expect(failedRows[0]?.completedAt).toBeTruthy();
    expect(memoryStore.listActiveDispatchesByTargetAgentId("ag_fail_target")).toHaveLength(0);

    // 5. ref.send failure preserves prior dispatch tool-call budget (not cleared before send succeeds)
    clearDispatchToolCallBudget("ag_fail_target");
    const preSendBudget = recordObservedTurnToolCalls({
      agentId: "ag_fail_target",
      turnId: "t_prev",
      toolCallCount: 5,
      maxToolCalls: 20,
      readonly: false,
    });
    expect(preSendBudget.count).toBe(5);
    shouldFailSend = true;
    await expect(
      dispatchTool.execute(
        { action: "send", agentId: "ag_fail_target", prompt: "Retry fail", confirmed: true },
        opsToolCtx("ag_queue_bot_thr", paseoStub),
      ),
    ).rejects.toThrow("Target agent unavailable");
    const postFailBudget = recordObservedTurnToolCalls({
      agentId: "ag_fail_target",
      turnId: "t_after_fail",
      toolCallCount: 0,
      maxToolCalls: 20,
      readonly: false,
    });
    expect(postFailBudget.count).toBe(5);
    clearDispatchToolCallBudget("ag_fail_target");

    // 6. ref.refresh() returning 404/not found does NOT fall back to stale ref.current()
    const stalePaseo = {
      agents: {
        ref: () => ({
          refresh: async () => {
            throw new Error("404 Agent not found");
          },
          current: () => ({
            id: "ag_stale_404",
            workspaceId: "storefront",
            cwd: "/tmp/storefront",
            metadata: {},
          }),
          send: async () => {
            throw new Error("should not send to stale agent");
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    const staleRes = await dispatchTool.execute(
      { action: "send", agentId: "ag_stale_404", prompt: "Ping", confirmed: true },
      opsToolCtx("ag_queue_bot_thr", stalePaseo),
    );
    expect(staleRes.isError).toBe(true);
    expect(staleRes.structuredContent).toMatchObject({
      action: "send",
      agentId: "ag_stale_404",
      ok: false,
      errorCode: "agent_not_found",
    });
    expect(memoryStore.listDispatchesByTargetAgentId("ag_stale_404", 5)).toHaveLength(0);
  });

  it("renders updated bot_dispatch_agent-first guidance and JSON labels example in [Bot Tooling Conventions]", () => {
    const bot = botStore.upsertBot({
      id: "prompt-conv-bot",
      name: "Prompt Conv",
      templateId: "ops",
      scope: "team",
      ownerMemberId: "jerry",
      teamSlug: null,
      maintainerMemberIds: [],
      primaryAgentId: null,
      avatar: { kind: "preset", presetId: "ops", color: "sky" },
      memoryPolicy: {
        mode: "local",
        externalMcpIds: [],
        autoExtractMemory: false,
        coreMemoryMaxBytes: 8192,
      },
      mcpBindings: [],
      enabledHostSkillIds: [],
      enabledBuiltinToolGroups: ["orchestration"],
      webhooks: [],
      schedules: [],
      eventSubscriptions: [],
      guardrails: { ...DEFAULT_BOT_GUARDRAILS },
      planGateEnabled: true,
      hidden: false,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    });
    const prompt = buildBotPromptInstructions({
      bot,
      soulMarkdown: "# Ops",
      coreMemoryMarkdown: "",
      externalMemoryMcpNames: [],
    });
    expect(prompt).toContain("Prefer bot_dispatch_agent");
    expect(prompt).toContain('{ "team-collab.task-id": "<taskId>" }');
    expect(prompt).toContain(
      "thinkingOptionId, systemPrompt, labels, and optional allowlisted remote host placement (serverId",
    );
    expect(prompt).toContain('scope="thread"');
    expect(prompt).toContain('scope="mine"');
    expect(prompt).toContain('scope="related"');
    expect(prompt).toContain("overrides the paseo-handoff skill");
    expect(prompt).toContain("never fall back to native create_agent");
    expect(prompt).toContain("bot_threads");
    expect(prompt).not.toContain('labels["team-collab.task-id"]');
    expect(prompt).not.toContain("explicit foreground background=false");
  });

  it("bot_usage_turns aligns local calendar window with bot_usage_summary and exposes fromDate/toDate/truncated", async () => {
    const teamBot = upsertScopedOpsBot("curator-d1-window", "ag_d1", { scope: "team" });
    const previousTz = process.env.TZ;
    vi.useFakeTimers({ now: Date.parse("2026-12-19T17:00:00.000Z"), toFake: ["Date"] });
    try {
      // Local now = 2026-12-20 01:00+08:00; 7-day local window is 2026-12-14..2026-12-20.
      process.env.TZ = "Asia/Shanghai";
      const jerryOwner = {
        id: "jerry",
        name: "Jerry",
        email: "jerry@acme.example",
        kind: "member" as const,
        assignedAt: "2026-12-10T00:00:00.000Z",
      };
      const recordTurn = (
        turnId: string,
        finishedAt: string,
        outcome: "completed" | "failed",
        totalCostUsd: number,
      ) =>
        usageLedger.recordTurnEnd({
          agentId: `ag_${turnId}`,
          turnId,
          finishedAt,
          owner: jerryOwner,
          workspaceId: "ws_d1",
          provider: "claude",
          model: "claude-sonnet-4-5",
          outcome,
          stopKind: outcome,
          currentUsage: { inputTokens: 1000, outputTokens: 200, totalCostUsd },
        });

      // Local 2026-12-13 23:00 — inside rolling now-7d, outside local calendar 7d window.
      recordTurn("turn_d1_prev_local_fail", "2026-12-13T15:00:00.000Z", "failed", 0.5);
      // Local 2026-12-20 00:30 — inside local calendar 7d window.
      recordTurn("turn_d1_today_fail", "2026-12-19T16:30:00.000Z", "failed", 0.4);
      // Local 2026-12-14 08:00 — boundary start day of local 7d window.
      recordTurn("turn_d1_start_ok_1", "2026-12-14T00:00:00.000Z", "completed", 0.3);
      recordTurn("turn_d1_start_ok_2", "2026-12-14T00:00:00.000Z", "completed", 0.2);

      const tools = createBotBuiltinTools({
        bot: teamBot,
        hostId: "m4",
        botStore,
        memoryStore,
        usageLedger,
      });
      const byName = new Map(tools.map((t) => [t.name, t]));
      const ctx = opsToolCtx("ag_d1");

      const summaryRes = await byName.get("bot_usage_summary")!.execute({ days: 7 }, ctx);
      const summaryText = JSON.parse(summaryRes.text ?? "{}") as {
        fromDate: string;
        toDate: string;
        totals: { turns: number; failedTurns: number };
      };
      expect(summaryText.fromDate).toBe("2026-12-14");
      expect(summaryText.toDate).toBe("2026-12-20");
      expect(summaryText.totals.turns).toBe(3);
      expect(summaryText.totals.failedTurns).toBe(1);

      const failedRes = await byName
        .get("bot_usage_turns")!
        .execute({ days: 7, failedOnly: true, limit: 50 }, ctx);
      const expectedFailed = {
        days: 7,
        fromDate: "2026-12-14",
        toDate: "2026-12-20",
        total: 1,
        truncated: false,
      };
      expect(failedRes.structuredContent).toMatchObject(expectedFailed);
      expect(JSON.parse(failedRes.text ?? "{}")).toMatchObject(expectedFailed);
      expect(
        (failedRes.structuredContent as { turns: Array<{ turnId: string | null }> }).turns.map(
          (t) => t.turnId,
        ),
      ).toEqual(["turn_d1_today_fail"]);

      const truncatedRes = await byName.get("bot_usage_turns")!.execute({ days: 7, limit: 2 }, ctx);
      const expectedTruncated = {
        days: 7,
        fromDate: "2026-12-14",
        toDate: "2026-12-20",
        total: 3,
        truncated: true,
      };
      expect(truncatedRes.structuredContent).toMatchObject(expectedTruncated);
      expect(JSON.parse(truncatedRes.text ?? "{}")).toMatchObject(expectedTruncated);
      expect((truncatedRes.structuredContent as { turns: unknown[] }).turns).toHaveLength(2);

      // Direct queryUsageTurns remains backward compatible with sinceIso and supports fromDate/toDate.
      expect(usageLedger.queryUsageTurns({ sinceIso: "2026-12-13T00:00:00.000Z" }).total).toBe(4);
      expect(
        usageLedger.queryUsageTurns({ fromDate: "2026-12-14", toDate: "2026-12-20" }).total,
      ).toBe(3);

      // Upper-bound toDate excludes 2026-12-20 and combines independently with sinceIso.
      const toDateRes = usageLedger.queryUsageTurns({
        fromDate: "2026-12-14",
        toDate: "2026-12-19",
      });
      expect(toDateRes.total).toBe(2);
      expect(toDateRes.turns.map((t) => t.turnId)).toEqual([
        "turn_d1_start_ok_1",
        "turn_d1_start_ok_2",
      ]);

      const sinceWithToDate = usageLedger.queryUsageTurns({
        sinceIso: "2026-12-13T16:00:00.000Z",
        toDate: "2026-12-19",
      });
      expect(sinceWithToDate.total).toBe(2);
      expect(sinceWithToDate.turns.map((t) => t.turnId)).toEqual([
        "turn_d1_start_ok_1",
        "turn_d1_start_ok_2",
      ]);

      // resolveLocalDateWindow handles days=1 and clamps non-positive / non-finite days to 1.
      const singleDay = { fromDate: "2026-12-20", toDate: "2026-12-20" };
      expect(resolveLocalDateWindow(1)).toEqual(singleDay);
      expect(resolveLocalDateWindow(0)).toEqual(singleDay);
      expect(resolveLocalDateWindow(-5)).toEqual(singleDay);
      expect(resolveLocalDateWindow(Number.NaN)).toEqual(singleDay);
      expect(resolveLocalDateWindow(Number.POSITIVE_INFINITY)).toEqual(singleDay);
    } finally {
      if (previousTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = previousTz;
      }
      vi.useRealTimers();
    }
  });

  it("bot_triage_summary exposes totalItems, totalHandoffs, and truncated across item and handoff limits", async () => {
    const projectBot = upsertScopedOpsBot("triage-d2-bot", "ag_d2", {
      scope: "team",
      allowedProjectKeys: ["storefront"],
    });
    const makeItem = (id: string, workspaceId: string) => ({
      agentId: id,
      workspaceId,
      stage: "error" as const,
      title: `Task ${id}`,
      branch: "main",
      owner: { id: "jerry", name: "Jerry" },
    });
    const makeHandoff = (workspaceId: string) => ({
      workspaceId,
      branch: "main",
      currentOwnerId: "jerry",
    });
    let currentSnap = {
      counts: {
        permission: 0,
        question: 0,
        error: 5,
        liveIssue: 0,
        handoff: 0,
        unread: 0,
        running: 0,
        delegatedRunning: 0,
        totalActionable: 5,
      },
      items: [
        makeItem("ag_sf_1", "ws_sf"),
        makeItem("ag_sf_2", "ws_sf"),
        makeItem("ag_sf_3", "ws_sf"),
        makeItem("ag_sf_4", "ws_sf"),
        makeItem("ag_forbidden", "ws_forbidden"),
      ],
      handoffs: [
        makeHandoff("ws_sf"),
        makeHandoff("ws_sf"),
        makeHandoff("ws_sf"),
        makeHandoff("ws_forbidden"),
      ],
    };
    const mockTriage = {
      getSnapshot: async () => currentSnap,
    } as unknown as TriageMonitor;

    const tools = createBotBuiltinTools({
      bot: projectBot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
      triageMonitor: mockTriage,
    });
    const triageTool = tools.find((t) => t.name === "bot_triage_summary")!;
    const ctx = opsToolCtx("ag_d2", {
      workspaces: {
        list: async () => ({
          entries: [
            { id: "ws_sf", projectDisplayName: "storefront" },
            { id: "ws_forbidden", projectDisplayName: "billing" },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
      },
    });

    const bothTrunc = await triageTool.execute({ maxItems: 2 }, ctx);
    for (const payload of [
      bothTrunc.structuredContent as Record<string, unknown>,
      JSON.parse(bothTrunc.text ?? "{}") as Record<string, unknown>,
    ]) {
      expect(payload.items).toHaveLength(2);
      expect(payload.handoffs).toHaveLength(2);
      expect(payload.totalItems).toBe(4);
      expect(payload.totalHandoffs).toBe(3);
      expect(payload.truncated).toBe(true);
    }

    const itemsOnlyTrunc = await triageTool.execute({ maxItems: 3 }, ctx);
    expect(itemsOnlyTrunc.structuredContent).toMatchObject({
      totalItems: 4,
      totalHandoffs: 3,
      truncated: true,
    });
    expect((itemsOnlyTrunc.structuredContent as { items: unknown[] }).items).toHaveLength(3);
    expect((itemsOnlyTrunc.structuredContent as { handoffs: unknown[] }).handoffs).toHaveLength(3);

    const notTrunc = await triageTool.execute({ maxItems: 10 }, ctx);
    expect(notTrunc.structuredContent).toMatchObject({
      totalItems: 4,
      totalHandoffs: 3,
      truncated: false,
    });
    expect((notTrunc.structuredContent as { items: unknown[] }).items).toHaveLength(4);
    expect((notTrunc.structuredContent as { handoffs: unknown[] }).handoffs).toHaveLength(3);

    currentSnap = {
      ...currentSnap,
      items: [makeItem("ag_sf_only", "ws_sf")],
      handoffs: [makeHandoff("ws_sf"), makeHandoff("ws_sf"), makeHandoff("ws_sf")],
    };
    const handoffsOnlyTrunc = await triageTool.execute({ maxItems: 2 }, ctx);
    expect(handoffsOnlyTrunc.structuredContent).toMatchObject({
      totalItems: 1,
      totalHandoffs: 3,
      truncated: true,
    });
    expect((handoffsOnlyTrunc.structuredContent as { items: unknown[] }).items).toHaveLength(1);
    expect((handoffsOnlyTrunc.structuredContent as { handoffs: unknown[] }).handoffs).toHaveLength(
      2,
    );
  });

  it("bot_audit_recent supports optional days local window and riskLevel filter with backward compatibility", async () => {
    const teamBot = upsertScopedOpsBot("audit-d3-bot", "ag_d3", { scope: "team" });
    const previousTz = process.env.TZ;
    vi.useFakeTimers({ now: Date.parse("2026-12-19T17:00:00.000Z"), toFake: ["Date"] });
    try {
      // Local now = 2026-12-20 01:00+08:00; 7-day local window is 2026-12-14..2026-12-20.
      process.env.TZ = "Asia/Shanghai";
      const recordAudit = (timestamp: string, riskLevel: "info" | "medium" | "high", tag: string) =>
        usageLedger.recordAuditEvent({
          timestamp,
          category: "permission",
          action: `permission.${tag}`,
          riskLevel,
          actorSource: "in_place_ui",
          actorId: "jerry",
          summary: `Audit ${tag}`,
        });

      recordAudit("2026-12-10T04:00:00.000Z", "high", "old_history");
      recordAudit("2026-12-13T15:00:00.000Z", "high", "prev_local_day");
      recordAudit("2026-12-14T00:00:00.000Z", "high", "window_start_high");
      recordAudit("2026-12-18T10:00:00.000Z", "medium", "window_medium");
      recordAudit("2026-12-19T10:00:00.000Z", "info", "window_info");
      recordAudit("2026-12-19T16:30:00.000Z", "high", "window_today_high");

      const tools = createBotBuiltinTools({
        bot: teamBot,
        hostId: "m4",
        botStore,
        memoryStore,
        usageLedger,
      });
      const auditTool = tools.find((t) => t.name === "bot_audit_recent")!;
      expect(auditTool.input.parse({ limit: 50, days: 7, riskLevel: "high" })).toEqual({
        limit: 50,
        days: 7,
        riskLevel: "high",
      });
      const ctx = opsToolCtx("ag_d3");

      const windowed = await auditTool.execute({ limit: 50, days: 7 }, ctx);
      const expectedWindowed = {
        fromDate: "2026-12-14",
        toDate: "2026-12-20",
        totalCount: 4,
        countsByRisk: { high: 2, medium: 1, info: 1 },
      };
      expect(windowed.structuredContent).toMatchObject(expectedWindowed);
      expect(JSON.parse(windowed.text ?? "{}")).toMatchObject(expectedWindowed);

      const highOnly = await auditTool.execute({ limit: 50, days: 7, riskLevel: "high" }, ctx);
      const highSc = highOnly.structuredContent as {
        fromDate: string;
        toDate: string;
        totalCount: number;
        countsByRisk: { high: number; medium: number; info: number };
        events: Array<{ riskLevel: string }>;
      };
      expect(highSc).toMatchObject({
        fromDate: "2026-12-14",
        toDate: "2026-12-20",
        totalCount: 2,
        countsByRisk: { high: 2, medium: 1, info: 1 },
      });
      expect(highSc.events).toHaveLength(2);
      expect(highSc.events.every((e) => e.riskLevel === "high")).toBe(true);

      const unbounded = await auditTool.execute({ limit: 50 }, ctx);
      const unboundedSc = unbounded.structuredContent as Record<string, unknown>;
      const unboundedText = JSON.parse(unbounded.text ?? "{}") as Record<string, unknown>;
      expect(unboundedSc.totalCount).toBe(6);
      expect(unboundedSc.fromDate).toBeUndefined();
      expect(unboundedSc.toDate).toBeUndefined();
      expect("fromDate" in unboundedText).toBe(false);
      expect("toDate" in unboundedText).toBe(false);
    } finally {
      if (previousTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = previousTz;
      }
      vi.useRealTimers();
    }
  });

  it("bot_recent_work_digest pushes team/project audit scope to SQL with limit 200, fails closed without workspaces.list, and reports permissionEventsTruncated", async () => {
    const nowMs = Date.now();
    // 1. Direct queryAuditEvents allowedMemberIds checks using category="handoff" to isolate from digest counts.
    usageLedger.recordAuditEvent({
      timestamp: new Date(nowMs - 1000).toISOString(),
      category: "handoff",
      action: "handoff.jerry",
      riskLevel: "info",
      actorSource: "plugin_rpc",
      actorId: "jerry",
      summary: "Jerry handoff",
    });
    usageLedger.recordAuditEvent({
      timestamp: new Date(nowMs - 2000).toISOString(),
      category: "handoff",
      action: "handoff.target_alice",
      riskLevel: "info",
      actorSource: "system",
      actorId: "system",
      targetOwnerId: "alice",
      summary: "Target Alice handoff",
    });
    usageLedger.recordAuditEvent({
      timestamp: new Date(nowMs - 3000).toISOString(),
      category: "handoff",
      action: "handoff.bob",
      riskLevel: "info",
      actorSource: "plugin_rpc",
      actorId: "bob",
      summary: "Bob handoff",
    });
    usageLedger.recordAuditEvent({
      timestamp: new Date(nowMs - 4000).toISOString(),
      category: "handoff",
      action: "handoff.bot",
      riskLevel: "info",
      actorSource: "system",
      actorId: "bot:team-c",
      summary: "Bot team-c handoff",
    });

    const memberScoped = usageLedger.queryAuditEvents({
      category: "handoff",
      allowedMemberIds: ["jerry", "alice"],
      additionalActorIds: ["bot:team-c"],
      limit: 20,
    });
    expect(memberScoped.events.map((e) => e.action)).toEqual([
      "handoff.jerry",
      "handoff.target_alice",
      "handoff.bot",
    ]);

    const emptyMembersWithAdditional = usageLedger.queryAuditEvents({
      category: "handoff",
      allowedMemberIds: [],
      additionalActorIds: ["bot:team-c"],
      limit: 20,
    });
    expect(emptyMembersWithAdditional.events.map((e) => e.action)).toEqual(["handoff.bot"]);

    const emptyMembersOnly = usageLedger.queryAuditEvents({
      category: "handoff",
      allowedMemberIds: [],
      limit: 20,
    });
    expect(emptyMembersOnly.totalCount).toBe(0);
    expect(emptyMembersOnly.events).toEqual([]);

    // memberId and allowedMemberIds must intersect via AND (memberId cannot bypass allowlist).
    expect(
      usageLedger.queryAuditEvents({
        category: "handoff",
        memberId: "bob",
        allowedMemberIds: ["jerry", "alice"],
        limit: 20,
      }).totalCount,
    ).toBe(0);
    expect(
      usageLedger.queryAuditEvents({
        category: "handoff",
        memberId: "jerry",
        allowedMemberIds: [],
        limit: 20,
      }).totalCount,
    ).toBe(0);
    expect(
      usageLedger
        .queryAuditEvents({
          category: "handoff",
          memberId: "jerry",
          allowedMemberIds: ["jerry", "alice"],
          limit: 20,
        })
        .events.map((e) => e.action),
    ).toEqual(["handoff.jerry"]);

    // Direct queryWorkDigest / countWorkDigest return empty when workspaceIds=[].
    const digestSinceIso = new Date(nowMs - 7 * 86_400_000).toISOString();
    expect(usageLedger.queryWorkDigest({ sinceIso: digestSinceIso, workspaceIds: [] })).toEqual([]);
    expect(usageLedger.countWorkDigest({ sinceIso: digestSinceIso, workspaceIds: [] })).toBe(0);

    // 2. Team bot digest SQL pushdown, limit=200, fail-closed, and permissionEventsTruncated.
    const teamBot = botStore.upsertBot({
      id: "team-digest-sql",
      name: "Team Digest SQL Bot",
      templateId: "ops",
      avatar: { kind: "preset", presetId: "ops", color: "indigo" },
      scope: "team",
      ownerMemberId: "jerry",
      teamSlug: "core",
      maintainerMemberIds: [],
      primaryAgentId: "ag_tds",
      memoryPolicy: {
        mode: "local",
        externalMcpIds: [],
        autoExtractMemory: true,
        coreMemoryMaxBytes: 8192,
      },
      mcpBindings: [],
      enabledHostSkillIds: [],
      enabledBuiltinToolGroups: ["ops"],
      webhooks: [],
      schedules: [],
      eventSubscriptions: [],
      guardrails: {
        ...DEFAULT_BOT_GUARDRAILS,
        allowedProjectKeys: ["storefront"],
      },
      planGateEnabled: true,
      hidden: false,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    });

    // 80 newer noise events (40 external member bob in ws_sf + 40 jerry in ws_billing) — would starve old limit=25.
    for (let i = 0; i < 40; i += 1) {
      usageLedger.recordAuditEvent({
        timestamp: new Date(nowMs - i * 1000).toISOString(),
        category: "permission",
        action: "permission.noise_bob",
        riskLevel: "high",
        actorSource: "in_place_ui",
        actorId: "bob",
        workspaceId: "ws_sf",
        summary: `Noise bob ${i}`,
      });
      usageLedger.recordAuditEvent({
        timestamp: new Date(nowMs - i * 1000).toISOString(),
        category: "permission",
        action: "permission.noise_billing",
        riskLevel: "high",
        actorSource: "in_place_ui",
        actorId: "jerry",
        workspaceId: "ws_billing",
        summary: `Noise billing ${i}`,
      });
    }
    // 18 older in-scope events (12 permission + 6 policy_guard) + 1 own-bot null-workspace event = 19 total.
    for (let i = 0; i < 12; i += 1) {
      usageLedger.recordAuditEvent({
        timestamp: new Date(nowMs - 10_000_000 - i * 1000).toISOString(),
        category: "permission",
        action: `permission.core_${i}`,
        riskLevel: "medium",
        actorSource: "in_place_ui",
        actorId: i % 2 === 0 ? "jerry" : "alice",
        workspaceId: "ws_sf",
        summary: `Core perm ${i}`,
      });
    }
    for (let i = 0; i < 6; i += 1) {
      usageLedger.recordAuditEvent({
        timestamp: new Date(nowMs - 11_000_000 - i * 1000).toISOString(),
        category: "policy_guard",
        action: `guard.core_${i}`,
        riskLevel: "medium",
        actorSource: "policy_guard",
        actorId: i % 2 === 0 ? "jerry" : "alice",
        workspaceId: "ws_sf",
        summary: `Core guard ${i}`,
      });
    }
    usageLedger.recordAuditEvent({
      timestamp: new Date(nowMs - 12_000_000).toISOString(),
      category: "permission",
      action: "permission.own_bot",
      riskLevel: "info",
      actorSource: "system",
      actorId: "bot:team-digest-sql",
      workspaceId: null,
      summary: "Own bot permission",
    });

    const turnTs = new Date(nowMs - 60_000).toISOString();
    const jerryTurnOwner = {
      id: "jerry",
      name: "Jerry",
      email: "jerry@acme.example",
      kind: "member" as const,
      assignedAt: turnTs,
    };
    usageLedger.recordTurnEnd({
      agentId: "ag_sf_main",
      turnId: "turn_sf_main",
      finishedAt: turnTs,
      owner: jerryTurnOwner,
      workspaceId: "ws_sf",
      branch: "main",
      provider: "claude",
      outcome: "completed",
      stopKind: "completed",
      promptPreview: "Allowed ws_sf turn",
      resultSummary: "OK",
    });
    usageLedger.recordTurnEnd({
      agentId: "ag_billing_bypass",
      turnId: "turn_billing_bypass",
      finishedAt: turnTs,
      owner: jerryTurnOwner,
      workspaceId: "ws_billing",
      branch: "feat/storefront",
      provider: "claude",
      outcome: "failed",
      stopKind: "failed",
      promptPreview: "Disallowed ws_billing turn with matching branch name",
      resultSummary: "Failed",
    });
    usageLedger.recordTurnEnd({
      agentId: "ag_own_digest",
      turnId: "turn_own_digest",
      finishedAt: turnTs,
      owner: {
        id: "bot:team-digest-sql",
        name: "Team Digest SQL Bot",
        email: "team-digest-sql@bot.local",
        kind: "bot",
        assignedAt: turnTs,
      },
      workspaceId: "bot:team-digest-sql",
      branch: null,
      provider: "antigravity",
      outcome: "completed",
      stopKind: "completed",
      promptPreview: "Own bot turn",
      resultSummary: "OK",
    });

    const roster = [
      {
        id: "  jerry  ",
        name: "Jerry",
        email: "jerry@acme.example",
        teams: ["core"],
        enabled: true,
      },
      { id: "alice", name: "Alice", email: "alice@acme.example", teams: ["core"], enabled: true },
      { id: "bob", name: "Bob", email: "bob@acme.example", teams: ["billing"], enabled: true },
      { id: "dave", name: "Dave", email: "dave@acme.example", teams: ["small"], enabled: true },
    ];
    const teamDigest = createBotBuiltinTools({
      bot: teamBot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
      getRosterMembers: () => roster,
    }).find((t) => t.name === "bot_recent_work_digest")!;

    const normalCtx = opsToolCtx("ag_tds", {
      workspaces: {
        list: async () => ({
          entries: [
            { id: "ws_sf", projectDisplayName: "storefront" },
            { id: "ws_billing", projectDisplayName: "billing" },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
      },
    });
    const normalRes = await teamDigest.execute(
      { days: 7, maxItems: 50, includeBotTurns: true },
      normalCtx,
    );
    const expectedNormal = {
      truncated: false,
      permissionEventsTruncated: true,
      counts: {
        turnsInWindow: 2,
        turnsScanned: 2,
        permissionEventsInWindow: 19,
        permissionEvents: 15,
      },
    };
    expect(normalRes.structuredContent).toMatchObject(expectedNormal);
    expect(JSON.parse(normalRes.text ?? "{}")).toMatchObject(expectedNormal);
    const normalSc = normalRes.structuredContent as {
      correctionsAndFailures: Array<{ workspaceId: string | null }>;
      recentHighlights: Array<{ workspaceId: string | null }>;
      permissionPatterns: unknown[];
    };
    expect(normalSc.permissionPatterns).toHaveLength(15);
    expect(normalSc.correctionsAndFailures).toEqual([]);
    expect(normalSc.recentHighlights.map((t) => t.workspaceId).sort()).toEqual([
      "bot:team-digest-sql",
      "ws_sf",
    ]);

    // Missing and throwing workspaces.list must fail closed to own bot actor/workspace only.
    for (const badCtx of [
      opsToolCtx("ag_tds", {}),
      opsToolCtx("ag_tds", {
        workspaces: {
          list: async () => {
            throw new Error("daemon offline");
          },
        },
      }),
    ]) {
      const closedRes = await teamDigest.execute(
        { days: 7, maxItems: 50, includeBotTurns: true },
        badCtx,
      );
      const closedSc = closedRes.structuredContent as {
        permissionEventsTruncated: boolean;
        counts: {
          turnsInWindow: number;
          turnsScanned: number;
          permissionEventsInWindow: number;
          permissionEvents: number;
        };
        recentHighlights: Array<{ workspaceId: string | null }>;
        permissionPatterns: Array<{ summary: string }>;
      };
      expect(closedSc.counts.turnsInWindow).toBe(1);
      expect(closedSc.counts.turnsScanned).toBe(1);
      expect(closedSc.recentHighlights.map((t) => t.workspaceId)).toEqual(["bot:team-digest-sql"]);
      expect(closedSc.counts.permissionEventsInWindow).toBe(1);
      expect(closedSc.counts.permissionEvents).toBe(1);
      expect(closedSc.permissionEventsTruncated).toBe(false);
      expect(closedSc.permissionPatterns.map((p) => p.summary)).toEqual(["Own bot permission"]);
    }

    // Small team bot with <= 15 in-scope events reports permissionEventsTruncated=false.
    const smallBot = botStore.upsertBot({
      ...teamBot,
      id: "team-digest-small",
      name: "Team Digest Small Bot",
      teamSlug: "small",
      primaryAgentId: "ag_td_small",
    });
    for (let i = 0; i < 2; i += 1) {
      usageLedger.recordAuditEvent({
        timestamp: new Date(nowMs - 5_000_000 - i * 1000).toISOString(),
        category: "permission",
        action: `permission.dave_${i}`,
        riskLevel: "info",
        actorSource: "in_place_ui",
        actorId: "dave",
        workspaceId: "ws_sf",
        summary: `Dave perm ${i}`,
      });
    }
    const smallDigest = createBotBuiltinTools({
      bot: smallBot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
      getRosterMembers: () => roster,
    }).find((t) => t.name === "bot_recent_work_digest")!;
    const smallRes = await smallDigest.execute(
      { days: 7, maxItems: 50, includeBotTurns: true },
      normalCtx,
    );
    expect(smallRes.structuredContent).toMatchObject({
      permissionEventsTruncated: false,
      counts: {
        permissionEventsInWindow: 2,
        permissionEvents: 2,
      },
    });
  });

  it("allows Managed Bot threads routed through ModelRouter to call bot_dispatch_agent without false leaf rejection", async () => {
    const failover = new RoutingFailoverManager();
    const router = new ModelRouter({ routingFailover: failover });
    const routedRuntime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      modelRouter: router,
      routingFailover: failover,
      usageLedger,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: [], enabled: true },
      ],
    });

    const createdAgents: Array<{
      id: string;
      metadata?: Record<string, unknown>;
      labels?: Record<string, string>;
    }> = [];
    let seq = 0;
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "antigravity",
              enabled: true,
              status: "available",
              models: [{ id: "gemini-4-hydrogen" }],
              modes: [{ id: "auto", isUnattended: true }],
            },
          ],
        }),
      },
      agents: {
        create: async (opts: {
          metadata?: Record<string, unknown>;
          labels?: Record<string, string>;
        }) => {
          seq += 1;
          const id = `ag_bot_thread_${seq}`;
          createdAgents.push({ id, metadata: opts.metadata, labels: opts.labels });
          return { id };
        },
        ref: (id: string) => ({
          current: () => createdAgents.find((a) => a.id === id) ?? null,
          refresh: async () => ({ agent: createdAgents.find((a) => a.id === id) ?? null }),
        }),
      },
      workspaces: {
        ref: () => ({
          current: () => ({ id: "ws_1", metadata: {} }),
          refresh: async () => ({ id: "ws_1", metadata: {} }),
          agents: {
            create: async () => ({ id: "ag_child_1" }),
          },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const botRes = await routedRuntime.createBot(
      {
        name: "Delegator",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        enabledBuiltinToolGroups: ["ops", "orchestration"],
      },
      mockPaseo,
    );
    const bot = botRes.summary.bot;
    const primaryAgentId = createdAgents[0]!.id;
    expect(router.getActiveRouting(primaryAgentId)?.leaf).toBe(false);

    const tools = createBotBuiltinTools({
      bot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
      modelRouter: router,
      routingFailover: failover,
    });
    const dispatchTool = tools.find((t) => t.name === "bot_dispatch_agent")!;
    const dispatchRes = await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "ws_1",
        prompt: "Implement feature",
        confirmed: true,
      },
      {
        agent: {
          id: primaryAgentId,
          metadata: createdAgents[0]!.metadata,
          labels: createdAgents[0]!.labels,
        },
        paseo: mockPaseo,
        signal: new AbortController().signal,
      } as unknown as Parameters<typeof dispatchTool.execute>[1],
    );
    expect(dispatchRes.isError).toBeUndefined();
    expect(dispatchRes.text).toContain("Created agent 'ag_child_1'");

    // Child created via impl preset remains a leaf and cannot call bot_dispatch_agent recursively
    const childBlocked = await dispatchTool.execute(
      {
        action: "create",
        workspaceId: "ws_1",
        prompt: "Nested",
        confirmed: true,
      },
      {
        agent: { id: "ag_child_1" },
        paseo: mockPaseo,
        signal: new AbortController().signal,
      } as unknown as Parameters<typeof dispatchTool.execute>[1],
    );
    expect(childBlocked.isError).toBe(true);
    expect(childBlocked.text).toContain("Refused: leaf dispatched agents");
    failover.dispose();
  });
});

describe("discoverHostSkills trusted symlink allowlist", () => {
  let rootTmp: string;
  let fakeHome: string;
  let otherHome: string;
  let externalTrusted: string;
  let agentsSkills: string;
  let claudeSkills: string;
  let vendorRoot: string;

  const writeSkill = (dir: string, name: string, fileName = "SKILL.md"): string => {
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, fileName);
    fs.writeFileSync(
      filePath,
      `---\nname: ${name}\ndescription: ${name} desc\n---\nBody\n`,
      "utf8",
    );
    return dir;
  };

  beforeEach(() => {
    rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-skill-links-"));
    fakeHome = path.join(rootTmp, "home");
    otherHome = path.join(rootTmp, "other-home");
    externalTrusted = path.join(rootTmp, "external-trusted");
    agentsSkills = path.join(fakeHome, ".agents", "skills");
    claudeSkills = path.join(fakeHome, ".claude", "skills");
    vendorRoot = path.join(fakeHome, ".agents", "vendor");
    fs.mkdirSync(agentsSkills, { recursive: true });
    fs.mkdirSync(claudeSkills, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });

  it("allows in-root, cross-root, vendor, project skill layout, and explicit trustedRoots symlinks", () => {
    // Normal directory inside root
    writeSkill(path.join(agentsSkills, "local-dir"), "Local Dir");

    // Symlink to another directory inside the same root
    const inRootTarget = writeSkill(path.join(agentsSkills, "in-root-target"), "In Root Target");
    fs.symlinkSync(inRootTarget, path.join(agentsSkills, "in-root-link"));

    // Cross-root symlink (~/.claude/skills/* -> ~/.agents/skills/*)
    fs.symlinkSync(
      path.join(agentsSkills, "local-dir"),
      path.join(claudeSkills, "cross-root-link"),
    );

    // Vendor symlink (~/.agents/vendor/<repo>/skills/<skill>)
    const vendorSkill = writeSkill(
      path.join(vendorRoot, "diagram-design", "skills", "diagram-design"),
      "Diagram Design",
    );
    fs.symlinkSync(vendorSkill, path.join(agentsSkills, "diagram-design"));

    // File-level SKILL.md symlink into vendor
    const vendorFileSkillDir = path.join(agentsSkills, "vendor-file-link");
    fs.mkdirSync(vendorFileSkillDir, { recursive: true });
    fs.symlinkSync(path.join(vendorSkill, "SKILL.md"), path.join(vendorFileSkillDir, "SKILL.md"));

    // Project skill layouts under <homeDir>/projects/<...>/(.agents|.claude|.codex|.paseo)/skills/<skillDir>/SKILL.md
    const agentsProjSkill = writeSkill(
      path.join(fakeHome, "projects", "ai", "paseo", ".agents", "skills", "install-local"),
      "Install Local",
    );
    const claudeProjSkill = writeSkill(
      path.join(fakeHome, "projects", "mono", ".claude", "skills", "claude-proj"),
      "Claude Proj",
    );
    const codexProjSkill = writeSkill(
      path.join(fakeHome, "projects", "team", "app", ".codex", "skills", "codex-proj"),
      "Codex Proj",
    );
    const paseoProjSkill = writeSkill(
      path.join(fakeHome, "projects", "svc", ".paseo", "skills", "paseo-proj"),
      "Paseo Proj",
    );
    fs.symlinkSync(agentsProjSkill, path.join(agentsSkills, "install-local"));
    fs.symlinkSync(claudeProjSkill, path.join(agentsSkills, "claude-proj"));
    fs.symlinkSync(codexProjSkill, path.join(agentsSkills, "codex-proj"));
    fs.symlinkSync(paseoProjSkill, path.join(agentsSkills, "paseo-proj"));

    // Explicit options.trustedRoots symlink
    const trustedSkill = writeSkill(path.join(externalTrusted, "ext-skill"), "External Trusted");
    fs.symlinkSync(trustedSkill, path.join(agentsSkills, "ext-skill"));

    const discovered = discoverHostSkills([agentsSkills, claudeSkills], {
      homeDir: fakeHome,
      trustedRoots: [externalTrusted],
    });
    const ids = discovered.map((entry) => entry.id);

    expect(ids).toEqual([
      "claude-proj",
      "codex-proj",
      "diagram-design",
      "ext-skill",
      "in-root-link",
      "in-root-target",
      "install-local",
      "local-dir",
      "paseo-proj",
      "vendor-file-link",
      "cross-root-link",
    ]);
  });

  it("rejects untrusted targets, path traversal, non-SKILL.md targets, invalid project layouts, .ssh paths, and broken links", () => {
    // 1. Sibling temp dir outside allowlist (simulates /etc or another user's home)
    const outsideOtherHomeSkill = writeSkill(
      path.join(otherHome, "projects", "repo", ".agents", "skills", "other-user"),
      "Other User",
    );
    fs.symlinkSync(outsideOtherHomeSkill, path.join(agentsSkills, "other-user"));

    // 2. Traversal via .. escaping vendor root
    fs.mkdirSync(path.join(vendorRoot, "repo"), { recursive: true });
    const escapedTarget = writeSkill(path.join(rootTmp, "outside-escape"), "Escaped");
    fs.symlinkSync(
      path.join(vendorRoot, "repo", "..", "..", "..", "..", "outside-escape"),
      path.join(agentsSkills, "traversal-escape"),
    );
    expect(fs.existsSync(escapedTarget)).toBe(true);

    // 3. SKILL.md symlink pointing to non-SKILL.md file even inside vendor root
    const vendorNonSkillDir = writeSkill(
      path.join(vendorRoot, "docs", "skills", "readme-only"),
      "Readme Only",
      "README.md",
    );
    const badFileLinkDir = path.join(agentsSkills, "non-skill-filename");
    fs.mkdirSync(badFileLinkDir, { recursive: true });
    fs.symlinkSync(
      path.join(vendorNonSkillDir, "README.md"),
      path.join(badFileLinkDir, "SKILL.md"),
    );

    // 4. <homeDir>/projects/<repo>/SKILL.md (missing (.agents|.claude|.codex|.paseo)/skills/<skillDir>)
    const flatProjectSkill = writeSkill(path.join(fakeHome, "projects", "my-repo"), "Flat Repo");
    fs.symlinkSync(flatProjectSkill, path.join(agentsSkills, "flat-project"));

    // 5. <homeDir>/projects/.agents/skills/<skill>/SKILL.md (missing <repo> segment)
    const noRepoSegment = writeSkill(
      path.join(fakeHome, "projects", ".agents", "skills", "no-repo"),
      "No Repo",
    );
    fs.symlinkSync(noRepoSegment, path.join(agentsSkills, "no-repo-segment"));

    // 6. <homeDir>/.ssh/foo/SKILL.md
    const sshSkill = writeSkill(path.join(fakeHome, ".ssh", "foo"), "SSH Fake");
    fs.symlinkSync(sshSkill, path.join(agentsSkills, "ssh-link"));

    // 7. <homeDir>/Documents/foo/.agents/skills/bar/SKILL.md
    const docsSkill = writeSkill(
      path.join(fakeHome, "Documents", "foo", ".agents", "skills", "bar"),
      "Docs Fake",
    );
    fs.symlinkSync(docsSkill, path.join(agentsSkills, "docs-link"));

    // 8. Broken symlink
    fs.symlinkSync(
      path.join(vendorRoot, "missing-repo", "skills", "gone"),
      path.join(agentsSkills, "broken-link"),
    );

    // Valid control entry to ensure discovery itself ran
    writeSkill(path.join(agentsSkills, "valid-control"), "Valid Control");

    const discovered = discoverHostSkills([agentsSkills], { homeDir: fakeHome });
    expect(discovered.map((entry) => entry.id)).toEqual(["valid-control"]);
  });

  it("allows only root and explicit trustedRoots when homeDir is empty or unresolvable", () => {
    const vendorSkill = writeSkill(
      path.join(vendorRoot, "repo", "skills", "vendor-only"),
      "Vendor Only",
    );
    const projSkill = writeSkill(
      path.join(fakeHome, "projects", "repo", ".agents", "skills", "proj-only"),
      "Proj Only",
    );
    const trustedSkill = writeSkill(path.join(externalTrusted, "explicit-only"), "Explicit Only");
    fs.symlinkSync(vendorSkill, path.join(agentsSkills, "vendor-only"));
    fs.symlinkSync(projSkill, path.join(agentsSkills, "proj-only"));
    fs.symlinkSync(trustedSkill, path.join(agentsSkills, "explicit-only"));

    const emptyHomeResult = discoverHostSkills([agentsSkills], {
      homeDir: "",
      trustedRoots: [externalTrusted],
    });
    expect(emptyHomeResult.map((entry) => entry.id)).toEqual(["explicit-only"]);

    const missingHomeResult = discoverHostSkills([agentsSkills], {
      homeDir: path.join(rootTmp, "does-not-exist-home"),
      trustedRoots: [externalTrusted],
    });
    expect(missingHomeResult.map((entry) => entry.id)).toEqual(["explicit-only"]);
  });
});
