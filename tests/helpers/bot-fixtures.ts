import {
  registerTeamCollabHost,
  type RegisterTeamCollabHostInput,
  type TeamCollabHostRegistration,
} from "../../client/host-registry.js";
import type {
  BotDefinition,
  BotRuntimeSummary,
  BotThreadSummary,
  TeamCollabBotsBrainReadOutput,
} from "../../shared/contracts.js";

const DEFAULT_TIMESTAMP = "2026-12-15T10:00:00.000Z";

export function makeBotDefinition(overrides: Partial<BotDefinition> = {}): BotDefinition {
  const baseGuardrails: BotDefinition["guardrails"] = {
    dailyBudgetUsd: 5,
    maxAutoRunsPerHour: 12,
    eventCooldownSec: 120,
    writePolicy: "safe-auto",
    allowedProjectKeys: [],
    pausedByGuardrail: false,
    taskReconcileGraceMinutes: 10,
    unattendedChildModeGuard: "coerce",
  };
  const baseMemoryPolicy: BotDefinition["memoryPolicy"] = {
    mode: "local",
    externalMcpIds: [],
    autoExtractMemory: false,
    coreMemoryMaxBytes: 8192,
  };

  return {
    id: "ops-fixture-1",
    name: "Fixture Ops",
    shortName: "Ops",
    templateId: "ops",
    avatar: { kind: "preset", presetId: "ops", color: "teal" },
    scope: "personal",
    ownerMemberId: "alex",
    teamSlug: null,
    maintainerMemberIds: [],
    primaryAgentId: "ag_fixture_1",
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    mcpBindings: [],
    enabledHostSkillIds: [],
    enabledBuiltinToolGroups: ["ops", "orchestration"],
    webhooks: [],
    schedules: [],
    eventSubscriptions: [],
    planGateEnabled: true,
    hidden: false,
    createdAt: DEFAULT_TIMESTAMP,
    updatedAt: DEFAULT_TIMESTAMP,
    ...overrides,
    memoryPolicy: overrides.memoryPolicy ?? baseMemoryPolicy,
    guardrails: overrides.guardrails ?? baseGuardrails,
  };
}

export function makeBotThreadSummary(overrides: Partial<BotThreadSummary> = {}): BotThreadSummary {
  return {
    threadId: "thr_fixture_1",
    botId: overrides.botId ?? "ops-fixture-1",
    agentId: "ag_fixture_1",
    title: "Main Thread",
    isPrimary: true,
    createdByMemberId: "alex",
    createdAt: DEFAULT_TIMESTAMP,
    lastActivityAt: DEFAULT_TIMESTAMP,
    liveStatus: "idle",
    unread: false,
    pendingPermissions: 0,
    waitingOnCount: 0,
    ...overrides,
  };
}

export function makeBotRuntimeSummary(
  overrides: Partial<BotRuntimeSummary> = {},
): BotRuntimeSummary {
  const bot = overrides.bot ?? makeBotDefinition();
  const threads = overrides.threads ?? [
    makeBotThreadSummary({
      botId: bot.id,
      agentId: bot.primaryAgentId ?? "ag_fixture_1",
    }),
  ];
  return {
    bot,
    hostId: "mac-studio-01",
    avatarDataUri: null,
    status: "idle",
    unreadCount: 0,
    activeThreadCount: threads.length,
    unreadThreadCount: 0,
    needsInputCount: 0,
    delegatedRunningCount: 0,
    pendingEvolutionCount: 0,
    canEdit: true,
    ...overrides,
    threads,
  };
}

export function makeBotBrainOutput(
  overrides: Partial<TeamCollabBotsBrainReadOutput> = {},
): TeamCollabBotsBrainReadOutput {
  const bot = overrides.bot ?? makeBotDefinition();
  const threads = overrides.threads ?? [
    makeBotThreadSummary({
      botId: bot.id,
      agentId: bot.primaryAgentId ?? "ag_fixture_1",
    }),
  ];
  return {
    bot,
    hostId: "mac-studio-01",
    canEdit: true,
    soulMarkdown: "# Soul\nCheck health before changes.",
    coreMemoryMarkdown: "- Never skip verification.",
    coreMemoryBytes: 26,
    memoryDocs: [],
    mcpTemplates: [],
    configuredSecretKeys: [],
    archivedThreads: [],
    evolutionProposals: [],
    skills: [],
    guardrailStatus: {
      dailySpentUsd: 0,
      dailyBudgetUsd: bot.guardrails.dailyBudgetUsd,
      autoRunsLastHour: 0,
      maxAutoRunsPerHour: bot.guardrails.maxAutoRunsPerHour,
      pausedByGuardrail: bot.guardrails.pausedByGuardrail,
      pauseReason: null,
    },
    recentRuns: [],
    ...overrides,
    threads,
  };
}

export function makeBotHostRegistration(
  overrides: Partial<RegisterTeamCollabHostInput> = {},
): TeamCollabHostRegistration {
  const hostId = overrides.hostId ?? "mac-studio-01";
  const defaultSummary = makeBotRuntimeSummary({ hostId });
  const defaultBrain = makeBotBrainOutput({
    bot: defaultSummary.bot,
    hostId,
    threads: defaultSummary.threads,
  });

  return registerTeamCollabHost({
    hostId,
    assignWorkspace: async (workspaceId) => ({
      workspaceId,
      owner: null,
      gitConfigured: true,
      isWorktree: true,
    }),
    fetchSnapshot: async () => ({
      hostId,
      members: [],
      policies: {
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 90,
      },
      memberToday: [],
      workspaceUsage: [],
      workspaceGuards: [],
    }),
    openUsageScreen: () => {},
    openSettingsScreen: () => {},
    listBots: async () => ({ hostId, bots: [defaultSummary] }),
    getBot: async () => ({ found: true, summary: defaultSummary }),
    readBotBrain: async () => defaultBrain,
    createBot: async () => ({ ok: true, summary: defaultSummary }),
    updateBot: async () => ({ ok: true, summary: defaultSummary }),
    deleteBot: async ({ botId }) => ({ ok: true, deleted: true, botId }),
    updateBotThread: async ({ threadId }) => ({
      ok: true,
      thread:
        defaultSummary.threads.find((item) => item.threadId === threadId) ??
        defaultSummary.threads[0]!,
      activeThreads: defaultSummary.threads,
      archivedThreads: [],
    }),
    markBotRead: async () => ({ ok: true, summary: defaultSummary }),
    ...overrides,
  });
}
