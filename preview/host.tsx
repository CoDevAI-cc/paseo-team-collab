import { useSyncExternalStore } from "react";
import type { ZodType } from "zod";
import type {
  PluginAgentSnapshot,
  PluginProjectSnapshot,
  PluginTheme,
  PluginWorkspaceSnapshot,
  SettingsDefinition,
} from "@getpaseo/plugin";
import type {
  AgentRef,
  PluginHostSummary,
  ProjectRef,
  SettingsState,
  WorkspaceRef,
} from "@getpaseo/plugin/client";
import enMessages from "../client/locales/en.json";
import zhCNMessages from "../client/locales/zh-CN.json";
import {
  getTeamCollabHosts,
  notifyBotTasksChanged,
  notifyTeamBotsChanged,
  registerTeamCollabHost,
  requestFocusBotTask,
  type HostProviderOption,
  type TeamCollabHostEntry,
} from "../client/host-registry";
import {
  CLIENT_NOTIFICATION_FILTER_GET_RPC,
  CLIENT_NOTIFICATION_FILTER_SET_RPC,
  computeThreadAutoArchiveAt,
  DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS,
  DEFAULT_CLIENT_NOTIFICATION_FILTER,
  mergeMemberSyncedPreferences,
  normalizeAcceptanceCriteria,
  normalizeMemberPrefsKey,
  parsePrimaryBotDockKey,
  pickLaterIsoTimestamp,
  renderNamingTemplate,
  resolveBotThreadKind,
  resolveEffectiveTaskAutoArchiveHours,
  sanitizeAllowedDelegateBotIds,
  type BotEvolutionConflictDetail,
  type BotEvolutionTarget,
  type BotGraphViewMode,
  type BotRuntimeSummary,
  type BotTaskDecision,
  type BotTaskEvent,
  type BotTaskListCounts,
  type BotTaskListDirection,
  type BotTaskRecord,
  type BotTaskThreadBrief,
  type BotThreadSummary,
  type BotThreadTaskSummary,
  type MemberSyncedPreferences,
} from "../shared/contracts";
import {
  buildShowcaseAuditOutput,
  buildShowcaseBotBrain,
  buildShowcaseBotTaskDetail,
  buildShowcaseEvolutionHistory,
  buildShowcaseHubBlueprintPreview,
  buildShowcaseHubPromoteResult,
  buildShowcasePendingEvolutions,
  buildShowcaseBotTaskFlow,
  buildShowcaseBotTopology,
  type ShowcaseGraphScale,
  type ShowcaseOfficeScenario,
  buildShowcaseCrossHostProbe,
  buildShowcaseModelRoutingPoolInspect,
  buildShowcaseModelRoutingPreview,
  buildShowcaseSidebarSnapshot,
  buildShowcaseTriageSnapshot,
  buildShowcaseUsageOutput,
  SHOWCASE_AGENTS,
  SHOWCASE_BOTS,
  SHOWCASE_BOT_KNOWLEDGE_DOCS,
  SHOWCASE_BOT_MCP_TEMPLATES,
  SHOWCASE_BOT_SKILLS,
  SHOWCASE_BUILTIN_SKILLS_STATUS,
  SHOWCASE_BOT_TASKS,
  SHOWCASE_BOT_TASK_DECISIONS,
  SHOWCASE_HANDOFF_DETAIL,
  SHOWCASE_HOST_MODEL_ROUTING_SETTINGS,
  SHOWCASE_HOSTS,
  SHOWCASE_LEGACY_UNLINKED_DELEGATIONS,
  SHOWCASE_ONE_LINE_BOT_CREATE,
  SHOWCASE_PROGRESS_REPORT_CARD_DATA,
  SHOWCASE_PROGRESS_REPORT_MARKDOWN,
  SHOWCASE_PROJECTS,
  SHOWCASE_ROSTER_MEMBERS,
  SHOWCASE_WORKSPACES,
  summarizeShowcaseTaskDecisions,
} from "./showcase";

export const theme: PluginTheme = {
  id: "paseo-dark-preview",
  name: "Paseo Dark",
  mode: "dark",
  colors: {
    surface0: "#14171f",
    surface1: "#1c202b",
    surface2: "#242936",
    surface3: "#2e3445",
    foreground: "#e7e9ef",
    foregroundMuted: "#9aa4b2",
    border: "#323846",
    primary: "#6366f1",
    primaryForeground: "#ffffff",
    accent: "#7dd3fc",
    accentForeground: "#0f172a",
    statusSuccess: "#34d399",
    statusWarning: "#fbbf24",
    statusDanger: "#f87171",
    statusInfo: "#38bdf8",
  },
} as unknown as PluginTheme;

export const lightTheme: PluginTheme = {
  id: "paseo-light-preview",
  name: "Paseo Light",
  mode: "light",
  colors: {
    surface0: "#ffffff",
    surface1: "#f6f7f9",
    surface2: "#eceff4",
    surface3: "#e2e6ee",
    foreground: "#111827",
    foregroundMuted: "#64748b",
    border: "#dde2ea",
    primary: "#4f46e5",
    primaryForeground: "#ffffff",
    accent: "#0284c7",
    accentForeground: "#ffffff",
    statusSuccess: "#059669",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
    statusInfo: "#0284c7",
  },
} as unknown as PluginTheme;

export function getPreviewTheme(): PluginTheme {
  const search = getBrowserWindow()?.location?.search;
  if (search && new URLSearchParams(search).get("theme") === "light") {
    return lightTheme;
  }
  return theme;
}

const listeners = new Set<() => void>();
let version = 0;

let previewBotNavigationHandler:
  | ((target: {
      hostId: string;
      botId: string;
      botName?: string;
      threadId?: string;
      inspectorTab?: string;
      tasksDirection?: BotTaskListDirection;
      focusTaskId?: string;
    }) => void)
  | null = null;

export function setPreviewBotNavigationHandler(
  handler:
    | ((target: {
        hostId: string;
        botId: string;
        botName?: string;
        threadId?: string;
        inspectorTab?: string;
        tasksDirection?: BotTaskListDirection;
        focusTaskId?: string;
      }) => void)
    | null,
): void {
  previewBotNavigationHandler = handler;
}

let previewBotGraphNavigationHandler:
  | ((target: {
      hostId: string;
      tab?: BotGraphViewMode;
      rootTaskId?: string;
      rootTaskIds?: string[];
      taskId?: string;
      focusBotId?: string;
    }) => void)
  | null = null;

export function setPreviewBotGraphNavigationHandler(
  handler:
    | ((target: {
        hostId: string;
        tab?: BotGraphViewMode;
        rootTaskId?: string;
        rootTaskIds?: string[];
        taskId?: string;
        focusBotId?: string;
      }) => void)
    | null,
): void {
  previewBotGraphNavigationHandler = handler;
}

let previewBotLearningNavigationHandler:
  | ((target: {
      hostId?: string | null;
      botId?: string | null;
      target?: BotEvolutionTarget;
      proposalId?: string | null;
    }) => void)
  | null = null;

export function setPreviewBotLearningNavigationHandler(
  handler:
    | ((target: {
        hostId?: string | null;
        botId?: string | null;
        target?: BotEvolutionTarget;
        proposalId?: string | null;
      }) => void)
    | null,
): void {
  previewBotLearningNavigationHandler = handler;
}

let previewBotTasksNavigationHandler:
  | ((target: {
      hostId: string;
      botId?: string | null;
      direction?: BotTaskListDirection;
      focusTaskId?: string | null;
    }) => void)
  | null = null;

export function setPreviewBotTasksNavigationHandler(
  handler:
    | ((target: {
        hostId: string;
        botId?: string | null;
        direction?: BotTaskListDirection;
        focusTaskId?: string | null;
      }) => void)
    | null,
): void {
  previewBotTasksNavigationHandler = handler;
}

function emit() {
  version += 1;
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

interface ShowcaseProjectItem {
  readonly id: string;
  readonly hostId: string;
  readonly displayName: string;
  readonly rootPath: string;
  readonly kind: string;
  readonly ref: ProjectRef;
}

function toShowcaseProjects(): ShowcaseProjectItem[] {
  return SHOWCASE_PROJECTS.map((p) => ({
    ...p,
    ref: {
      kind: "project",
      hostId: p.hostId,
      id: p.id,
      key: JSON.stringify([p.hostId, p.id]),
    },
  }));
}

function toShowcaseWorkspaces(): PluginWorkspaceSnapshot[] {
  return SHOWCASE_WORKSPACES.map((w) => ({
    ...w,
    background: false,
    archivingAt: null,
    ref: {
      kind: "workspace",
      hostId: w.hostId,
      id: w.id,
      key: JSON.stringify([w.hostId, w.id]),
    },
    project: {
      kind: "project",
      id: w.projectId,
      hostId: w.hostId,
      key: JSON.stringify([w.hostId, w.projectId]),
    },
  })) as unknown as PluginWorkspaceSnapshot[];
}

function toShowcaseAgents(): PluginAgentSnapshot[] {
  return SHOWCASE_AGENTS.map((a) => ({
    ...a,
    currentModeId: null,
    backgroundWork: { count: 0 },
    ref: {
      kind: "agent",
      hostId: a.hostId,
      id: a.id,
      key: JSON.stringify([a.hostId, a.id]),
    },
    workspace: a.workspaceId
      ? {
          kind: "workspace",
          id: a.workspaceId,
          hostId: a.hostId,
          key: JSON.stringify([a.hostId, a.workspaceId]),
        }
      : null,
  })) as unknown as PluginAgentSnapshot[];
}

interface BrowserWindowLike {
  readonly localStorage?: {
    setItem(key: string, value: string): void;
  };
  readonly location?: {
    readonly search?: string;
  };
}

function resolvePreviewBotGraphDensity(): "default" | "prod" | "cc_v3" {
  const search = getBrowserWindow()?.location?.search;
  if (!search) return "default";
  const raw = new URLSearchParams(search).get("density");
  if (raw === "prod" || raw === "cc_v3") {
    return raw;
  }
  return "default";
}

function resolvePreviewGraphScale(): ShowcaseGraphScale | undefined {
  const search = getBrowserWindow()?.location?.search;
  if (!search) return undefined;
  const raw = new URLSearchParams(search).get("graphScale")?.trim();
  if (raw === "sparse" || raw === "normal" || raw === "dense") {
    return raw;
  }
  return undefined;
}

function resolvePreviewBotGraphArchetype(): "single" | "flat" | "hub_spoke" | "hybrid" | undefined {
  const search = getBrowserWindow()?.location?.search;
  if (!search) return undefined;
  const raw = new URLSearchParams(search).get("archetype")?.trim();
  if (raw === "single" || raw === "flat" || raw === "hub_spoke" || raw === "hybrid") {
    return raw;
  }
  return undefined;
}

function resolvePreviewOfficeScenario(): ShowcaseOfficeScenario | undefined {
  const search = getBrowserWindow()?.location?.search;
  if (!search) return undefined;
  const raw = new URLSearchParams(search).get("officeScenario")?.trim();
  if (
    raw === "single" ||
    raw === "flat" ||
    raw === "hub_spoke" ||
    raw === "hybrid" ||
    raw === "overflow" ||
    raw === "presence"
  ) {
    return raw;
  }
  return undefined;
}

const PROD_OUTGOING_LABEL_EN_MAP: Readonly<Record<string, string>> = {
  合入与巡检队列: "Merge & patrol queue",
  "3 组待收口": "3 groups to settle",
  "3 工作区 · 7 代理": "3 ws · 7 agents",
  "3 代理 · 待收口": "3 agents · settle",
  "1 代理 · 待收口": "1 agent · settle",
};

function localizePreviewTopologyLabels<
  T extends {
    bots: Array<{ outgoingSummary?: { label?: string } }>;
    workspaceGroups: Array<{ outgoingSummary?: { label?: string } }>;
  },
>(payload: T): T {
  const search = getBrowserWindow()?.location?.search;
  const lang = search ? new URLSearchParams(search).get("lang") : null;
  if (lang === "zh-CN") {
    return payload;
  }
  const mapLabel = (label: string | undefined) =>
    label ? (PROD_OUTGOING_LABEL_EN_MAP[label] ?? label) : label;
  return {
    ...payload,
    bots: payload.bots.map((b) =>
      b.outgoingSummary?.label
        ? {
            ...b,
            outgoingSummary: { ...b.outgoingSummary, label: mapLabel(b.outgoingSummary.label) },
          }
        : b,
    ),
    workspaceGroups: payload.workspaceGroups.map((w) =>
      w.outgoingSummary?.label
        ? {
            ...w,
            outgoingSummary: { ...w.outgoingSummary, label: mapLabel(w.outgoingSummary.label) },
          }
        : w,
    ),
  };
}

function getBrowserWindow(): BrowserWindowLike | undefined {
  return Reflect.get(globalThis, "window") as BrowserWindowLike | undefined;
}

const PREVIEW_ON_DEMAND_PI_MODELS = [
  { id: "custom/gemini-flash", label: "Gemini-Flash", isDefault: true },
  {
    id: "custom/gemini-pro",
    label: "Gemini-Pro",
    thinkingOptions: [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium", isDefault: true },
      { id: "high", label: "High" },
    ],
    defaultThinkingOptionId: "medium",
  },
];

const PREVIEW_PROVIDER_CATALOG: readonly HostProviderOption[] = [
  {
    provider: "antigravity",
    label: "Antigravity",
    available: true,
    models: [
      "gemini-4-neon",
      "gemini-4-hydrogen",
      "gemini-4-carbon",
      "gemini-pro-orchestrator-neon",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "gemini-3-pro",
    ],
    modelOptions: [
      {
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        isDefault: true,
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High", isDefault: true },
          { id: "xhigh", label: "Extra" },
        ],
        defaultThinkingOptionId: "high",
      },
      {
        id: "gemini-4-hydrogen",
        label: "Gemini 4 Hydrogen",
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High", isDefault: true },
          { id: "xhigh", label: "Extra" },
        ],
        defaultThinkingOptionId: "high",
      },
      {
        id: "gemini-4-carbon",
        label: "Gemini 4 Carbon",
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High", isDefault: true },
        ],
        defaultThinkingOptionId: "high",
      },
      { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
      {
        id: "claude-opus-5-5",
        label: "Claude Opus 5.5",
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium", isDefault: true },
          { id: "high", label: "High" },
        ],
        defaultThinkingOptionId: "medium",
      },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
      { id: "gemini-3-pro", label: "Gemini 3 Pro", legacy: true },
    ],
  },
  {
    provider: "opencode",
    label: "OpenCode",
    available: true,
    models: ["opencode/deepseek-v4.1-flash-free", "custom/gemini-pro"],
    modelOptions: [
      {
        id: "opencode/deepseek-v4.1-flash-free",
        label: "DeepSeek V4.1 Flash",
        thinkingOptions: [
          { id: "low", label: "low" },
          { id: "high", label: "high" },
        ],
      },
      { id: "custom/gemini-pro", label: "Gemini-Pro" },
    ],
  },
  {
    provider: "pi",
    label: "Pi",
    available: true,
    models: [],
    modelOptions: [],
  },
  {
    provider: "glm-acp-agent",
    label: "GLM Agent",
    available: true,
    models: ["glm-5.3-flash", "glm-5.4"],
    modelOptions: [
      { id: "glm-5.3-flash", label: "GLM-5.3 Flash", isDefault: true },
      { id: "glm-5.4", label: "GLM-5.4" },
    ],
  },
  {
    provider: "claude",
    label: "Claude",
    available: false,
    models: ["claude-sonnet-4-5"],
    modelOptions: [{ id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" }],
  },
];

let hostsInitialized = false;
const previewMemberPrefsByHost = new Map<string, Map<string, MemberSyncedPreferences>>();

function savePreviewMemberPrefs(
  hostId: string,
  prefs: MemberSyncedPreferences,
): MemberSyncedPreferences {
  let hostMap = previewMemberPrefsByHost.get(hostId);
  if (!hostMap) {
    hostMap = new Map();
    previewMemberPrefsByHost.set(hostId, hostMap);
  }
  const key = normalizeMemberPrefsKey(prefs.memberId) ?? prefs.memberId;
  const merged = mergeMemberSyncedPreferences(hostMap.get(key) ?? null, {
    ...prefs,
    memberId: key,
  });
  hostMap.set(key, merged);
  return merged;
}

type PreviewHeaderState = "linked" | "archiving" | "both" | "empty";

function resolvePreviewHeaderState(): {
  state: PreviewHeaderState;
  botId: string | null;
  threadId: string | null;
} | null {
  const rawSearch = getBrowserWindow()?.location?.search ?? "";
  if (!rawSearch) return null;
  const params = new URLSearchParams(rawSearch);
  const rawState = params.get("headerState")?.trim() ?? "";
  if (
    rawState !== "linked" &&
    rawState !== "archiving" &&
    rawState !== "both" &&
    rawState !== "empty"
  ) {
    return null;
  }
  return {
    state: rawState,
    botId: params.get("botId")?.trim() || null,
    threadId: params.get("threadId")?.trim() || null,
  };
}

function buildPreviewHeaderTaskSummary(
  state: PreviewHeaderState,
  botId: string,
): BotThreadTaskSummary | null {
  if (state === "empty") return null;
  const now = Date.now();
  const pastIso = new Date(now - 90 * 60_000).toISOString();
  const futureIso = new Date(now + (21 * 60 + 45) * 60_000).toISOString();
  if (state === "linked") {
    return {
      totalCount: 3,
      activeCount: 2,
      terminalCount: 1,
      allTasksTerminal: false,
      readyToArchive: false,
      cooldownBaseAt: null,
      cooldownHours: 24,
      autoArchiveAt: null,
      autoArchivePausedReason: null,
      directTasks: [
        {
          taskId: "tsk_hdr_linked_1",
          title: "Verify staging JWKS rotation",
          status: "in_progress",
          ownerBotId: botId,
          isDirect: true,
        },
        {
          taskId: "tsk_hdr_linked_2",
          title: "Check webhook retry latency",
          status: "waiting",
          ownerBotId: botId,
          isDirect: true,
        },
        {
          taskId: "tsk_hdr_linked_3",
          title: "Publish v2.4 release notes",
          status: "done",
          ownerBotId: botId,
          isDirect: true,
        },
      ],
    };
  }
  if (state === "archiving") {
    return {
      totalCount: 0,
      activeCount: 0,
      terminalCount: 0,
      allTasksTerminal: true,
      readyToArchive: true,
      cooldownBaseAt: pastIso,
      cooldownHours: 24,
      autoArchiveAt: futureIso,
      autoArchivePausedReason: null,
      directTasks: [],
    };
  }
  return {
    totalCount: 5,
    activeCount: 0,
    terminalCount: 5,
    allTasksTerminal: true,
    readyToArchive: true,
    cooldownBaseAt: pastIso,
    cooldownHours: 24,
    autoArchiveAt: futureIso,
    autoArchivePausedReason: null,
    directTasks: [
      {
        taskId: "tsk_hdr_both_1",
        title: "Verify Safari Pay replay suite",
        status: "done",
        ownerBotId: botId,
        isDirect: true,
      },
      {
        taskId: "tsk_hdr_both_2",
        title: "Reconcile settlement ledger",
        status: "done",
        ownerBotId: botId,
        isDirect: true,
      },
      {
        taskId: "tsk_hdr_both_3",
        title: "Rotate staging webhook secret",
        status: "done",
        ownerBotId: botId,
        isDirect: true,
      },
      {
        taskId: "tsk_hdr_both_4",
        title: "Confirm canary error budget",
        status: "done",
        ownerBotId: botId,
        isDirect: true,
      },
      {
        taskId: "tsk_hdr_both_5",
        title: "Post release sign-off digest",
        status: "done",
        ownerBotId: botId,
        isDirect: true,
      },
    ],
  };
}

function applyPreviewHeaderStateOverride(bots: BotRuntimeSummary[]): BotRuntimeSummary[] {
  const override = resolvePreviewHeaderState();
  if (!override) return bots;
  const targetBotId = override.botId ?? "release-conductor";
  return bots.map((summary) => {
    if (summary.bot.id !== targetBotId) return summary;
    const targetThreadId =
      override.threadId ??
      summary.threads.find((thr) => thr.isPrimary)?.threadId ??
      summary.threads[0]?.threadId ??
      null;
    if (!targetThreadId) return summary;
    const nextTaskSummary = buildPreviewHeaderTaskSummary(override.state, summary.bot.id);
    return {
      ...summary,
      threads: summary.threads.map((thr) =>
        thr.threadId === targetThreadId
          ? {
              ...thr,
              pinnedAt: null,
              taskSummary: nextTaskSummary,
            }
          : thr,
      ),
    };
  });
}

export function initShowcaseHostRegistry(): void {
  if (hostsInitialized && getTeamCollabHosts().length > 0) return;
  hostsInitialized = true;

  const win = getBrowserWindow();
  if (win?.localStorage) {
    win.localStorage.setItem("team-collab.default-member-id", "alice");
    win.localStorage.setItem(
      "@paseo:daemon-registry",
      JSON.stringify({
        hosts: [
          {
            serverId: "mac-studio-01",
            label: "mac-studio-01",
            connection: { type: "direct", host: "127.0.0.1", port: 6767 },
          },
          {
            serverId: "linux-runner-eu",
            label: "linux-runner-eu",
            connection: { type: "relay", url: "https://runner-eu.acme.example" },
          },
        ],
      }),
    );
  }

  for (const h of SHOWCASE_HOSTS) {
    const hostId = h.serverId;
    const snapshot = buildShowcaseSidebarSnapshot(hostId);
    const triage = buildShowcaseTriageSnapshot(hostId);
    const usage = buildShowcaseUsageOutput(hostId);
    const audit = buildShowcaseAuditOutput(hostId);
    let previewBots: BotRuntimeSummary[] = applyPreviewHeaderStateOverride(
      SHOWCASE_BOTS.filter((b) => b.hostId === hostId).map((b) => ({
        ...b,
        bot: { ...b.bot },
        threads: b.threads.map((thr) => ({ ...thr })),
      })),
    );
    const previewArchivedByBot = new Map<string, BotThreadSummary[]>(
      previewBots.map((b) => [
        b.bot.id,
        (buildShowcaseBotBrain(b.bot.id).archivedThreads ?? []).map((thr) => ({ ...thr })),
      ]),
    );
    const hostBotIds = new Set(previewBots.map((b) => b.bot.id));
    let previewPendingEvolutions = buildShowcasePendingEvolutions(hostId).items.map((item) => ({
      ...item,
    }));
    let previewEvolutionHistory = buildShowcaseEvolutionHistory(hostId).items.map((item) => ({
      ...item,
    }));
    let previewTasks: BotTaskRecord[] = SHOWCASE_BOT_TASKS.filter((t) =>
      hostBotIds.has(t.ownerBotId),
    ).map((t) => ({ ...t }));
    const previewExtraEventsByTask = new Map<string, BotTaskEvent[]>();
    const previewDecisionsByTask = new Map<string, BotTaskDecision[]>(
      Object.entries(SHOWCASE_BOT_TASK_DECISIONS).map(([taskId, items]) => [
        taskId,
        items.map((d) => ({
          ...d,
          options: [...d.options],
          precedentIds: [...d.precedentIds],
          ruleHits: [...d.ruleHits],
        })),
      ]),
    );
    const previewDailyOverridesByBot = new Map<string, number>();
    const syncPreviewTaskDecisionSummary = (taskId: string) => {
      const decisions = previewDecisionsByTask.get(taskId) ?? [];
      const summary = summarizeShowcaseTaskDecisions(decisions);
      previewTasks = previewTasks.map((t) =>
        t.taskId === taskId ? { ...t, autoDecisionSummary: summary } : t,
      );
    };
    const computePreviewTaskCounts = (botId?: string): BotTaskListCounts => {
      const scoped = botId ? previewTasks.filter((t) => t.ownerBotId === botId) : previewTasks;
      const outboundActive = previewTasks.filter((task) => {
        if (task.status === "done" || task.status === "cancelled") return false;
        if (botId) {
          return (
            (task.ownerBotId === botId && (task.executorKind ?? "self") !== "self") ||
            (task.requesterId === `bot:${botId}` && task.outboundGroupKind === "unattached_legacy")
          );
        }
        return (
          (task.executorKind ?? "self") !== "self" || task.outboundGroupKind === "unattached_legacy"
        );
      }).length;
      let active = 0;
      let pending = 0;
      let inProgress = 0;
      let waiting = 0;
      let blocked = 0;
      let done = 0;
      let cancelled = 0;
      let driftAlert = 0;
      let pendingConfirm = 0;
      let waitingPermission = 0;
      for (const task of scoped) {
        if (task.status === "pending") {
          pending += 1;
          active += 1;
        } else if (task.status === "in_progress") {
          inProgress += 1;
          active += 1;
        } else if (task.status === "waiting") {
          waiting += 1;
          active += 1;
        } else if (task.status === "blocked") {
          blocked += 1;
          active += 1;
        } else if (task.status === "done") {
          done += 1;
        } else if (task.status === "cancelled") {
          cancelled += 1;
        }
        if (task.driftState === "needs_review") driftAlert += 1;
        else if (task.driftState === "pending_confirm") pendingConfirm += 1;
        if (
          task.status !== "done" &&
          task.status !== "cancelled" &&
          task.executionSummary.links.some((l) => l.pendingPermissions > 0)
        ) {
          waitingPermission += 1;
        }
      }
      return {
        total: scoped.length,
        active,
        pending,
        inProgress,
        waiting,
        blocked,
        done,
        cancelled,
        driftAlert,
        pendingConfirm,
        waitingPermission,
        receivedActive: active,
        outboundActive,
      };
    };
    const isPreviewTerminalTaskStatus = (status: BotTaskRecord["status"]): boolean =>
      status === "done" || status === "cancelled";

    const buildPreviewThreadBriefFromSummary = (
      thr: BotThreadSummary,
      relation: "source" | "link" = "source",
    ): BotTaskThreadBrief => {
      let lifecycleState: BotTaskThreadBrief["lifecycleState"] = "active";
      if (thr.archivedAt) {
        lifecycleState = "archived";
      } else if (thr.taskSummary?.readyToArchive) {
        lifecycleState = "ready_to_archive";
      }
      return {
        threadId: thr.threadId,
        botId: thr.botId,
        title: thr.title,
        kind: resolveBotThreadKind(thr),
        isPrimary: Boolean(thr.isPrimary),
        pinned: Boolean(thr.pinnedAt),
        lifecycleState,
        archivedAt: thr.archivedAt ?? null,
        archivedReason: thr.archivedReason ?? null,
        autoArchiveAt: thr.taskSummary?.autoArchiveAt ?? null,
        relation,
      };
    };

    const resolvePreviewThreadBrief = (
      botId: string,
      threadId: string | null | undefined,
      relation: "source" | "link" = "source",
    ): BotTaskThreadBrief | null => {
      if (!threadId) return null;
      const bot = previewBots.find((b) => b.bot.id === botId);
      const activeHit = bot?.threads.find((t) => t.threadId === threadId);
      if (activeHit) return buildPreviewThreadBriefFromSummary(activeHit, relation);
      const archivedHit = (previewArchivedByBot.get(botId) ?? []).find(
        (t) => t.threadId === threadId,
      );
      if (archivedHit) return buildPreviewThreadBriefFromSummary(archivedHit, relation);
      for (const candidateBot of previewBots) {
        const hit = candidateBot.threads.find((t) => t.threadId === threadId);
        if (hit) return buildPreviewThreadBriefFromSummary(hit, relation);
      }
      for (const archivedList of previewArchivedByBot.values()) {
        const hit = archivedList.find((t) => t.threadId === threadId);
        if (hit) return buildPreviewThreadBriefFromSummary(hit, relation);
      }
      return null;
    };

    const computePreviewLinkedThreads = (task: BotTaskRecord): BotTaskThreadBrief[] => {
      const briefs: BotTaskThreadBrief[] = [];
      const seen = new Set<string>();
      if (task.sourceThreadId) {
        const source = resolvePreviewThreadBrief(task.ownerBotId, task.sourceThreadId, "source");
        if (source) {
          briefs.push(source);
          seen.add(source.threadId);
        }
      }
      for (const link of task.links) {
        if (link.kind !== "thread" || seen.has(link.targetId)) continue;
        const linked = resolvePreviewThreadBrief(
          link.targetBotId ?? task.ownerBotId,
          link.targetId,
          "link",
        );
        if (linked) {
          briefs.push(linked);
          seen.add(linked.threadId);
        }
      }
      return briefs;
    };

    const refreshPreviewThreadSummariesForBot = (botId: string) => {
      const bot = previewBots.find((b) => b.bot.id === botId);
      if (!bot) return;
      const cooldownHours = resolveEffectiveTaskAutoArchiveHours(
        bot.bot.guardrails,
        DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS,
      );
      const childrenByParent = new Map<string, BotTaskRecord[]>();
      for (const task of previewTasks) {
        if (!task.parentTaskId) continue;
        const list = childrenByParent.get(task.parentTaskId) ?? [];
        list.push(task);
        childrenByParent.set(task.parentTaskId, list);
      }

      const computeSummary = (thr: BotThreadSummary): BotThreadTaskSummary | null => {
        const directTasks: BotTaskRecord[] = [];
        const directIds = new Set<string>();
        for (const task of previewTasks) {
          const isDirect =
            task.sourceThreadId === thr.threadId ||
            task.links.some((l) => l.kind === "thread" && l.targetId === thr.threadId);
          if (isDirect && !directIds.has(task.taskId)) {
            directIds.add(task.taskId);
            directTasks.push(task);
          }
        }
        if (directTasks.length === 0) return null;

        const closure = new Map<string, BotTaskRecord>();
        const queue: Array<{ task: BotTaskRecord; depth: number }> = directTasks.map((task) => ({
          task,
          depth: 0,
        }));
        while (queue.length > 0) {
          const next = queue.shift()!;
          if (closure.has(next.task.taskId)) continue;
          closure.set(next.task.taskId, next.task);
          if (next.depth >= 6) continue;
          for (const child of childrenByParent.get(next.task.taskId) ?? []) {
            if (!closure.has(child.taskId)) {
              queue.push({ task: child, depth: next.depth + 1 });
            }
          }
        }

        let activeCount = 0;
        let terminalCount = 0;
        let lastTaskActivityAt: string | null = null;
        for (const task of closure.values()) {
          if (isPreviewTerminalTaskStatus(task.status)) {
            terminalCount += 1;
          } else {
            activeCount += 1;
          }
          lastTaskActivityAt = pickLaterIsoTimestamp(
            lastTaskActivityAt,
            pickLaterIsoTimestamp(task.completedAt, task.updatedAt),
          );
        }
        const totalCount = closure.size;
        const allTasksTerminal = totalCount > 0 && activeCount === 0;
        const isEligibleHuman =
          !thr.archivedAt &&
          resolveBotThreadKind(thr) === "human" &&
          !thr.isPrimary &&
          !thr.pinnedAt;
        const readyToArchive = isEligibleHuman && allTasksTerminal;
        const cooldownBaseAt = allTasksTerminal
          ? pickLaterIsoTimestamp(lastTaskActivityAt, thr.lastActivityAt)
          : null;
        const autoArchiveAt =
          readyToArchive && cooldownHours > 0
            ? computeThreadAutoArchiveAt(cooldownBaseAt, cooldownHours)
            : null;
        return {
          totalCount,
          activeCount,
          terminalCount,
          allTasksTerminal,
          readyToArchive,
          cooldownBaseAt,
          cooldownHours,
          autoArchiveAt,
          autoArchivePausedReason: null,
          directTasks: directTasks.slice(0, 8).map((task) => ({
            taskId: task.taskId,
            title: task.title,
            status: task.status,
            ownerBotId: task.ownerBotId,
            isDirect: task.sourceThreadId === thr.threadId,
          })),
        };
      };

      const nextActiveThreads = bot.threads.map((thr) => ({
        ...thr,
        taskSummary: computeSummary(thr),
      }));
      const nextArchivedThreads = (previewArchivedByBot.get(botId) ?? []).map((thr) => ({
        ...thr,
        taskSummary: computeSummary(thr),
      }));
      upsertPreviewBot({
        ...bot,
        threads: nextActiveThreads,
        activeThreadCount: nextActiveThreads.length,
      });
      previewArchivedByBot.set(botId, nextArchivedThreads);

      const touchedThreadIds = new Set<string>([
        ...nextActiveThreads.map((t) => t.threadId),
        ...nextArchivedThreads.map((t) => t.threadId),
      ]);
      previewTasks = previewTasks.map((task) => {
        const referencesBot =
          task.ownerBotId === botId ||
          Boolean(task.sourceThreadId && touchedThreadIds.has(task.sourceThreadId)) ||
          task.links.some((l) => l.kind === "thread" && touchedThreadIds.has(l.targetId));
        if (!referencesBot) return task;
        const linkedThreads = computePreviewLinkedThreads(task);
        const sourceThread = task.sourceThreadId
          ? resolvePreviewThreadBrief(task.ownerBotId, task.sourceThreadId, "source")
          : null;
        return {
          ...task,
          sourceThread,
          linkedThreads,
        };
      });
    };

    const reopenPreviewSoftArchivedThreadIfNeeded = (
      botId: string,
      threadId: string | null | undefined,
    ) => {
      if (!threadId) return;
      const archivedList = previewArchivedByBot.get(botId) ?? [];
      const target = archivedList.find((t) => t.threadId === threadId);
      if (!target || target.archivedReason === "paseo_archived") return;
      const bot = previewBots.find((b) => b.bot.id === botId);
      if (!bot) return;
      const nowIso = new Date().toISOString();
      const reopened: BotThreadSummary = {
        ...target,
        archivedAt: null,
        archivedReason: null,
        lastActivityAt: nowIso,
      };
      const nextActive = [reopened, ...bot.threads.filter((t) => t.threadId !== threadId)];
      previewArchivedByBot.set(
        botId,
        archivedList.filter((t) => t.threadId !== threadId),
      );
      upsertPreviewBot({
        ...bot,
        threads: nextActive,
        activeThreadCount: nextActive.length,
      });
    };

    const upsertPreviewBot = (summary: BotRuntimeSummary): BotRuntimeSummary => {
      const normalizedBot = {
        ...summary.bot,
        isPrimaryPersonalBot:
          summary.bot.scope === "team" ? false : Boolean(summary.bot.isPrimaryPersonalBot),
        allowedDelegateBotIds: sanitizeAllowedDelegateBotIds(
          summary.bot.allowedDelegateBotIds,
          summary.bot.id,
        ),
      };
      const nextSummary: BotRuntimeSummary = { ...summary, bot: normalizedBot };
      const ownerKey = normalizedBot.ownerMemberId.trim().toLowerCase();
      previewBots = previewBots.map((existing) => {
        if (existing.bot.id === normalizedBot.id) {
          return nextSummary;
        }
        if (
          normalizedBot.isPrimaryPersonalBot &&
          existing.bot.scope === "personal" &&
          existing.bot.ownerMemberId.trim().toLowerCase() === ownerKey &&
          existing.bot.isPrimaryPersonalBot
        ) {
          return {
            ...existing,
            bot: {
              ...existing.bot,
              isPrimaryPersonalBot: false,
            },
          };
        }
        return existing;
      });
      if (!previewBots.some((b) => b.bot.id === normalizedBot.id)) {
        previewBots = [...previewBots, nextSummary];
      }
      return nextSummary;
    };

    const reconcilePreviewPrimaryFromPrefs = (prefs: MemberSyncedPreferences) => {
      if (!prefs.primaryBotUpdatedAt) {
        return;
      }
      const memberKey = normalizeMemberPrefsKey(prefs.memberId);
      if (!memberKey) {
        return;
      }
      const parsed = parsePrimaryBotDockKey(prefs.primaryBotKey);
      previewBots = previewBots.map((summary) => {
        if (
          summary.bot.scope !== "personal" ||
          summary.bot.ownerMemberId.trim().toLowerCase() !== memberKey
        ) {
          return summary;
        }
        const shouldBePrimary = Boolean(
          parsed && parsed.hostId === hostId && parsed.botId === summary.bot.id,
        );
        if (Boolean(summary.bot.isPrimaryPersonalBot) === shouldBePrimary) {
          return summary;
        }
        return {
          ...summary,
          bot: {
            ...summary.bot,
            isPrimaryPersonalBot: shouldBePrimary,
          },
        };
      });
    };

    const entry: TeamCollabHostEntry = {
      hostId,
      latestSnapshot: snapshot,
      latestSnapshotActorKey: "alice",
      assignWorkspace: async (workspaceId, memberId) => ({
        workspaceId,
        owner: memberId
          ? {
              id: memberId,
              name: SHOWCASE_ROSTER_MEMBERS.find((m) => m.id === memberId)?.name ?? memberId,
              email: `${memberId}@acme.example`,
              kind: memberId === "system-bot" ? "bot" : "member",
              assignedAt: new Date().toISOString(),
            }
          : null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async (_workspaceIds, options) =>
        buildShowcaseSidebarSnapshot(hostId, options?.actorMemberId ?? "alice"),
      saveSavedViews: async (views) => ({ savedViews: [...views] }),
      saveMemberPrefs: async (prefs) => {
        const merged = savePreviewMemberPrefs(hostId, prefs);
        reconcilePreviewPrimaryFromPrefs(merged);
        return { prefs: merged };
      },
      fetchTriageSnapshot: async () => triage,
      markTriageRead: async (input) => ({
        readerKey: input.readerKey ?? "member:alice",
        agentId: input.agentId,
        action: input.action ?? "read",
        readAt: new Date().toISOString(),
        snoozeUntil: null,
        acknowledgedIssueKey: null,
        revision: "rev-2",
      }),
      fetchUsageLedger: async () => usage,
      exportUsageLedger: async () => ({
        format: "csv",
        filename: "usage.csv",
        content: "",
        rowCount: 0,
      }),
      lookupModelPricing: async (input) => {
        const all = [
          {
            providerId: "anthropic",
            providerName: "Anthropic",
            modelId: "claude-sonnet-4-5",
            name: "Claude Sonnet 4.5",
            inputPerMillionUsd: 3,
            outputPerMillionUsd: 15,
            cacheReadPerMillionUsd: 0.3,
            cacheWritePerMillionUsd: 3.75,
            reasoningPerMillionUsd: null,
            contextWindow: 200000,
            maxOutput: 16384,
          },
          {
            providerId: "openai",
            providerName: "OpenAI",
            modelId: "gpt-5.4",
            name: "GPT-5.4",
            inputPerMillionUsd: 2.5,
            outputPerMillionUsd: 10,
            cacheReadPerMillionUsd: 0.25,
            cacheWritePerMillionUsd: null,
            reasoningPerMillionUsd: null,
            contextWindow: 128000,
            maxOutput: 16384,
          },
          {
            providerId: "google",
            providerName: "Google",
            modelId: "gemini-2.5-pro",
            name: "Gemini 2.5 Pro",
            inputPerMillionUsd: 1.25,
            outputPerMillionUsd: 10,
            cacheReadPerMillionUsd: 0.31,
            cacheWritePerMillionUsd: null,
            reasoningPerMillionUsd: null,
            contextWindow: 1000000,
            maxOutput: 65536,
          },
        ];
        const q = (input?.query ?? "").trim().toLowerCase();
        const matches = q
          ? all.filter((m) => `${m.providerId}/${m.modelId} ${m.name}`.toLowerCase().includes(q))
          : all;
        return {
          enabled: true,
          endpointUrl: "https://models.dev/api.json",
          lastFetchedAt: new Date().toISOString(),
          totalModels: all.length,
          stale: false,
          lastError: null,
          matches,
          resolved: null,
        };
      },
      refreshModelPricing: async () => ({
        ok: true,
        totalModels: 3,
        lastFetchedAt: new Date().toISOString(),
        error: null,
      }),
      backfillUsageCost: async () => ({
        scannedTurns: 12,
        matchedTurns: 3,
        updatedTurns: 3,
        totalAddedCostUsd: 1.42,
      }),
      fetchAuditEvents: async () => audit,
      exportAuditEvents: async () => ({
        format: "csv",
        filename: "audit.csv",
        content: "",
        rowCount: 0,
      }),
      fetchHandoffDetail: async () => SHOWCASE_HANDOFF_DETAIL,
      createHandoff: async (input) => ({
        workspaceId: input.workspaceId,
        ok: true,
        event: SHOWCASE_HANDOFF_DETAIL.events[0],
        owner: SHOWCASE_HANDOFF_DETAIL.owner,
        pendingTeam: null,
        brief: SHOWCASE_HANDOFF_DETAIL.brief,
        gitConfigured: true,
        isWorktree: true,
        mirrorSynced: true,
        mirrorPath: ".paseo/HANDOFF.md",
        blockedByRunningAgents: [],
        conflict: null,
      }),
      claimHandoff: async (input) => ({
        workspaceId: input.workspaceId,
        claimed: true,
        event: SHOWCASE_HANDOFF_DETAIL.events[0],
        owner: SHOWCASE_HANDOFF_DETAIL.owner,
        pendingTeam: null,
        brief: SHOWCASE_HANDOFF_DETAIL.brief,
        gitConfigured: true,
        isWorktree: true,
        mirrorSynced: true,
        mirrorPath: ".paseo/HANDOFF.md",
        conflict: null,
      }),
      probeCrossHost: async () => buildShowcaseCrossHostProbe(hostId),
      getNamingStatus: async () => ({
        agentRenameChannel: "cli",
        cliAvailable: true,
        cliPathPreview: "/opt/homebrew/bin/paseo",
        sdkSupportsAgentTitle: false,
        daemonProviders: [
          { provider: "gemini", model: "gemini-4-hydrogen", thinkingOptionId: null },
        ],
        availableModels: [
          {
            provider: "gemini",
            providerLabel: "Gemini",
            model: "gemini-4-hydrogen",
            modelLabel: "Gemini 4 Hydrogen",
          },
          {
            provider: "codex",
            providerLabel: "Codex",
            model: "gpt-5.4",
            modelLabel: "GPT-5.4",
          },
        ],
        projects: SHOWCASE_PROJECTS.map((p) => ({
          id: p.id,
          displayName: p.displayName,
          rootPath: p.rootPath,
        })),
      }),
      previewNaming: async (input) => ({
        title: renderNamingTemplate(
          input.settingsDraft?.workspace.template ?? "[{owner}] {action}",
          {
            owner: input.ownerName ?? "Alice Chen",
            ownerId: input.ownerId ?? "alice",
            team: input.teamId ?? "fe",
            project: input.projectName ?? "storefront",
            branch: input.branch ?? "fix/oauth-timeout",
            issue: input.issueText ?? "#412",
            role: input.role ?? "architect",
            date: new Date().toISOString().slice(0, 10),
            action: "修复 OAuth 登录回调超时",
            module: "Auth",
            summary: "处理令牌刷新超时异常",
            type: "修复",
          },
          input.target,
        ),
        slots: { action: "修复 OAuth 登录回调超时", module: "Auth", type: "修复" },
        sourceKind: "llm",
        usedLlm: true,
        modelUsed: "gemini/gemini-4-hydrogen",
        durationMs: 420,
        degradedReason: null,
      }),
      applyWorkspaceNaming: async (input) => ({
        workspaceId: input.workspaceId,
        applied: true,
        skippedReason: null,
        title: "[Alice Chen] 修复 OAuth 登录回调超时",
        naming: null,
      }),
      applyAgentNaming: async (input) => ({
        agentId: input.agentId,
        applied: true,
        skippedReason: null,
        title: "[architect] 梳理规则命名模块",
        delivery: "cli",
        naming: null,
      }),
      lockWorkspaceNaming: async (input) => ({
        workspaceId: input.workspaceId,
        locked: input.locked,
        naming: null,
      }),
      batchNamingWorkspaces: async (input) => ({
        total: input.workspaceIds.length,
        succeededCount: input.workspaceIds.length,
        degradedCount: 0,
        skippedLockedCount: 0,
        skippedEmptyCount: 0,
        failedCount: 0,
        results: input.workspaceIds.map((workspaceId) => ({
          workspaceId,
          status: "named" as const,
          title: "[Alice Chen] 更新 Acme 结账流程",
          error: null,
        })),
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listBots: async () => ({
        hostId,
        bots: previewBots,
      }),
      getBotInbox: async () => {
        const hostBots = SHOWCASE_BOTS.filter((b) => b.hostId === hostId);
        const needsInput = hostBots.flatMap((summary) =>
          summary.threads
            .filter(
              (thr) =>
                !thr.archivedAt &&
                (thr.liveStatus === "waiting_permission" ||
                  thr.liveStatus === "needs_input" ||
                  thr.liveStatus === "error"),
            )
            .map((thr) => ({
              botId: summary.bot.id,
              botName: summary.bot.name,
              threadId: thr.threadId,
              threadTitle: thr.title,
              status: thr.liveStatus as "waiting_permission" | "needs_input" | "error",
              pendingPermissions: thr.pendingPermissions ?? 0,
              lastActivityAt: thr.lastActivityAt,
            })),
        );
        const pendingEvolution = hostBots.flatMap((summary) =>
          (summary.pendingEvolutionCount ?? 0) > 0
            ? [
                {
                  proposalId: `prop-${summary.bot.id}-1`,
                  botId: summary.bot.id,
                  botName: summary.bot.name,
                  target: "soul" as const,
                  skillId: null,
                  title: "Refine triage escalation checklist",
                  createdAt: new Date(Date.now() - 45 * 60_000).toISOString(),
                },
              ]
            : [],
        );
        const activities = hostBots.map((summary, idx) => ({
          id: `act-${summary.bot.id}-${idx}`,
          botId: summary.bot.id,
          botName: summary.bot.name,
          kind: (idx % 2 === 0 ? "delegation" : "schedule") as "delegation" | "schedule",
          status: "completed",
          summary: `${summary.bot.name} checked active Acme Corp workspaces`,
          ...(idx % 2 === 1
            ? {
                delivery: "primary_fallback" as const,
                fallbackReason: "Provider quota exceeded",
              }
            : {}),
          at: new Date(Date.now() - (idx + 1) * 18 * 60_000).toISOString(),
          threadId: summary.threads[0]?.threadId ?? null,
          triggerRunId: null,
        }));
        return {
          hostId,
          pendingEvolution,
          needsInput,
          activities,
        };
      },
      getBot: async (input) => {
        const found = previewBots.find((b) => b.bot.id === input.botId) ?? null;
        if (found) {
          return { found: true, summary: found };
        }
        const ccState = getCcPreviewTriageState();
        const ccTopo = buildShowcaseBotTopology(hostId, { density: "cc_v3", mode: "live" });
        const ccBotNode = ccTopo.bots.find((b) => b.botId === input.botId);
        if (!ccBotNode) {
          return { found: false, summary: null };
        }
        const activeThreads = buildCcPreviewBotThreads(ccTopo, input.botId, ccState);
        const baseTemplate = SHOWCASE_BOTS[0]!;
        return {
          found: true,
          summary: {
            ...baseTemplate,
            hostId,
            status: ccBotNode.status,
            unreadCount: 0,
            activeThreadCount: activeThreads.length,
            canEdit: true,
            threads: activeThreads,
            bot: {
              ...baseTemplate.bot,
              id: ccBotNode.botId,
              name: ccBotNode.name,
              shortName: ccBotNode.shortName ?? undefined,
              scope: ccBotNode.scope,
              ownerMemberId: ccBotNode.ownerMemberId ?? "acme-owner",
              teamSlug: ccBotNode.teamSlug ?? null,
              avatar: ccBotNode.avatar,
              primaryAgentId: ccBotNode.primaryAgentId,
            },
          },
        };
      },
      createBot: async (input) => {
        const botId = input.id ?? `custom-bot-${Date.now()}`;
        const scope = input.scope ?? "personal";
        const now = new Date().toISOString();
        const saved = upsertPreviewBot({
          ...SHOWCASE_BOTS[0]!,
          hostId,
          status: "idle",
          unreadCount: 0,
          activeThreadCount: 1,
          canEdit: true,
          threads: [],
          bot: {
            ...SHOWCASE_BOTS[0]!.bot,
            id: botId,
            name: input.name,
            ...(input.shortName ? { shortName: input.shortName } : {}),
            scope,
            ownerMemberId: input.actorMemberId,
            teamSlug: scope === "team" ? (input.teamSlug ?? null) : null,
            hidden:
              scope === "personal" && Boolean(input.isPrimaryPersonalBot)
                ? false
                : Boolean(input.hidden ?? false),
            isPrimaryPersonalBot:
              scope === "personal" ? Boolean(input.isPrimaryPersonalBot) : false,
            allowedDelegateBotIds: sanitizeAllowedDelegateBotIds(
              input.allowedDelegateBotIds,
              botId,
            ),
            ...(input.routingPolicy ? { routingPolicy: input.routingPolicy } : {}),
            quickActions: input.quickActions ?? [],
            createdAt: now,
            updatedAt: now,
          },
        });
        return { ok: true, summary: saved };
      },
      updateBot: async (input) => {
        const base = previewBots.find((b) => b.bot.id === input.botId) ?? SHOWCASE_BOTS[0]!;
        const nextScope = input.scope ?? base.bot.scope;
        let nextPrimary = false;
        if (nextScope === "personal") {
          nextPrimary =
            input.isPrimaryPersonalBot !== undefined
              ? Boolean(input.isPrimaryPersonalBot)
              : Boolean(base.bot.isPrimaryPersonalBot);
        }
        let nextHidden = false;
        if (!nextPrimary) {
          nextHidden =
            input.hidden !== undefined ? Boolean(input.hidden) : Boolean(base.bot.hidden);
        }
        const nextAllowed =
          input.allowedDelegateBotIds !== undefined
            ? sanitizeAllowedDelegateBotIds(input.allowedDelegateBotIds, base.bot.id)
            : sanitizeAllowedDelegateBotIds(base.bot.allowedDelegateBotIds, base.bot.id);
        let nextTeamSlug: string | null = null;
        if (nextScope === "team") {
          nextTeamSlug = input.teamSlug !== undefined ? input.teamSlug : base.bot.teamSlug;
        }
        const prevAutoArchiveHours = base.bot.guardrails.taskAutoArchiveHours ?? null;
        const nextGuardrails = input.guardrails
          ? { ...base.bot.guardrails, ...input.guardrails }
          : base.bot.guardrails;
        let nextRoutingPolicy = base.bot.routingPolicy;
        if (input.routingPolicy === null) {
          nextRoutingPolicy = undefined;
        } else if (input.routingPolicy !== undefined) {
          nextRoutingPolicy = input.routingPolicy;
        }
        let nextQuickActions = base.bot.quickActions ?? [];
        if (input.quickActions === null) {
          nextQuickActions = [];
        } else if (input.quickActions !== undefined) {
          nextQuickActions = input.quickActions;
        }
        const nextBot = {
          ...base.bot,
          name: input.name ?? base.bot.name,
          ...(input.officeRoom === null
            ? {}
            : { officeRoom: input.officeRoom ?? base.bot.officeRoom }),
          ...(input.roleLabel === null ? {} : { roleLabel: input.roleLabel ?? base.bot.roleLabel }),
          scope: nextScope,
          teamSlug: nextTeamSlug,
          guardrails: nextGuardrails,
          hidden: nextHidden,
          isPrimaryPersonalBot: nextPrimary,
          allowedDelegateBotIds: nextAllowed,
          ...(nextRoutingPolicy !== undefined ? { routingPolicy: nextRoutingPolicy } : {}),
          quickActions: nextQuickActions,
          updatedAt: new Date().toISOString(),
        };
        if (input.officeRoom === null) {
          delete nextBot.officeRoom;
        }
        if (input.roleLabel === null) {
          delete nextBot.roleLabel;
        }
        if (input.routingPolicy === null) {
          delete nextBot.routingPolicy;
        }
        const saved = upsertPreviewBot({
          ...base,
          bot: nextBot,
        });
        if ((nextGuardrails.taskAutoArchiveHours ?? null) !== prevAutoArchiveHours) {
          refreshPreviewThreadSummariesForBot(base.bot.id);
        }
        notifyTeamBotsChanged();
        return {
          ok: true,
          summary: previewBots.find((b) => b.bot.id === saved.bot.id) ?? saved,
        };
      },
      deleteBot: async (input) => {
        previewBots = previewBots.filter((b) => b.bot.id !== input.botId);
        return { ok: true, deleted: true, botId: input.botId };
      },
      ensurePrimaryBot: async (input) => {
        const actorKey = input.actorMemberId.trim().toLowerCase();
        if (input.claimBotId) {
          const target = previewBots.find((b) => b.bot.id === input.claimBotId);
          if (!target) {
            throw new Error(`Bot '${input.claimBotId}' not found`);
          }
          if (target.bot.scope !== "personal") {
            throw new Error("Only personal bots can be claimed as your primary personal bot");
          }
          const saved = upsertPreviewBot({
            ...target,
            bot: {
              ...target.bot,
              isPrimaryPersonalBot: true,
              hidden: false,
              updatedAt: new Date().toISOString(),
            },
          });
          return { ok: true, created: false, summary: saved };
        }
        const existingPrimary = previewBots.find(
          (b) =>
            b.bot.scope === "personal" &&
            b.bot.ownerMemberId.trim().toLowerCase() === actorKey &&
            b.bot.isPrimaryPersonalBot,
        );
        if (existingPrimary) {
          return { ok: true, created: false, summary: existingPrimary };
        }
        if (input.createIfMissing === false) {
          return { ok: true, created: false, summary: null };
        }
        const now = new Date().toISOString();
        const createdId = `${actorKey}-chief`;
        const saved = upsertPreviewBot({
          ...SHOWCASE_BOTS[0]!,
          hostId,
          status: "idle",
          unreadCount: 0,
          activeThreadCount: 1,
          canEdit: true,
          threads: [],
          bot: {
            ...SHOWCASE_BOTS[0]!.bot,
            id: createdId,
            name: "大秘书",
            shortName: "主Bot",
            templateId: "conductor",
            scope: "personal",
            ownerMemberId: input.actorMemberId,
            teamSlug: null,
            isPrimaryPersonalBot: true,
            hidden: false,
            allowedDelegateBotIds: [],
            createdAt: now,
            updatedAt: now,
          },
        });
        return { ok: true, created: true, summary: saved };
      },
      readBotBrain: async (input) => {
        const base = buildShowcaseBotBrain(input.botId);
        const liveSummary = previewBots.find((b) => b.bot.id === input.botId);
        if (!liveSummary) {
          return base;
        }
        return {
          ...base,
          bot: liveSummary.bot,
          threads: liveSummary.threads,
          archivedThreads: previewArchivedByBot.get(input.botId) ?? base.archivedThreads ?? [],
        };
      },
      saveBotBrain: async (input) => {
        const brain = buildShowcaseBotBrain(input.botId);
        return {
          ok: true,
          bot: brain.bot,
          coreMemoryBytes: brain.coreMemoryBytes,
          memoryDocs: brain.memoryDocs,
        };
      },
      searchBotMemory: async () => ({ hits: [] }),
      deleteBotMemory: async () => ({ ok: true, deleted: true, memoryDocs: [] }),
      uploadBotAvatar: async (input) => ({
        ok: true,
        avatarDataUri: input.dataUri,
        summary: SHOWCASE_BOTS.find((b) => b.bot.id === input.botId) ?? SHOWCASE_BOTS[0]!,
      }),
      createBotThread: async (input) => ({
        ok: true,
        thread: {
          threadId: "thr-preview-new",
          botId: input.botId,
          agentId: "ag-bot-preview",
          title: input.title ?? "Topic",
          isPrimary: false,
          createdByMemberId: input.actorMemberId,
          createdAt: new Date().toISOString(),
          lastActivityAt: new Date().toISOString(),
        },
      }),
      sendBotMessage: async (input) => ({
        ok: true,
        threadId: input.threadId ?? "thr-conductor-main",
        agentId: "ag-bot-conductor",
      }),
      markBotRead: async (input) => {
        const base = SHOWCASE_BOTS.find((b) => b.bot.id === input.botId) ?? SHOWCASE_BOTS[0]!;
        const clearedThreads = base.threads.map((thr) => {
          if (input.threadId && thr.threadId !== input.threadId) {
            return thr;
          }
          const nextLiveStatus =
            thr.liveStatus === "unread" || thr.liveStatus === "needs_input"
              ? ("idle" as const)
              : thr.liveStatus;
          return {
            ...thr,
            unread: false,
            liveStatus: nextLiveStatus,
          };
        });
        return {
          ok: true,
          summary: {
            ...base,
            status:
              base.status === "unread" || base.status === "needs_input"
                ? ("idle" as const)
                : base.status,
            unreadCount: 0,
            needsInputCount: 0,
            unreadThreadCount: 0,
            threads: clearedThreads,
          },
        };
      },
      getAgentBots: async (input) => ({
        hostId,
        agentId: input.agentId,
        attachedBotIds: SHOWCASE_BOTS[0] ? [SHOWCASE_BOTS[0].bot.id] : [],
        attachedBotRoles: SHOWCASE_BOTS[0]
          ? {
              [SHOWCASE_BOTS[0].bot.id]:
                SHOWCASE_BOTS[0].bot.defaultAttachmentRole ?? "collaborator",
            }
          : {},
        attachedBots: SHOWCASE_BOTS[0] ? [SHOWCASE_BOTS[0]] : [],
        availableBots: SHOWCASE_BOTS.filter((b) => b.hostId === hostId),
        delegations: [],
        ownerClaimed: true,
        pendingReload: false,
      }),
      setAgentBots: async (input) => ({
        ok: true,
        hostId,
        agentId: input.agentId ?? "ag-preview",
        attachedBotIds: input.botIds,
        attachedBotRoles: input.botRoles ?? {},
        attachedBots: SHOWCASE_BOTS.filter((b) => input.botIds.includes(b.bot.id)),
        reloadStatus: "live" as const,
      }),
      listMcpRegistry: async () => ({
        templates: SHOWCASE_BOT_MCP_TEMPLATES,
        configuredSecretKeys: ["mcp:mem0:Authorization"],
      }),
      upsertMcpTemplate: async () => ({
        ok: true,
        templates: SHOWCASE_BOT_MCP_TEMPLATES,
        configuredSecretKeys: ["mcp:mem0:Authorization"],
      }),
      removeMcpTemplate: async () => ({
        ok: true,
        removed: true,
        templates: SHOWCASE_BOT_MCP_TEMPLATES,
        configuredSecretKeys: ["mcp:mem0:Authorization"],
      }),
      testMcpTemplate: async (input) => ({
        ok: true,
        transport: "http",
        statusCode: 200,
        latencyMs: 42,
        serverName: `${input.templateId} (Preview)`,
        protocolVersion: "2025-03-26",
        toolCount: 4,
        toolNames: ["memory_search", "memory_write", "list_ops_traces", "get_trace_diagnosis"],
        error: null,
      }),
      saveBotSkill: async () => ({ ok: true, skills: SHOWCASE_BOT_SKILLS }),
      deleteBotSkill: async () => ({ ok: true, deleted: true, skills: SHOWCASE_BOT_SKILLS }),
      readBotSkillFile: async (input) => {
        const builtinHit = SHOWCASE_BUILTIN_SKILLS_STATUS.find((s) => s.id === input.skillId);
        if (builtinHit) {
          return {
            found: true,
            skillId: input.skillId,
            relPath: input.relPath ?? "SKILL.md",
            source: "builtin" as const,
            content: `---\nname: ${builtinHit.name}\ndescription: ${builtinHit.description}\n---\n\n# ${builtinHit.name}\n\n- Built-in baseline preview (${builtinHit.version}).\n- Install to ~/.agents/skills via the Install / Update button.`,
            referenceFiles: [],
            scriptFiles: [],
          };
        }
        if (input.skillId === "release-gate") {
          return {
            found: true,
            skillId: input.skillId,
            relPath: input.relPath ?? "SKILL.md",
            source: "private" as const,
            content:
              "---\nname: Release Gatekeeper\ndescription: Checks CI status, changelog entries, and pack:check before tagging.\n---\n\n# Release Gatekeeper\n\n- Confirm CI checks pass on release branch.\n- Verify CHANGELOG entry matches package version.\n- Run npm run pack:check before tagging.",
            referenceFiles: [],
            scriptFiles: [],
          };
        }
        return {
          found: true,
          skillId: input.skillId,
          relPath: input.relPath ?? "SKILL.md",
          source: "private" as const,
          content:
            input.relPath && input.relPath !== "SKILL.md"
              ? "# Checklist\n- Verify release notes\n- Confirm QA signoff"
              : "---\nname: Shift Handoff Summary\nwhen_to_use: Shift changes\n---\nCompile blocked PRs.",
          referenceFiles: ["references/checklist.md"],
          scriptFiles: ["scripts/verify-handoff.sh"],
        };
      },
      getBuiltinSkillsStatus: async () => ({
        targetDir: "~/.agents/skills",
        defaultTargetDir: "~/.agents/skills",
        canInstall: true,
        skills: SHOWCASE_BUILTIN_SKILLS_STATUS,
      }),
      installBuiltinSkills: async () => ({
        ok: true,
        targetDir: "~/.agents/skills",
        installed: ["team-collab-memory-knowledge"],
        updated: ["team-collab-tasks"],
        unchanged: ["team-collab-delegation"],
        skipped: [{ id: "team-collab-setup", reason: "overridden_by_custom_skill" }],
        skills: SHOWCASE_BUILTIN_SKILLS_STATUS.map((s) =>
          s.installStatus === "not_installed" || s.installStatus === "updatable"
            ? {
                ...s,
                installStatus: "installed" as const,
                installedSha256: s.sha256,
                installedVersion: s.version,
              }
            : s,
        ),
      }),
      saveBotSkillFile: async () => ({ ok: true, skills: SHOWCASE_BOT_SKILLS }),
      deleteBotSkillFile: async () => ({ ok: true, deleted: true, skills: SHOWCASE_BOT_SKILLS }),
      getBotProfile: async (input) => ({
        scope: input.scope,
        targetId: input.targetId,
        markdown:
          input.scope === "member"
            ? "# Member Profile\n- Stack: TypeScript, React Native"
            : "# Team Profile\n- @alice: Auth\n- @bob: Payments",
        updatedAt: new Date().toISOString(),
        canEdit: true,
      }),
      saveBotProfile: async (input) => ({
        ok: true,
        scope: input.scope,
        targetId: input.targetId,
        markdown: input.markdown,
        updatedAt: new Date().toISOString(),
      }),
      readBotKnowledge: async (input) => {
        const hit = SHOWCASE_BOT_KNOWLEDGE_DOCS.find(
          (d) =>
            d.scope === input.scope &&
            d.relPath === input.relPath &&
            (!input.scopeId ||
              d.scope === "bot" ||
              ("scopeId" in d && d.scopeId === input.scopeId)),
        );
        return {
          found: Boolean(hit),
          scope: input.scope,
          scopeId: input.scope === "host" ? null : (input.scopeId ?? null),
          relPath: input.relPath,
          title: hit?.title ?? input.relPath,
          whenToUse: hit?.whenToUse ?? "",
          content: hit ? `# ${hit.title}\n\n${hit.snippet ?? ""}` : "",
          updatedAt: hit?.updatedAt ?? null,
        };
      },
      readBotProgressReport: async (input) => ({
        found: true,
        markdown: SHOWCASE_PROGRESS_REPORT_MARKDOWN,
        updatedAt: SHOWCASE_PROGRESS_REPORT_CARD_DATA.generatedAt,
        fileName: input.fileName || SHOWCASE_PROGRESS_REPORT_CARD_DATA.fileName,
        localPath: `/Users/dev/.paseo/plugin-data/team-collab/bots/${input.botId}/reports/${input.fileName || SHOWCASE_PROGRESS_REPORT_CARD_DATA.fileName}`,
      }),
      saveBotKnowledge: async (input) => ({
        ok: true,
        doc: {
          scope: input.scope,
          ...(input.scope !== "host" && input.scopeId ? { scopeId: input.scopeId } : {}),
          relPath: input.relPath,
          title: input.relPath,
          whenToUse: "",
          bytes: input.content.length,
          updatedAt: new Date().toISOString(),
          canEdit: true,
        },
        knowledgeDocs: SHOWCASE_BOT_KNOWLEDGE_DOCS,
      }),
      deleteBotKnowledge: async () => ({
        ok: true,
        deleted: true,
        knowledgeDocs: SHOWCASE_BOT_KNOWLEDGE_DOCS,
      }),
      moveBotKnowledge: async (input) => ({
        ok: true,
        overwritten: input.overwrite === true,
        doc: {
          scope: input.toScope,
          ...(input.toScope !== "host" && input.toScopeId ? { scopeId: input.toScopeId } : {}),
          relPath: input.toRelPath ?? input.fromRelPath,
          title: input.toRelPath ?? input.fromRelPath,
          whenToUse: "",
          bytes: 0,
          updatedAt: new Date().toISOString(),
          canEdit: true,
        },
        knowledgeDocs: SHOWCASE_BOT_KNOWLEDGE_DOCS,
      }),
      foldBotMemory: async (input) => {
        const brain = buildShowcaseBotBrain(input.botId);
        return {
          ok: true,
          foldedFiles: ["memory/daily/2026-12-16.md"],
          appendedLines: 1,
          coreMemoryBytes: brain.coreMemoryBytes,
          coreMemoryMarkdown: brain.coreMemoryMarkdown,
          memoryDocs: brain.memoryDocs,
        };
      },
      triggerBotRun: async (input) => ({
        ok: true,
        run: {
          runId: "run_preview_manual",
          botId: input.botId,
          source: "manual",
          triggerId: input.scheduleId ?? "manual",
          status: "queued",
          summary: "Preview run queued",
          createdAt: new Date().toISOString(),
        },
      }),
      toggleBotSchedule: async (input) => ({
        ok: true,
        botId: input.botId,
        scheduleId: input.scheduleId,
        enabled: input.enabled,
        updatedAt: new Date().toISOString(),
        note: "in_flight_not_interrupted" as const,
      }),
      rerunBotSchedule: async (input) => {
        const now = Date.now();
        const ccTopo = buildShowcaseBotTopology(hostId, {
          density: "cc_v3",
          mode: "triggers",
        });
        const matchedTrigger = ccTopo.triggers.find(
          (tr) => tr.botId === input.botId && tr.lastRunId === input.triggerRunId,
        );
        const derivedScheduleId =
          matchedTrigger?.triggerId ??
          `sch_preview_${input.triggerRunId.replace(/[^a-z0-9._-]/gi, "_").slice(0, 32)}`;
        return {
          ok: true,
          botId: input.botId,
          scheduleId: derivedScheduleId,
          sourceTriggerRunId: input.triggerRunId,
          run: {
            runId: `run_preview_rerun_${now.toString(36)}`,
            botId: input.botId,
            source: "schedule",
            triggerId: derivedScheduleId,
            status: "queued",
            summary: "Preview schedule rerun queued",
            createdAt: new Date(now).toISOString(),
          },
          cooldownUntil: new Date(now + 30_000).toISOString(),
          replayed: false,
        };
      },
      cancelWorkspaceAgent: async (input) => {
        if (
          input.workspaceId === "ws-cc-06" ||
          input.workspaceId === "ws-cc-10" ||
          input.workspaceId === "ws-cc-08"
        ) {
          return {
            ok: false,
            workspaceId: input.workspaceId,
            agentId: input.agentId,
            serverId:
              input.serverId ??
              (input.workspaceId === "ws-cc-08" ? "build-node-01" : "build-node-02"),
            cancelledTurnId: "",
            replayed: false,
            code: "host_offline" as const,
            message:
              input.workspaceId === "ws-cc-08"
                ? "Target host is offline (error)."
                : "Target host is offline (offline).",
          };
        }
        if (input.workspaceId === "ws-cc-04") {
          return {
            ok: false,
            workspaceId: input.workspaceId,
            agentId: input.agentId,
            serverId: input.serverId ?? "mac-studio-01",
            cancelledTurnId: "",
            replayed: false,
            code: "internal_bot_protected" as const,
            message: "Refused: cannot interrupt an internal managed Team Bot.",
          };
        }
        if (input.workspaceId === "ws-cc-07") {
          return {
            ok: false,
            workspaceId: input.workspaceId,
            agentId: input.agentId,
            serverId: input.serverId ?? "mac-studio-01",
            cancelledTurnId: "",
            replayed: false,
            code: "permission_denied" as const,
            message: "Member does not have edit permission for this workspace.",
          };
        }
        if (
          (input.workspaceId === "ws-cc-02" || input.workspaceId === "ws-cc-05") &&
          !input.confirmDirty
        ) {
          return {
            ok: false,
            workspaceId: input.workspaceId,
            agentId: input.agentId,
            serverId: input.serverId ?? "mac-studio-01",
            cancelledTurnId: "",
            replayed: false,
            code: "dirty_confirmation_required" as const,
            message: "Workspace has uncommitted changes. Explicit confirmation is required.",
            isDirty: true,
            dirtyUnknown: false,
            dirtyFileCount: 3,
            dirtyFiles: ["src/checkout/retry.ts", "src/checkout/state.ts", "tests/retry.test.ts"],
            dirtyReason: null,
            currentTurnId: input.expectedTurnId,
          };
        }
        if (input.workspaceId === "ws-cc-01" && !input.confirmDirty) {
          return {
            ok: false,
            workspaceId: input.workspaceId,
            agentId: input.agentId,
            serverId: input.serverId ?? "mac-studio-01",
            cancelledTurnId: "",
            replayed: false,
            code: "dirty_confirmation_required" as const,
            message:
              "Unable to verify working tree cleanliness. Explicit confirmation is required.",
            isDirty: null,
            dirtyUnknown: true,
            dirtyFileCount: null,
            dirtyFiles: [],
            dirtyReason: "probe_timeout_or_unavailable",
            currentTurnId: input.expectedTurnId,
          };
        }
        const g = globalThis as { __ccPreviewCancelledAgents?: Set<string> };
        if (!g.__ccPreviewCancelledAgents) {
          g.__ccPreviewCancelledAgents = new Set<string>();
        }
        const cancelKey = `${input.workspaceId}\0${input.agentId}`;
        const alreadyCancelled = g.__ccPreviewCancelledAgents.has(cancelKey);
        g.__ccPreviewCancelledAgents.add(cancelKey);
        return {
          ok: true,
          workspaceId: input.workspaceId,
          agentId: input.agentId,
          serverId: input.serverId ?? hostId,
          cancelledTurnId: input.expectedTurnId,
          replayed: alreadyCancelled,
          code: "ok" as const,
          message: null,
          isDirty: input.workspaceId === "ws-cc-02" || input.workspaceId === "ws-cc-05",
          dirtyUnknown: input.workspaceId === "ws-cc-01",
          dirtyFileCount:
            input.workspaceId === "ws-cc-02" || input.workspaceId === "ws-cc-05" ? 3 : 0,
          dirtyFiles: [],
          dirtyReason: null,
          currentTurnId: input.expectedTurnId,
        };
      },
      resetBotGuardrail: async (input) => {
        const brain = buildShowcaseBotBrain(input.botId);
        return {
          ok: true,
          summary: SHOWCASE_BOTS.find((b) => b.bot.id === input.botId) ?? SHOWCASE_BOTS[0]!,
          guardrailStatus: brain.guardrailStatus!,
        };
      },
      testBotWebhook: async () => ({ ok: true, statusCode: 200, error: null }),
      updateBotThread: async (input) => {
        const nowIso = new Date().toISOString();
        const liveBot = previewBots.find((b) => b.bot.id === input.botId) ?? null;
        if (!liveBot && resolvePreviewBotGraphDensity() === "cc_v3") {
          const ccState = getCcPreviewTriageState();
          const ccTopo = buildShowcaseBotTopology(hostId, { density: "cc_v3", mode: "live" });
          const current = buildCcPreviewBotThreads(ccTopo, input.botId, ccState);
          const target = current.find((t) => t.threadId === input.threadId);
          if (!target) {
            throw new Error(`Thread '${input.threadId}' not found on bot '${input.botId}'`);
          }
          if (input.pinned === true) {
            ccState.pinnedById.set(input.threadId, nowIso);
          } else if (input.pinned === false) {
            ccState.pinnedById.set(input.threadId, null);
          }
          if (input.archived === true) {
            ccState.archivedIds.add(input.threadId);
          } else if (input.archived === false) {
            ccState.archivedIds.delete(input.threadId);
          }
          const nextActive = buildCcPreviewBotThreads(ccTopo, input.botId, ccState);
          let nextPinnedAt: string | null | undefined = target.pinnedAt;
          if (input.pinned === true) {
            nextPinnedAt = nowIso;
          } else if (input.pinned === false) {
            nextPinnedAt = null;
          }
          const updatedThread: BotThreadSummary = {
            ...target,
            pinnedAt: nextPinnedAt,
            archivedAt: input.archived === true ? nowIso : null,
          };
          notifyBotTasksChanged();
          return {
            ok: true,
            thread: nextActive.find((t) => t.threadId === input.threadId) ?? updatedThread,
            activeThreads: nextActive,
            archivedThreads: input.archived === true ? [updatedThread] : [],
          };
        }
        const baseBrain = buildShowcaseBotBrain(input.botId);
        let activeList: BotThreadSummary[] = liveBot
          ? liveBot.threads.map((t) => ({ ...t }))
          : baseBrain.threads.map((t) => ({ ...t }));
        let archivedList: BotThreadSummary[] = (
          previewArchivedByBot.get(input.botId) ??
          baseBrain.archivedThreads ??
          []
        ).map((t) => ({ ...t }));

        const existingTarget =
          activeList.find((t) => t.threadId === input.threadId) ??
          archivedList.find((t) => t.threadId === input.threadId) ??
          activeList[0];
        if (!existingTarget) {
          throw new Error(`Thread '${input.threadId}' not found on bot '${input.botId}'`);
        }

        if (input.setPrimary === true) {
          if (input.archived === true || existingTarget.archivedAt) {
            throw new Error("Cannot set an archived thread as primary");
          }
          if (resolveBotThreadKind(existingTarget) !== "human") {
            throw new Error("Only active human threads can be set as primary");
          }
        }

        let updated: BotThreadSummary = {
          ...existingTarget,
          ...(input.title !== undefined
            ? { title: input.title, titleSource: "user" as const }
            : {}),
          ...(input.pinned !== undefined ? { pinnedAt: input.pinned ? nowIso : null } : {}),
        };

        let nextPrimaryAgentId = liveBot?.bot.primaryAgentId ?? baseBrain.bot.primaryAgentId;

        if (input.setPrimary === true) {
          updated = { ...updated, isPrimary: true };
          activeList = activeList.map((t) =>
            t.threadId === updated.threadId ? updated : { ...t, isPrimary: false },
          );
          nextPrimaryAgentId = updated.agentId;
        } else if (input.archived === true && !updated.archivedAt) {
          const wasPrimary = updated.isPrimary || nextPrimaryAgentId === updated.agentId;
          updated = {
            ...updated,
            archivedAt: nowIso,
            archivedReason: "user",
            isPrimary: false,
          };
          activeList = activeList.filter((t) => t.threadId !== updated.threadId);
          archivedList = [updated, ...archivedList.filter((t) => t.threadId !== updated.threadId)];
          if (wasPrimary) {
            const fallback = [...activeList]
              .filter((t) => resolveBotThreadKind(t) === "human")
              .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))[0];
            if (fallback) {
              activeList = activeList.map((t) =>
                t.threadId === fallback.threadId ? { ...t, isPrimary: true } : t,
              );
              nextPrimaryAgentId = fallback.agentId;
            } else {
              nextPrimaryAgentId = null;
            }
          }
        } else if (input.archived === false && updated.archivedAt) {
          const hasPrimary = activeList.some((t) => t.isPrimary);
          const promoteRestored = !hasPrimary && resolveBotThreadKind(updated) === "human";
          updated = {
            ...updated,
            archivedAt: null,
            archivedReason: null,
            isPrimary: promoteRestored,
          };
          archivedList = archivedList.filter((t) => t.threadId !== updated.threadId);
          activeList = [updated, ...activeList];
          if (promoteRestored) {
            nextPrimaryAgentId = updated.agentId;
          }
        } else if (!updated.archivedAt) {
          activeList = activeList.map((t) => (t.threadId === updated.threadId ? updated : t));
        } else {
          archivedList = archivedList.map((t) => (t.threadId === updated.threadId ? updated : t));
        }

        if (liveBot) {
          upsertPreviewBot({
            ...liveBot,
            bot: {
              ...liveBot.bot,
              primaryAgentId: nextPrimaryAgentId,
              updatedAt: nowIso,
            },
            threads: activeList,
            activeThreadCount: activeList.length,
          });
          previewArchivedByBot.set(input.botId, archivedList);
          refreshPreviewThreadSummariesForBot(input.botId);
        }

        const refreshedBot = previewBots.find((b) => b.bot.id === input.botId);
        const refreshedActive = refreshedBot?.threads ?? activeList;
        const refreshedArchived = previewArchivedByBot.get(input.botId) ?? archivedList;
        const refreshedThread =
          refreshedActive.find((t) => t.threadId === updated.threadId) ??
          refreshedArchived.find((t) => t.threadId === updated.threadId) ??
          updated;

        return {
          ok: true,
          thread: refreshedThread,
          activeThreads: refreshedActive,
          archivedThreads: refreshedArchived,
        };
      },
      batchArchiveBotThreads: async (input) => {
        if (
          !previewBots.some((b) => b.bot.id === input.botId) &&
          resolvePreviewBotGraphDensity() === "cc_v3"
        ) {
          const ccState = getCcPreviewTriageState();
          const ccTopo = buildShowcaseBotTopology(hostId, { density: "cc_v3", mode: "live" });
          const current = buildCcPreviewBotThreads(ccTopo, input.botId, ccState);
          const targetIds =
            input.mode.kind === "ids"
              ? input.mode.threadIds
              : current
                  .filter(
                    (t) =>
                      !t.isPrimary && t.kind === "delegation" && Boolean(t.delegationSettledAt),
                  )
                  .map((t) => t.threadId);
          const archivedThreadIds: string[] = [];
          const failed: Array<{ threadId: string; error: string }> = [];
          const nowIso = new Date().toISOString();
          targetIds.forEach((id) => {
            const thr = current.find((t) => t.threadId === id);
            if (!thr) {
              failed.push({ threadId: id, error: "Thread not found" });
            } else if (thr.isPrimary) {
              failed.push({ threadId: id, error: "Cannot batch-archive the primary thread" });
            } else {
              ccState.archivedIds.add(id);
              archivedThreadIds.push(id);
            }
          });
          notifyBotTasksChanged();
          const nextActive = buildCcPreviewBotThreads(ccTopo, input.botId, ccState);
          return {
            ok: failed.length === 0,
            archivedThreadIds,
            failed,
            activeThreads: nextActive,
            archivedThreads: current
              .filter((t) => archivedThreadIds.includes(t.threadId))
              .map((t) => ({ ...t, archivedAt: nowIso, archivedReason: "user" as const })),
          };
        }
        const brain = buildShowcaseBotBrain(input.botId);
        const nowIso = new Date().toISOString();
        const targetIds =
          input.mode.kind === "ids"
            ? input.mode.threadIds
            : brain.threads
                .filter(
                  (t) => !t.isPrimary && t.kind === "delegation" && Boolean(t.delegationSettledAt),
                )
                .map((t) => t.threadId);
        const archivedThreadIds: string[] = [];
        const failed: Array<{ threadId: string; error: string }> = [];
        const archivedSet = new Set<string>();
        for (const id of targetIds) {
          const thr = brain.threads.find((t) => t.threadId === id);
          if (!thr) {
            failed.push({ threadId: id, error: "Thread not found" });
          } else if (thr.isPrimary) {
            failed.push({ threadId: id, error: "Cannot batch-archive the primary thread" });
          } else {
            archivedThreadIds.push(id);
            archivedSet.add(id);
          }
        }
        return {
          ok: failed.length === 0,
          archivedThreadIds,
          failed,
          activeThreads: brain.threads.filter((t) => !archivedSet.has(t.threadId)),
          archivedThreads: [
            ...brain.threads
              .filter((t) => archivedSet.has(t.threadId))
              .map((t) => ({ ...t, archivedAt: nowIso, archivedReason: "user" as const })),
            ...(brain.archivedThreads ?? []),
          ],
        };
      },
      listProviders: async () => [...PREVIEW_PROVIDER_CATALOG],
      refreshProviders: async () => [...PREVIEW_PROVIDER_CATALOG],
      listProviderModels: async (provider) => {
        if (provider === "pi") {
          return [...PREVIEW_ON_DEMAND_PI_MODELS];
        }
        const found = PREVIEW_PROVIDER_CATALOG.find((entry) => entry.provider === provider);
        return [...(found?.modelOptions ?? [])];
      },
      listBotTasks: async (input) => {
        const botId = input?.botId;
        const direction: BotTaskListDirection = input?.direction ?? "received";
        const received = botId ? previewTasks.filter((t) => t.ownerBotId === botId) : previewTasks;
        const outbound = previewTasks.filter((t) =>
          botId
            ? (t.ownerBotId === botId && (t.executorKind ?? "self") !== "self") ||
              (t.requesterId === `bot:${botId}` && t.outboundGroupKind === "unattached_legacy")
            : (t.executorKind ?? "self") !== "self" || t.outboundGroupKind === "unattached_legacy",
        );
        let items: BotTaskRecord[];
        if (direction === "outbound") {
          items = [...outbound];
        } else if (direction === "all") {
          const seen = new Set<string>();
          items = [];
          for (const task of [...received, ...outbound]) {
            if (seen.has(task.taskId)) continue;
            seen.add(task.taskId);
            items.push(task);
          }
        } else {
          items = [...received];
        }
        if (input?.rootTaskId) {
          items = items.filter((t) => t.rootTaskId === input.rootTaskId);
        }
        if (input?.sourceThreadId) {
          items = items.filter((t) => t.sourceThreadId === input.sourceThreadId);
        }
        if (
          input?.onlyDriftAlert ||
          (input?.driftStates?.length ?? 0) > 0 ||
          input?.includeWaitingPermission
        ) {
          const allowed = new Set<string>(
            input?.onlyDriftAlert ? ["needs_review"] : (input?.driftStates ?? []),
          );
          items = items.filter((t) => {
            const matchDrift = allowed.has(t.driftState);
            const matchPerm =
              input?.includeWaitingPermission === true &&
              t.status !== "done" &&
              t.status !== "cancelled" &&
              t.executionSummary.links.some((l) => l.pendingPermissions > 0);
            return matchDrift || matchPerm;
          });
        } else if (input?.statuses && input.statuses.length > 0) {
          const allowed = new Set(input.statuses);
          items = items.filter((t) => allowed.has(t.status));
        } else if (!input?.includeClosed) {
          items = items.filter((t) => t.status !== "done" && t.status !== "cancelled");
        }
        if (input?.search?.trim()) {
          const q = input.search.trim().toLowerCase();
          items = items.filter(
            (t) =>
              t.title.toLowerCase().includes(q) ||
              t.taskId.toLowerCase().includes(q) ||
              t.summary.toLowerCase().includes(q),
          );
        }
        const limit = input?.limit ?? 50;
        const legacyUnlinkedDelegations =
          direction === "outbound" || direction === "all"
            ? SHOWCASE_LEGACY_UNLINKED_DELEGATIONS.filter(
                (run) =>
                  hostBotIds.has(run.callerBotId ?? "") && (!botId || run.callerBotId === botId),
              )
            : [];
        return {
          hostId,
          tasks: items.slice(0, limit),
          counts: computePreviewTaskCounts(botId),
          ...(direction === "outbound" || direction === "all" ? { legacyUnlinkedDelegations } : {}),
          nextCursor: null,
        };
      },
      getBotTask: async (input) => {
        const found = previewTasks.find((t) => t.taskId === input.taskId) ?? null;
        if (!found && resolvePreviewBotGraphDensity() === "cc_v3") {
          const ccState = getCcPreviewTriageState();
          const ccTopo = buildShowcaseBotTopology(hostId, { density: "cc_v3", mode: "live" });
          const ccTask = (ccTopo.tasks ?? []).find((t) => t.taskId === input.taskId);
          if (ccTask) {
            let delId: string | null = null;
            if (ccTask.taskId === "tsk_cc_01_sub_ops") {
              delId = "del_cc_ops_01";
            } else if (ccTask.taskId === "tsk_cc_09") {
              delId = "del_cc_ops_02";
            }
            const activeDel =
              delId && !ccState.canceledDelegationIds.has(delId)
                ? [
                    {
                      delegationId: delId,
                      callerAgentId: "ag-cc-coo-main",
                      botId: ccTask.ownerBotId,
                      botThreadId: ccTask.threadId ?? "thr-cc-ops-1",
                      botAgentId: "ag-cc-ops-main",
                      status: "running" as const,
                      attemptIndex: 1,
                      callbackDelivered: false,
                      createdAt: ccTopo.generatedAt,
                      updatedAt: ccTopo.generatedAt,
                    },
                  ]
                : [];
            return {
              found: true,
              canEdit: Boolean(input.actorMemberId),
              detail: {
                task: {
                  taskId: ccTask.taskId,
                  rootTaskId: ccTask.rootTaskId,
                  title: ccTask.title,
                  status: ccTask.status,
                  ownerBotId: ccTask.ownerBotId,
                  createdAt: ccTopo.generatedAt,
                  updatedAt: ccTopo.generatedAt,
                },
                events: [],
                links: [],
                childTasks: [],
                deliverables: [],
                completedItems: [],
                delegations: activeDel,
                outboundDelegations: [],
                decisions: [],
              } as never,
            };
          }
        }
        return {
          found: Boolean(found),
          detail: found
            ? buildShowcaseBotTaskDetail(
                found,
                previewTasks,
                previewExtraEventsByTask.get(found.taskId) ?? [],
                previewDecisionsByTask.get(found.taskId) ?? [],
              )
            : null,
          canEdit: Boolean(found && input.actorMemberId),
        };
      },
      listBotTaskDecisions: async (input) => {
        const found = previewTasks.find((t) => t.taskId === input.taskId) ?? null;
        if (!found) {
          return { found: false, canEdit: false, summary: null, decisions: [] };
        }
        const decisions = (previewDecisionsByTask.get(found.taskId) ?? []).slice(
          0,
          input.limit ?? 20,
        );
        return {
          found: true,
          canEdit: Boolean(input.actorMemberId),
          summary: summarizeShowcaseTaskDecisions(decisions) ?? null,
          decisions,
        };
      },
      confirmBotDecision: async (input) => {
        const now = new Date().toISOString();
        for (const [taskId, items] of previewDecisionsByTask.entries()) {
          const idx = items.findIndex((d) => d.decisionId === input.decisionId);
          if (idx < 0) continue;
          const existing = items[idx]!;
          if (existing.status === "committed") {
            return { ok: true, decision: existing, alreadyConfirmed: true };
          }
          if (existing.status === "overridden" || existing.status === "escalated_human") {
            throw new Error(`Decision '${existing.decisionId}' cannot be confirmed`);
          }
          const updated: BotTaskDecision = {
            ...existing,
            status: "committed",
            decidedBy: "human",
            commitAfter: null,
          };
          const nextItems = items.slice();
          nextItems[idx] = updated;
          previewDecisionsByTask.set(taskId, nextItems);
          syncPreviewTaskDecisionSummary(taskId);
          const prevEvents = previewExtraEventsByTask.get(taskId) ?? [];
          previewExtraEventsByTask.set(taskId, [
            {
              eventId: `ev_dec_confirm_${Date.now().toString(36)}`,
              taskId,
              eventKind: "decision_recorded",
              actorKind: "member",
              actorId: input.actorMemberId,
              fromStatus: null,
              toStatus: null,
              fromBotId: null,
              toBotId: null,
              summary: `[Human Confirmed · ${updated.decisionId}] ${updated.topic} → ${updated.conclusion}`,
              detailJson: null,
              createdAt: now,
            },
            ...prevEvents,
          ]);
          notifyBotTasksChanged();
          return { ok: true, decision: updated, alreadyConfirmed: false };
        }
        throw new Error(`Decision '${input.decisionId}' not found`);
      },
      overrideBotDecision: async (input) => {
        const now = new Date().toISOString();
        for (const [taskId, items] of previewDecisionsByTask.entries()) {
          const idx = items.findIndex((d) => d.decisionId === input.decisionId);
          if (idx < 0) continue;
          const existing = items[idx]!;
          if (existing.status === "overridden") {
            throw new Error(`Decision '${existing.decisionId}' is already overridden`);
          }
          const choice = input.overrideChoice.trim();
          const note = input.overrideNote?.trim() || null;
          const updated: BotTaskDecision = {
            ...existing,
            status: "overridden",
            decidedBy: "human",
            overriddenAt: now,
            overrideChoice: choice,
            overrideNote: note,
            commitAfter: null,
          };
          const nextItems = items.slice();
          nextItems[idx] = updated;
          previewDecisionsByTask.set(taskId, nextItems);
          syncPreviewTaskDecisionSummary(taskId);
          const dailyOverrideCount = (previewDailyOverridesByBot.get(existing.botId) ?? 0) + 1;
          previewDailyOverridesByBot.set(existing.botId, dailyOverrideCount);
          const prevEvents = previewExtraEventsByTask.get(taskId) ?? [];
          previewExtraEventsByTask.set(taskId, [
            {
              eventId: `ev_dec_ovr_${Date.now().toString(36)}`,
              taskId,
              eventKind: "progress_note",
              actorKind: "member",
              actorId: input.actorMemberId,
              fromStatus: null,
              toStatus: null,
              fromBotId: null,
              toBotId: null,
              summary: `[Human Override · ${updated.decisionId}] ${updated.topic} → ${choice}${note ? ` (${note})` : ""}`,
              detailJson: null,
              createdAt: now,
            },
            ...prevEvents,
          ]);
          notifyBotTasksChanged();
          return {
            ok: true,
            decision: updated,
            precedent: {
              precedentId: `prc_prev_${Date.now().toString(36)}`,
              ownerMemberId: existing.ownerMemberId,
              domain: "general",
              scenarioPattern: existing.topic,
              ruleSummary: note ?? `${existing.topic}: ${choice}`,
              preferredChoice: choice,
              riskFloor: existing.riskTier,
              source: "override",
              weight: 3.0,
              overrideCount: 0,
              status: "active",
              updatedAt: now,
            },
            circuitBreakerTripped: dailyOverrideCount >= 2,
            dailyOverrideCount,
            effectiveProxyMode: "shadow",
            threadCorrectionSent: true,
          };
        }
        throw new Error(`Decision '${input.decisionId}' not found`);
      },
      createBotTask: async (input) => {
        const now = new Date().toISOString();
        const taskId = `tsk_preview_${Date.now().toString(36)}`;
        const owner = previewBots.find((b) => b.bot.id === input.ownerBotId);
        const nextStatus = input.status ?? "pending";
        const sourceThreadId = input.sourceThreadId ?? null;
        if (sourceThreadId && !isPreviewTerminalTaskStatus(nextStatus)) {
          reopenPreviewSoftArchivedThreadIfNeeded(input.ownerBotId, sourceThreadId);
        }
        const created: BotTaskRecord = {
          taskId,
          rootTaskId: input.parentTaskId ?? taskId,
          parentTaskId: input.parentTaskId ?? null,
          title: input.title,
          summary: input.summary ?? "",
          status: nextStatus,
          priority: input.priority ?? "normal",
          ownerBotId: input.ownerBotId,
          ownerBotName: owner?.bot.name ?? input.ownerBotId,
          requesterKind: "member",
          requesterId: input.actorMemberId,
          sourceThreadId,
          sourceAgentId: input.sourceAgentId ?? null,
          sourceScheduleId: null,
          sourceTriggerRunId: null,
          openspecRef: input.openspecRef ?? null,
          blockedReason: input.blockedReason ?? null,
          acceptanceCriteria: normalizeAcceptanceCriteria(input.acceptanceCriteria),
          autoCreated: false,
          autoCreateSource: null,
          startedAt: null,
          completedAt: null,
          createdAt: now,
          updatedAt: now,
          dependsOn: input.dependsOn ?? [],
          unmetDependencies: [],
          links: [],
          deliverables: [],
          executionSummary: {
            activeCount: 0,
            terminalCount: 0,
            failedCount: 0,
            lastTerminalAt: null,
            links: [],
          },
          driftState: "none",
          driftReason: null,
        };
        previewTasks = [created, ...previewTasks];
        refreshPreviewThreadSummariesForBot(input.ownerBotId);
        const refreshedCreated = previewTasks.find((t) => t.taskId === taskId) ?? created;
        notifyBotTasksChanged();
        return { ok: true, task: refreshedCreated };
      },
      updateBotTask: async (input) => {
        const existing = previewTasks.find((t) => t.taskId === input.taskId);
        if (!existing) throw new Error(`Task ${input.taskId} not found`);
        const now = new Date().toISOString();
        const nextStatus = input.status ?? existing.status;
        const removeIds = new Set(input.deliverablesRemoveIds ?? []);
        const added = (input.deliverablesAdd ?? []).map((d, idx) => ({
          ...d,
          deliverableId: `deliv_prev_${Date.now().toString(36)}_${idx}`,
          taskId: existing.taskId,
          workspaceId: d.workspaceId ?? null,
          agentId: d.agentId ?? null,
          createdBy: input.actorMemberId,
          createdAt: now,
        }));
        const nextOwnerBotId = input.ownerBotId ?? existing.ownerBotId;
        const nextSourceThreadId =
          input.sourceThreadId !== undefined ? input.sourceThreadId : existing.sourceThreadId;
        const isNextActive = !isPreviewTerminalTaskStatus(nextStatus);
        const becameActive = isPreviewTerminalTaskStatus(existing.status) && isNextActive;
        const threadChanged =
          input.sourceThreadId !== undefined && input.sourceThreadId !== existing.sourceThreadId;
        if (nextSourceThreadId && isNextActive && (threadChanged || becameActive)) {
          reopenPreviewSoftArchivedThreadIfNeeded(nextOwnerBotId, nextSourceThreadId);
        }
        const nextLinks =
          threadChanged && existing.sourceThreadId
            ? existing.links.filter(
                (l) =>
                  !(
                    l.kind === "thread" &&
                    l.relation === "origin" &&
                    l.targetId === existing.sourceThreadId
                  ),
              )
            : existing.links;
        const nextParentTaskId =
          input.parentTaskId !== undefined ? input.parentTaskId : existing.parentTaskId;
        const attachedParent = nextParentTaskId
          ? (previewTasks.find((t) => t.taskId === nextParentTaskId) ?? null)
          : null;
        let nextRootTaskId = existing.rootTaskId;
        let nextRootTaskTitle = existing.rootTaskTitle;
        if (attachedParent) {
          nextRootTaskId = attachedParent.rootTaskId;
          nextRootTaskTitle = attachedParent.rootTaskTitle ?? attachedParent.title;
        } else if (input.parentTaskId === null) {
          nextRootTaskId = existing.taskId;
          nextRootTaskTitle = input.title ?? existing.title;
        }
        const nextOutboundGroupKind =
          existing.outboundGroupKind === "unattached_legacy" && attachedParent
            ? "root"
            : existing.outboundGroupKind;
        const nextAcceptanceCriteria =
          input.acceptanceCriteria !== undefined
            ? normalizeAcceptanceCriteria(input.acceptanceCriteria, {
                existing: existing.acceptanceCriteria,
              })
            : existing.acceptanceCriteria;
        const noteText = input.progressNote?.trim() || "";
        if (noteText) {
          const prevEvents = previewExtraEventsByTask.get(existing.taskId) ?? [];
          previewExtraEventsByTask.set(existing.taskId, [
            {
              eventId: `ev_prev_note_${Date.now().toString(36)}`,
              taskId: existing.taskId,
              eventKind: "progress_note",
              actorKind: "member",
              actorId: input.actorMemberId,
              fromStatus: null,
              toStatus: null,
              fromBotId: null,
              toBotId: null,
              summary: noteText,
              detailJson: null,
              createdAt: now,
            },
            ...prevEvents,
          ]);
        }
        const nextProgress = existing.progress
          ? {
              ...existing.progress,
              self: {
                acceptanceTotal: nextAcceptanceCriteria.length,
                acceptanceDone: nextAcceptanceCriteria.filter((c) => c.done).length,
                lastNote: noteText
                  ? { at: now, by: input.actorMemberId, text: noteText }
                  : existing.progress.self.lastNote,
              },
            }
          : existing.progress;
        const nextTask: BotTaskRecord = {
          ...existing,
          title: input.title ?? existing.title,
          summary: input.summary ?? existing.summary,
          status: nextStatus,
          priority: input.priority ?? existing.priority,
          ownerBotId: nextOwnerBotId,
          sourceThreadId: nextSourceThreadId,
          parentTaskId: nextParentTaskId,
          rootTaskId: nextRootTaskId,
          rootTaskTitle: nextRootTaskTitle,
          outboundGroupKind: nextOutboundGroupKind,
          dependsOn: input.dependsOn ?? existing.dependsOn,
          blockedReason:
            input.blockedReason !== undefined ? input.blockedReason : existing.blockedReason,
          openspecRef: input.openspecRef !== undefined ? input.openspecRef : existing.openspecRef,
          acceptanceCriteria: nextAcceptanceCriteria,
          ...(nextProgress ? { progress: nextProgress } : {}),
          links: nextLinks,
          deliverables: [
            ...existing.deliverables.filter((d) => !removeIds.has(d.deliverableId)),
            ...added,
          ],
          completedAt: isPreviewTerminalTaskStatus(nextStatus)
            ? (existing.completedAt ?? now)
            : null,
          driftState: nextStatus === "in_progress" ? existing.driftState : "none",
          driftReason: nextStatus === "in_progress" ? existing.driftReason : null,
          updatedAt: now,
        };
        previewTasks = previewTasks.map((t) => (t.taskId === nextTask.taskId ? nextTask : t));
        refreshPreviewThreadSummariesForBot(nextOwnerBotId);
        if (existing.ownerBotId !== nextOwnerBotId) {
          refreshPreviewThreadSummariesForBot(existing.ownerBotId);
        }
        const refreshedTask = previewTasks.find((t) => t.taskId === nextTask.taskId) ?? nextTask;
        notifyBotTasksChanged();
        return { ok: true, task: refreshedTask };
      },
      linkBotTask: async (input) => {
        const existing = previewTasks.find((t) => t.taskId === input.taskId);
        if (!existing) throw new Error(`Task ${input.taskId} not found`);
        const now = new Date().toISOString();
        const nextTask: BotTaskRecord = {
          ...existing,
          links: [
            ...existing.links,
            {
              linkId: `lnk_prev_${Date.now().toString(36)}`,
              taskId: existing.taskId,
              kind: input.kind,
              targetId: input.targetId,
              hostId: input.hostId ?? hostId,
              workspaceId: input.workspaceId ?? null,
              targetBotId: input.targetBotId ?? null,
              relation: input.relation ?? "executes",
              label: input.label ?? null,
              createdAt: now,
            },
          ],
          updatedAt: now,
        };
        previewTasks = previewTasks.map((t) => (t.taskId === nextTask.taskId ? nextTask : t));
        notifyBotTasksChanged();
        return { ok: true, task: nextTask, deduplicated: false };
      },
      dispatchBotTask: async (input) => {
        const existing = previewTasks.find((t) => t.taskId === input.taskId);
        if (!existing) throw new Error(`Task ${input.taskId} not found`);
        const owner = previewBots.find((b) => b.bot.id === existing.ownerBotId);
        const archivedOwnerThreads = previewArchivedByBot.get(existing.ownerBotId) ?? [];
        const thread =
          owner?.threads.find((t) => t.threadId === input.threadId) ??
          archivedOwnerThreads.find((t) => t.threadId === input.threadId) ??
          owner?.threads.find((t) => t.threadId === existing.sourceThreadId) ??
          archivedOwnerThreads.find((t) => t.threadId === existing.sourceThreadId) ??
          owner?.threads[0];
        if (thread?.archivedAt) {
          reopenPreviewSoftArchivedThreadIfNeeded(existing.ownerBotId, thread.threadId);
        }
        const nextTask: BotTaskRecord = {
          ...existing,
          status: "in_progress",
          completedAt: null,
          sourceThreadId: thread?.threadId ?? existing.sourceThreadId,
          updatedAt: new Date().toISOString(),
        };
        previewTasks = previewTasks.map((t) => (t.taskId === nextTask.taskId ? nextTask : t));
        refreshPreviewThreadSummariesForBot(existing.ownerBotId);
        const refreshedTask = previewTasks.find((t) => t.taskId === nextTask.taskId) ?? nextTask;
        notifyBotTasksChanged();
        return {
          ok: true,
          task: refreshedTask,
          threadId: thread?.threadId ?? "thr-conductor-main",
          agentId: thread?.agentId ?? "ag-bot-conductor",
        };
      },
      getBotTopology: async (input) => {
        const density = resolvePreviewBotGraphDensity();
        const graphScale = resolvePreviewGraphScale();
        const archetype = resolvePreviewBotGraphArchetype();
        const officeScenario = resolvePreviewOfficeScenario();
        const rawPayload = buildShowcaseBotTopology(hostId, {
          mode: input?.mode,
          includeHidden: input?.includeHidden,
          includeHistory30d: input?.includeHistory30d,
          focusRootTaskId: input?.focusRootTaskId,
          focusRootTaskIds: input?.focusRootTaskIds,
          density,
          graphScale,
          archetype,
          officeScenario,
        });
        const localized =
          !officeScenario && !graphScale && (density === "prod" || archetype === "hub_spoke")
            ? localizePreviewTopologyLabels(rawPayload)
            : rawPayload;
        const previewBotsById = new Map(previewBots.map((entry) => [entry.bot.id, entry.bot]));
        const rawTeamBotsSettings = devicePrefsValues["team-bots"] as
          | { office?: { sharePresenceSummary?: boolean } }
          | undefined;
        const sharePresenceSummary = rawTeamBotsSettings?.office?.sharePresenceSummary !== false;
        const mergedBots = localized.bots.map((node) => {
          const updated = previewBotsById.get(node.botId);
          if (!updated) return node;
          const nextNode = { ...node };
          if (updated.officeRoom) {
            nextNode.officeRoom = updated.officeRoom;
          } else {
            delete nextNode.officeRoom;
          }
          if (updated.roleLabel) {
            nextNode.roleLabel = updated.roleLabel;
          } else {
            delete nextNode.roleLabel;
          }
          return nextNode;
        });
        const ccTaskOverrides = (
          globalThis as {
            __ccPreviewTaskOverrides?: Map<
              string,
              { status?: "done" | "cancelled"; ownerBotId?: string; updatedAt?: string }
            >;
          }
        ).__ccPreviewTaskOverrides;
        const ccExtraRoots = (
          globalThis as {
            __ccPreviewExtraRoots?: ReturnType<typeof buildShowcaseBotTopology>["rootTaskChoices"];
          }
        ).__ccPreviewExtraRoots;
        const ccExtraTasks = (
          globalThis as {
            __ccPreviewExtraTasks?: NonNullable<
              ReturnType<typeof buildShowcaseBotTopology>["tasks"]
            >;
          }
        ).__ccPreviewExtraTasks;
        const ccSettledThreads = (
          globalThis as {
            __ccPreviewSettledThreads?: Set<string>;
          }
        ).__ccPreviewSettledThreads;

        const patchedRoots = [
          ...(ccExtraRoots ?? []),
          ...localized.rootTaskChoices.map((rc) => {
            const ov = ccTaskOverrides?.get(rc.rootTaskId);
            if (!ov) return rc;
            const isTerminal = ov.status === "done" || ov.status === "cancelled";
            return {
              ...rc,
              ...(ov.status ? { status: ov.status, blockedTasks: 0, activeTasks: 0 } : {}),
              ...(ov.ownerBotId ? { ownerBotId: ov.ownerBotId } : {}),
              ...(ov.updatedAt ? { updatedAt: ov.updatedAt } : {}),
              ...(isTerminal && rc.progress?.subtree
                ? {
                    progress: {
                      ...rc.progress,
                      subtree: {
                        ...rc.progress.subtree,
                        blocked: 0,
                        stuck: false,
                        settled: true,
                        ...(ov.status === "done" ? { done: rc.progress.subtree.total } : {}),
                      },
                    },
                  }
                : {}),
            };
          }),
        ];
        const patchedTasks = [
          ...(ccExtraTasks ?? []),
          ...(localized.tasks ?? []).map((tk) => {
            const ov = ccTaskOverrides?.get(tk.taskId);
            const rootOv = ccTaskOverrides?.get(tk.rootTaskId);
            if (ov) {
              return {
                ...tk,
                ...(ov.status ? { status: ov.status } : {}),
                ...(ov.ownerBotId ? { ownerBotId: ov.ownerBotId } : {}),
              };
            }
            if (
              rootOv &&
              (rootOv.status === "done" || rootOv.status === "cancelled") &&
              tk.status === "blocked"
            ) {
              return { ...tk, status: rootOv.status };
            }
            return tk;
          }),
        ];
        const ccState = getCcPreviewTriageState();
        const patchedThreads = (localized.threads ?? [])
          .filter((thr) => !ccState.archivedIds.has(thr.threadId))
          .map((thr) =>
            ccSettledThreads?.has(thr.threadId)
              ? { ...thr, needsReply: false, runtimeStatus: "idle" as const }
              : thr,
          );

        // Single source of truth: recompute bot & top-level pending-reply counts strictly from `patchedThreads`
        const replyCountByBot = new Map<string, number>();
        let totalReplyThreads = 0;
        patchedThreads.forEach((thr) => {
          if (thr.needsReply || thr.runtimeStatus === "needs_input") {
            totalReplyThreads += 1;
            const bid = thr.botId?.trim();
            if (bid) {
              replyCountByBot.set(bid, (replyCountByBot.get(bid) ?? 0) + 1);
            }
          }
        });
        const syncedBots = mergedBots.map((b) => {
          const nextReplyCount = replyCountByBot.get(b.botId) ?? 0;
          const nextStatus =
            b.status === "needs_input" && nextReplyCount === 0 ? ("idle" as const) : b.status;
          const filterArchived = (arr: typeof b.threadSummaries) =>
            arr.filter((thr) => !ccState.archivedIds.has(thr.threadId));
          const nextSummaries = filterArchived(b.threadSummaries);
          const nextExtras = filterArchived(b.extraThreads);
          const totalLoadedAfter = nextSummaries.length + nextExtras.length;
          return {
            ...b,
            threadSummaries: nextSummaries,
            extraThreads: nextExtras,
            activeThreadCount:
              b.threadSummaries.length + b.extraThreads.length > 0
                ? totalLoadedAfter
                : b.activeThreadCount,
            needsReplyThreadCount: nextReplyCount,
            status: nextStatus,
          };
        });

        const ccCancelledAgents = (
          globalThis as {
            __ccPreviewCancelledAgents?: Set<string>;
          }
        ).__ccPreviewCancelledAgents;
        const patchedWorkspaceGroups = localized.workspaceGroups.map((wg) => {
          if (!ccCancelledAgents || ccCancelledAgents.size === 0 || !wg.workspaceId) return wg;
          let changed = false;
          const nextAgents = wg.activeAgents.map((ag) => {
            if (!ccCancelledAgents.has(`${wg.workspaceId}\0${ag.agentId}`)) return ag;
            changed = true;
            return {
              ...ag,
              runtimeStatus: "idle" as const,
              activeTurnId: undefined,
              startedAt: undefined,
              canCancel: false,
              cancelDisabledReason: "not_running" as const,
            };
          });
          if (!changed) return wg;
          const runningCount = nextAgents.filter(
            (ag) => ag.runtimeStatus === "running" || ag.runtimeStatus === "initializing",
          ).length;
          return {
            ...wg,
            activeAgents: nextAgents,
            ...(runningCount === 0 ? { activeTurnStartedAt: undefined } : {}),
            ...(wg.concurrency
              ? { concurrency: { ...wg.concurrency, running: runningCount } }
              : {}),
          };
        });

        return {
          ...localized,
          bots: syncedBots,
          workspaceGroups: patchedWorkspaceGroups,
          needsReplyBotCount: replyCountByBot.size,
          needsReplyThreadCount: totalReplyThreads,
          rootTaskChoices: patchedRoots,
          tasks: patchedTasks,
          threads: patchedThreads,
          roomPresence: sharePresenceSummary ? localized.roomPresence : [],
        };
      },
      directDelegate: async (input) => {
        const taskId = `tsk_cc_new_${Date.now().toString(36)}`;
        const now = new Date().toISOString();
        const g = globalThis as {
          __ccPreviewExtraRoots?: ReturnType<typeof buildShowcaseBotTopology>["rootTaskChoices"];
          __ccPreviewExtraTasks?: NonNullable<ReturnType<typeof buildShowcaseBotTopology>["tasks"]>;
        };
        g.__ccPreviewExtraRoots = [
          {
            rootTaskId: taskId,
            title: input.title,
            status: "in_progress",
            priority: input.priority ?? "normal",
            ownerBotId: input.targetBotId,
            ownerBotName: input.targetBotId,
            totalTasks: 1,
            activeTasks: 1,
            blockedTasks: 0,
            driftAlertTasks: 0,
            updatedAt: now,
            progress: {
              self: { acceptanceTotal: 1, acceptanceDone: 0, lastNote: null },
              subtree: {
                total: 1,
                pending: 0,
                inProgress: 1,
                waiting: 0,
                blocked: 0,
                done: 0,
                cancelled: 0,
                failed: 0,
                effectiveTotal: 1,
                blockedReasons: [],
                settled: false,
                stuck: false,
              },
              execution: {
                agentActive: 1,
                agentTerminal: 0,
                agentFailed: 0,
                delegationActive: 1,
                delegationSettled: 0,
                delegationFailed: 0,
                handoffActive: 0,
                handoffSettled: 0,
                pendingPermissions: 0,
              },
            },
          },
          ...(g.__ccPreviewExtraRoots ?? []),
        ];
        g.__ccPreviewExtraTasks = [
          {
            nodeKey: `task:${taskId}`,
            taskId,
            rootTaskId: taskId,
            threadId: null,
            ownerBotId: input.targetBotId,
            title: input.title,
            status: "in_progress",
            driftState: "none",
            executorKind: "bot",
            delegationDepth: 0,
            delegationDepthLimitReached: false,
            delegationRunCount: 1,
            reopenCount: 0,
            iconKey: input.iconKey ?? null,
            isExpanded: true,
          },
          ...(g.__ccPreviewExtraTasks ?? []),
        ];
        notifyBotTasksChanged();
        return {
          ok: true,
          taskId,
          delegationId: `del_${taskId}`,
          targetBotId: input.targetBotId,
          threadId: `thr_${taskId}`,
          agentId: `ag_${taskId}`,
          iconKey: input.iconKey ?? null,
          replayed: false,
          task: {
            taskId,
            rootTaskId: taskId,
            parentTaskId: null,
            title: input.title,
            summary: input.summary ?? "",
            status: "in_progress",
            priority: input.priority ?? "normal",
            ownerBotId: input.targetBotId,
            creatorMemberId: input.actorMemberId,
            createdByBotId: null,
            triggerSource: "user",
            executorKind: "bot",
            driftState: "none",
            driftReason: null,
            delegationDepth: 0,
            delegationRunCount: 1,
            reopenCount: 0,
            iconKey: input.iconKey ?? null,
            blockedReason: null,
            acceptanceCriteria: null,
            lastProgressNote: null,
            lastProgressAt: null,
            version: 1,
            createdAt: now,
            updatedAt: now,
          } as never,
        };
      },
      nudgeBotDelegation: async (input) => {
        const ccState = getCcPreviewTriageState();
        if (ccState.canceledDelegationIds.has(input.delegationId)) {
          return {
            ok: false,
            found: true,
            delegation: null,
            action: "already_terminal" as const,
            error: "Delegation is already terminal",
          };
        }
        const now = Date.now();
        const cooldownUntil = ccState.nudgeCooldownUntil.get(input.delegationId) ?? 0;
        if (cooldownUntil > now) {
          return {
            ok: false,
            found: true,
            delegation: null,
            action: "cooldown" as const,
            retryAfterMs: cooldownUntil - now,
          };
        }
        ccState.nudgeCooldownUntil.set(input.delegationId, now + 30_000);
        return {
          ok: true,
          found: true,
          delegation: null,
          action: "nudged" as const,
          retryAfterMs: 30_000,
          delivered: true,
        };
      },
      cancelBotDelegation: async (input) => {
        const ccState = getCcPreviewTriageState();
        const already = ccState.canceledDelegationIds.has(input.delegationId);
        ccState.canceledDelegationIds.add(input.delegationId);
        notifyBotTasksChanged();
        return {
          ok: true,
          found: true,
          delegation: null,
          canceled: !already,
          alreadyTerminal: already,
        };
      },
      taskAction: async (input) => {
        const now = new Date().toISOString();
        const g = globalThis as {
          __ccPreviewTaskOverrides?: Map<
            string,
            { status?: "done" | "cancelled"; ownerBotId?: string; updatedAt?: string }
          >;
        };
        g.__ccPreviewTaskOverrides = g.__ccPreviewTaskOverrides ?? new Map();
        let nextStatus: "done" | "cancelled" | undefined;
        if (input.action === "accept") {
          nextStatus = "done";
        } else if (input.action === "close") {
          nextStatus = "cancelled";
        }
        g.__ccPreviewTaskOverrides.set(input.taskId, {
          ...(nextStatus ? { status: nextStatus } : {}),
          ...(input.action === "transfer" && input.targetBotId
            ? { ownerBotId: input.targetBotId }
            : {}),
          updatedAt: now,
        });
        notifyBotTasksChanged();
        return {
          ok: true,
          action: input.action,
          previousStatus: "in_progress",
          previousOwnerBotId: input.targetBotId ?? "acme-coo",
          eventId: `evt_${Date.now().toString(36)}`,
          replayed: false,
          task: {
            taskId: input.taskId,
            rootTaskId: input.taskId,
            status: nextStatus ?? "in_progress",
            ownerBotId: input.targetBotId ?? "acme-coo",
            updatedAt: now,
          } as never,
        };
      },
      threadReplyAndDispatch: async (input) => {
        const now = new Date().toISOString();
        const g = globalThis as {
          __ccPreviewSettledThreads?: Set<string>;
        };
        g.__ccPreviewSettledThreads = g.__ccPreviewSettledThreads ?? new Set();
        g.__ccPreviewSettledThreads.add(input.threadId);
        notifyBotTasksChanged();
        return {
          ok: true,
          threadId: input.threadId,
          sourceBotId: "acme-ops",
          targetBotId: input.targetBotId,
          taskId: `tsk_reply_${Date.now().toString(36)}`,
          delegationId: `del_reply_${Date.now().toString(36)}`,
          targetThreadId: `thr_reply_${Date.now().toString(36)}`,
          settledAt: now,
          iconKey: input.iconKey ?? null,
          replayed: false,
        };
      },
      getBotTaskFlow: async (input) => {
        let rootIds: string[];
        if (input.rootTaskIds && input.rootTaskIds.length > 0) {
          rootIds = input.rootTaskIds;
        } else if (input.rootTaskId) {
          rootIds = [input.rootTaskId];
        } else {
          rootIds = ["tsk_checkout_cutover"];
        }
        return buildShowcaseBotTaskFlow(hostId, rootIds);
      },
      optimizeText: async (input) => {
        if (input.fieldKind === "bot_soul") {
          return {
            ok: true,
            optimizedText: SHOWCASE_ONE_LINE_BOT_CREATE.soulMarkdown,
            summary: "Drafted SOUL.md from one-line brief",
            providerUsed: "anthropic",
            error: null,
          };
        }
        if (input.fieldKind === "bot_agents") {
          return {
            ok: true,
            optimizedText: SHOWCASE_ONE_LINE_BOT_CREATE.agentsMarkdown,
            summary: "Drafted AGENTS.md from one-line brief",
            providerUsed: "anthropic",
            error: null,
          };
        }
        return {
          ok: true,
          optimizedText: input.currentText || "# Draft\n- Concise Acme Corp note.",
          summary: "Polished via Acme preview optimizer",
          providerUsed: "anthropic",
          error: null,
        };
      },
      openBotGraph: (params) => {
        const targetHost = params.hostId || hostId;
        previewBotGraphNavigationHandler?.({
          hostId: targetHost,
          tab: params.tab,
          rootTaskId: params.rootTaskId,
          rootTaskIds: params.rootTaskIds,
          taskId: params.taskId,
          focusBotId: params.focusBotId,
        });
      },
      openBotTasks: (params) => {
        const targetHost = params?.hostId || hostId;
        previewBotTasksNavigationHandler?.({
          hostId: targetHost,
          botId: params?.botId ?? null,
          direction: params?.direction,
          focusTaskId: params?.focusTaskId ?? null,
        });
      },
      listPendingBotEvolutions: async (input) => ({
        hostId,
        items: previewPendingEvolutions
          .filter((item) => {
            if (input?.botId && item.botId !== input.botId) return false;
            if (input?.target && item.target !== input.target) return false;
            if (input?.riskTier && item.riskTier !== input.riskTier) return false;
            return true;
          })
          .map((item) => ({ ...item })),
      }),
      listBotEvolutionHistory: async (input) => ({
        hostId,
        items: previewEvolutionHistory
          .filter((item) => {
            if (input?.botId && item.botId !== input.botId) return false;
            if (input?.status && item.status !== input.status) return false;
            if (input?.target && item.target !== input.target) return false;
            if (input?.risk && item.riskTier !== input.risk) return false;
            const anchorIso = item.decidedAt ?? item.createdAt;
            if (input?.from && anchorIso < input.from) return false;
            if (input?.to && anchorIso > input.to) return false;
            return true;
          })
          .slice(0, input?.limit ?? 100)
          .map((item) => ({ ...item })),
      }),
      rollbackBotEvolution: async (input) => {
        const matched = previewEvolutionHistory.find(
          (item) => item.proposalId === input.proposalId && item.botId === input.botId,
        );
        if (!matched) {
          throw new Error(`Evolution proposal '${input.proposalId}' not found`);
        }
        if (matched.proposalId === "hist-acme-skill-1") {
          return {
            ok: false,
            proposal: {
              proposalId: matched.proposalId,
              botId: matched.botId,
              target: matched.target,
              skillId: matched.skillId,
              targetPath: matched.targetPath ?? null,
              title: matched.title,
              rationale: matched.rationale,
              proposedMarkdown: matched.proposedMarkdown,
              status: "accepted" as const,
              decisionNote: matched.decisionNote,
              decidedByMemberId: matched.decidedByMemberId,
              createdAt: matched.createdAt,
              decidedAt: matched.decidedAt,
            },
            proposals: [],
            conflict: {
              proposalId: matched.proposalId,
              botId: matched.botId,
              relPath: matched.relPath,
              reason: "rollback_modified_after_apply" as const,
              appliedContentSha256: matched.appliedContentSha256 ?? null,
              currentExisted: true,
              currentSha256: "sha-external-edit-999",
              currentMarkdown: [
                "# Shift Handoff Summary",
                "",
                "Always list owner handles for blocked PRs.",
                "",
                "## Manual Hotfix",
                "- Ping #release-oncall when p0 stalls > 15m.",
              ].join("\n"),
            },
          };
        }
        const nowIso = new Date().toISOString();
        previewEvolutionHistory = previewEvolutionHistory.map((entry) =>
          entry.proposalId === matched.proposalId
            ? {
                ...entry,
                status: "rolled_back" as const,
                rolledBackAt: nowIso,
                rolledBackByMemberId: input.actorMemberId,
                decisionNote: input.decisionNote ?? entry.decisionNote,
                canRollback: false,
              }
            : entry,
        );
        return {
          ok: true,
          proposal: {
            proposalId: matched.proposalId,
            botId: matched.botId,
            target: matched.target,
            skillId: matched.skillId,
            targetPath: matched.targetPath ?? null,
            title: matched.title,
            rationale: matched.rationale,
            proposedMarkdown: matched.proposedMarkdown,
            status: "rolled_back" as const,
            decisionNote: input.decisionNote ?? matched.decisionNote,
            decidedByMemberId: matched.decidedByMemberId,
            createdAt: matched.createdAt,
            decidedAt: matched.decidedAt,
            rolledBackAt: nowIso,
            rolledBackByMemberId: input.actorMemberId,
          },
          proposals: [],
        };
      },
      batchAcceptBotEvolutions: async (input) => {
        const targets = input.proposalIds
          .map((id) => previewPendingEvolutions.find((item) => item.proposalId === id))
          .filter((item): item is NonNullable<typeof item> => Boolean(item));
        const invalid = targets.find((item) => item.target !== "knowledge");
        if (invalid) {
          throw new Error(
            `Batch accept only supports 'knowledge' proposals; rejected '${invalid.proposalId}' with target '${invalid.target}'.`,
          );
        }
        const nowIso = new Date().toISOString();
        const acceptedSet = new Set(targets.map((item) => item.proposalId));
        previewPendingEvolutions = previewPendingEvolutions.filter(
          (item) => !acceptedSet.has(item.proposalId),
        );
        return {
          ok: true,
          accepted: targets.map((item) => ({
            proposalId: item.proposalId,
            botId: item.botId,
            target: item.target,
            skillId: item.skillId,
            targetPath: item.targetPath,
            title: item.title,
            rationale: item.rationale,
            proposedMarkdown: item.proposedMarkdown,
            status: "accepted" as const,
            decisionNote: input.decisionNote ?? null,
            decidedByMemberId: input.actorMemberId,
            createdAt: item.createdAt,
            decidedAt: nowIso,
          })),
          proposals: [],
        };
      },
      batchDecideBotEvolutions: async (input) => {
        const targets = input.items
          .map((entry) =>
            previewPendingEvolutions.find(
              (item) =>
                item.proposalId === entry.proposalId &&
                (!entry.botId || item.botId === entry.botId),
            ),
          )
          .filter((item): item is NonNullable<typeof item> => Boolean(item));
        if (input.decision === "accept") {
          const needsHighRiskConfirm = targets.some((item) => item.target !== "knowledge");
          if (needsHighRiskConfirm && input.confirmHighRisk !== true) {
            throw new Error(
              "Batch accept containing non-knowledge proposals requires confirmHighRisk: true",
            );
          }
          const conflicts: BotEvolutionConflictDetail[] = targets
            .filter((item) => item.conflictState === "conflicted")
            .map((item) => ({
              proposalId: item.proposalId,
              botId: item.botId,
              relPath: item.relPath,
              reason: "baseline_mismatch" as const,
              baseExisted: item.baseExisted ?? null,
              baseContentSha256: item.baseContentSha256 ?? null,
              currentExisted: item.currentExisted ?? true,
              currentSha256: item.currentContentSha256 ?? "",
              currentMarkdown: item.currentMarkdown,
            }));
          if (conflicts.length > 0) {
            return {
              ok: false,
              decided: [],
              conflicts,
            };
          }
        }
        const nowIso = new Date().toISOString();
        const decidedSet = new Set(targets.map((item) => item.proposalId));
        previewPendingEvolutions = previewPendingEvolutions.filter(
          (item) => !decidedSet.has(item.proposalId),
        );
        let nextStatus: "accepted" | "rejected" | "superseded" = "superseded";
        if (input.decision === "accept") {
          nextStatus = "accepted";
        } else if (input.decision === "reject") {
          nextStatus = "rejected";
        }
        return {
          ok: true,
          decided: targets.map((item) => ({
            proposalId: item.proposalId,
            botId: item.botId,
            target: item.target,
            skillId: item.skillId,
            targetPath: item.targetPath,
            title: item.title,
            rationale: item.rationale,
            proposedMarkdown: item.proposedMarkdown,
            status: nextStatus,
            decisionNote: input.decisionNote ?? null,
            decidedByMemberId: input.actorMemberId,
            createdAt: item.createdAt,
            decidedAt: nowIso,
          })),
          conflicts: [],
        };
      },
      resolveBotEvolution: async (input) => {
        const matched = previewPendingEvolutions.find(
          (item) => item.proposalId === input.proposalId,
        );
        if (input.decision === "accept" && matched) {
          const isConflicted = matched.conflictState === "conflicted";
          const currentSha = matched.currentContentSha256 ?? "";
          const hasValidMerge =
            Boolean(input.editedMarkdown) &&
            (!input.expectedCurrentSha256 || input.expectedCurrentSha256 === currentSha);
          if (
            (isConflicted && !input.forceConflicted && !hasValidMerge) ||
            (input.expectedCurrentSha256 &&
              currentSha &&
              input.expectedCurrentSha256 !== currentSha)
          ) {
            return {
              ok: false,
              proposal: {
                proposalId: input.proposalId,
                botId: input.botId,
                target: matched.target,
                skillId: matched.skillId,
                targetPath: matched.targetPath,
                title: matched.title,
                rationale: matched.rationale,
                proposedMarkdown: matched.proposedMarkdown,
                status: "pending" as const,
                decisionNote: null,
                decidedByMemberId: null,
                createdAt: matched.createdAt,
                decidedAt: null,
                conflictState: "conflicted" as const,
              },
              proposals: [],
              conflict: {
                proposalId: input.proposalId,
                botId: input.botId,
                relPath: matched.relPath,
                reason: "baseline_mismatch" as const,
                baseExisted: matched.baseExisted ?? null,
                baseContentSha256: matched.baseContentSha256 ?? null,
                currentExisted: matched.currentExisted ?? true,
                currentSha256: currentSha,
                currentMarkdown: matched.currentMarkdown,
              },
            };
          }
        }
        previewPendingEvolutions = previewPendingEvolutions.filter(
          (item) => item.proposalId !== input.proposalId,
        );
        const nowIso = new Date().toISOString();
        let nextStatus: "accepted" | "rejected" | "superseded" = "superseded";
        if (input.decision === "accept") {
          nextStatus = "accepted";
        } else if (input.decision === "reject") {
          nextStatus = "rejected";
        }
        return {
          ok: true,
          proposal: {
            proposalId: input.proposalId,
            botId: input.botId,
            target: matched?.target ?? "soul",
            skillId: matched?.skillId ?? null,
            targetPath: matched?.targetPath ?? null,
            title: matched?.title ?? "Preview evolution proposal",
            rationale: matched?.rationale ?? "",
            proposedMarkdown: input.editedMarkdown ?? matched?.proposedMarkdown ?? "",
            status: nextStatus,
            decisionNote: input.decisionNote ?? null,
            decidedByMemberId: input.actorMemberId,
            createdAt: matched?.createdAt ?? nowIso,
            decidedAt: nowIso,
          },
          proposals: [],
        };
      },
      previewHubBlueprint: async (input) => {
        const live = previewBots.find((b) => b.bot.id === input.botId);
        return buildShowcaseHubBlueprintPreview(
          live ? { id: live.bot.id, hubBinding: live.bot.hubBinding } : { id: input.botId },
          Boolean(input.forceRefresh),
        );
      },
      applyHubBlueprint: async (input) => {
        const live = previewBots.find((b) => b.bot.id === input.botId);
        if (!live?.bot.hubBinding) {
          return { status: "standalone", reason: "no_binding" };
        }
        if (live.bot.hubBinding.state === "detached") {
          return { status: "standalone", reason: "detached" };
        }
        const nowIso = new Date().toISOString();
        const nextDigest = input.expectedDetailDigest;
        upsertPreviewBot({
          ...live,
          bot: {
            ...live.bot,
            hubBinding: {
              ...live.bot.hubBinding,
              lastSyncedDigest: nextDigest,
              lastSyncedDetailDigest: nextDigest,
              lastSyncedAt: nowIso,
              lastSeenDigest: nextDigest,
              lastSeenAt: nowIso,
            },
            updatedAt: nowIso,
          },
        });
        return {
          status: "ok",
          applied: true,
          notModified: false,
          httpStatus: 200,
          blueprintId: live.bot.hubBinding.blueprintId,
          resolvedBlueprintId: 108,
          blueprintSlug: "release-conductor",
          blueprintName: "Acme Release Conductor",
          blueprintContentSha256: nextDigest,
          detailContentSha256: nextDigest,
          styleContentSha256: "f0e1d2c3b4a59687",
          syncedAt: nowIso,
          soulUpdated: input.soulStrategy !== "keep_local",
          agentsUpdated: input.agentsStrategy !== "keep_local",
          soulStrategy:
            input.resolvedSoulMarkdown !== undefined ? "resolved" : (input.soulStrategy ?? "merge"),
          agentsStrategy:
            input.resolvedAgentsMarkdown !== undefined
              ? "resolved"
              : (input.agentsStrategy ?? "merge"),
        };
      },
      detachHubBinding: async (input) => {
        const live = previewBots.find((b) => b.bot.id === input.botId);
        if (!live?.bot.hubBinding) {
          return { ok: true, detached: false, alreadyDetached: false, binding: null };
        }
        if (live.bot.hubBinding.state === "detached") {
          return {
            ok: true,
            detached: true,
            alreadyDetached: true,
            binding: live.bot.hubBinding,
          };
        }
        const nextBinding = { ...live.bot.hubBinding, state: "detached" as const };
        upsertPreviewBot({
          ...live,
          bot: {
            ...live.bot,
            hubBinding: nextBinding,
            updatedAt: new Date().toISOString(),
          },
        });
        return { ok: true, detached: true, alreadyDetached: false, binding: nextBinding };
      },
      promoteHubSkill: async (input) => buildShowcaseHubPromoteResult(input),
      openBotLearning: (params) => {
        previewBotLearningNavigationHandler?.({
          hostId: params?.hostId ?? hostId,
          botId: params?.botId ?? null,
          target: params?.target,
          proposalId: params?.proposalId ?? null,
        });
      },
      openBotWorkbench: (params) => {
        const targetHost = params.hostId || hostId;
        if (params.focusTaskId) {
          requestFocusBotTask({
            hostId: targetHost,
            botId: params.botId,
            taskId: params.focusTaskId,
            ...(params.tasksDirection ? { direction: params.tasksDirection } : {}),
          });
        }
        previewBotNavigationHandler?.({
          hostId: targetHost,
          botId: params.botId,
          ...(params.botName ? { botName: params.botName } : {}),
          threadId: params.threadId,
          inspectorTab: params.inspectorTab,
          tasksDirection: params.tasksDirection,
          focusTaskId: params.focusTaskId,
        });
      },
    };

    registerTeamCollabHost(entry);
  }
}

export function defineTranslations<T>(config: T): T {
  return config;
}

function getLang(): "en" | "zh-CN" {
  const search = getBrowserWindow()?.location?.search;
  if (search) {
    const lang = new URLSearchParams(search).get("lang");
    if (lang === "zh-CN") return "zh-CN";
  }
  return "en";
}

function lookupTranslation(
  dict: Record<string, unknown>,
  key: string,
  params?: Record<string, string | number>,
): string {
  const parts = key.split(".");
  let cursor: unknown = dict;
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

const translationByLocale = {
  en: {
    t: (key: string, params?: Record<string, string | number>) =>
      lookupTranslation(enMessages as Record<string, unknown>, key, params),
    locale: "en" as const,
  },
  "zh-CN": {
    t: (key: string, params?: Record<string, string | number>) =>
      lookupTranslation(zhCNMessages as Record<string, unknown>, key, params),
    locale: "zh-CN" as const,
  },
};

export function useTranslation(_bundle?: unknown) {
  return translationByLocale[getLang()];
}

export function useHosts(): readonly PluginHostSummary[] {
  useSyncExternalStore(subscribe, () => version);
  return SHOWCASE_HOSTS;
}

interface GroupResult<TRef> {
  readonly key: string;
  readonly title: string;
  readonly items: TRef[];
}

export function useProjects(): readonly ProjectRef[];
export function useProjects(query: {
  groupBy: (p: PluginProjectSnapshot) => { key: string; title: string };
}): readonly GroupResult<ProjectRef>[];
export function useProjects(query?: {
  groupBy?: (p: PluginProjectSnapshot) => { key: string; title: string };
}): readonly ProjectRef[] | readonly GroupResult<ProjectRef>[] {
  useSyncExternalStore(subscribe, () => version);
  const mapped = toShowcaseProjects();
  if (query?.groupBy) {
    const groupBy = query.groupBy;
    return mapped.map((p) => ({
      ...groupBy(p as unknown as PluginProjectSnapshot),
      items: [p.ref],
    }));
  }
  return mapped.map((p) => p.ref);
}

export function useWorkspaces(): readonly WorkspaceRef[];
export function useWorkspaces(query: {
  where?: (w: PluginWorkspaceSnapshot) => boolean;
  groupBy: (w: PluginWorkspaceSnapshot) => { key: string; title: string };
}): readonly GroupResult<WorkspaceRef>[];
export function useWorkspaces(query?: {
  where?: (w: PluginWorkspaceSnapshot) => boolean;
  groupBy?: (w: PluginWorkspaceSnapshot) => { key: string; title: string };
}): readonly WorkspaceRef[] | readonly GroupResult<WorkspaceRef>[] {
  useSyncExternalStore(subscribe, () => version);
  const filtered = toShowcaseWorkspaces().filter((w) => (!query?.where ? true : query.where(w)));
  if (query?.groupBy) {
    const groupBy = query.groupBy;
    return filtered.map((w) => ({
      ...groupBy(w),
      items: [w.ref],
    }));
  }
  return filtered.map((w) => w.ref);
}

export function useAgents(): readonly AgentRef[];
export function useAgents(query: {
  where?: (a: PluginAgentSnapshot) => boolean;
  orderBy?: [string, "asc" | "desc"];
  groupBy: (a: PluginAgentSnapshot) => { key: string; title: string };
}): readonly GroupResult<AgentRef>[];
export function useAgents(query?: {
  where?: (a: PluginAgentSnapshot) => boolean;
  orderBy?: [string, "asc" | "desc"];
  groupBy?: (a: PluginAgentSnapshot) => { key: string; title: string };
}): readonly AgentRef[] | readonly GroupResult<AgentRef>[] {
  useSyncExternalStore(subscribe, () => version);
  const filtered = toShowcaseAgents().filter((a) => (!query?.where ? true : query.where(a)));
  if (query?.groupBy) {
    const groupBy = query.groupBy;
    return filtered.map((a) => ({
      ...groupBy(a),
      items: [a.ref],
    }));
  }
  return filtered.map((a) => a.ref);
}

export function useWorkspace<T>(id: string, selector: (ws: PluginWorkspaceSnapshot) => T): T {
  useSyncExternalStore(subscribe, () => version);
  const all = toShowcaseWorkspaces();
  const ws = all.find((w) => w.id === id) ?? all[0];
  return selector(ws);
}

export function useProject<T>(
  ref: ProjectRef,
  selector: (proj: PluginProjectSnapshot) => T,
): T | null {
  useSyncExternalStore(subscribe, () => version);
  const all = toShowcaseProjects();
  const found = all.find((p) => p.ref.key === ref.key || p.id === ref.id) ?? null;
  return found ? selector(found as unknown as PluginProjectSnapshot) : null;
}

function createInitialDevicePrefsValues(): Record<string, unknown> {
  const search = new URLSearchParams(getBrowserWindow()?.location?.search ?? "");
  const groupByParam = search.get("groupBy")?.trim();
  const resolvedGroupBy = groupByParam === "bot" || groupByParam === "status" ? groupByParam : null;
  const showHiddenBotsParam = search.get("showHiddenBots") === "1";
  const show30dParam = search.get("show30d") === "1";
  return {
    ...(resolvedGroupBy || showHiddenBotsParam || show30dParam
      ? {
          "sidebar-device-prefs": {
            ...(resolvedGroupBy ? { groupBy: resolvedGroupBy, defaultMemberId: "alice" } : {}),
            ...(showHiddenBotsParam ? { botWorkbenchUi: { showHiddenBots: true } } : {}),
            ...(show30dParam ? { botGraphShowHistory30d: true } : {}),
          },
        }
      : {}),
    "team-collab": {
      modelRouting: SHOWCASE_HOST_MODEL_ROUTING_SETTINGS,
      soundAlerts: {
        shortTaskMaxMs: 30_000,
        shortTaskMode: "subtle",
        longTaskMinMs: 120_000,
        memberConfigs: {
          alice: { packId: "chime", eventTones: {} },
          bob: { packId: "marimba", eventTones: {} },
          charlie: { packId: "warm", eventTones: {} },
          "system-bot": { packId: "minimal", eventTones: {} },
        },
        rules: [
          {
            id: "rule-qa-handoff",
            name: "QA Team Review",
            enabled: true,
            projects: [],
            labels: ["@team:qa"],
            roles: [],
            keywords: [],
            minDurationMs: null,
            maxDurationMs: null,
            eventScope: "waiting",
            action: "pack",
            packId: "bell",
            toneId: null,
          },
          {
            id: "rule-long-security",
            name: "Security Long Run",
            enabled: true,
            projects: ["auth-gateway"],
            labels: ["security"],
            roles: ["review"],
            keywords: [],
            minDurationMs: 120_000,
            maxDurationMs: null,
            eventScope: "task.completed",
            action: "tone",
            toneId: "bell.task.completed.long",
            packId: null,
          },
        ],
      },
    },
  };
}

let devicePrefsValues: Record<string, unknown> = createInitialDevicePrefsValues();
const parsedSettingsCache = new Map<string, { version: number; schema: ZodType; value: unknown }>();
export function useSettings<Schema extends ZodType>(
  definition: SettingsDefinition<Schema>,
): SettingsState<Schema> {
  const currentVersion = useSyncExternalStore(subscribe, () => version);
  const id = definition.id;
  const cached = parsedSettingsCache.get(id);
  let parsed: unknown;
  if (cached && cached.version === currentVersion && cached.schema === definition.schema) {
    parsed = cached.value;
  } else {
    parsed = definition.schema.parse(devicePrefsValues[id] ?? {});
    parsedSettingsCache.set(id, {
      version: currentVersion,
      schema: definition.schema,
      value: parsed,
    });
  }
  return {
    status: "ready",
    revision: "1",
    values: parsed,
    saving: false,
    saveError: null,
    save: async (nextValues: unknown) => {
      devicePrefsValues[id] = nextValues;
      parsedSettingsCache.delete(id);
      emit();
      if (id === "team-bots") {
        notifyTeamBotsChanged();
      }
      return true;
    },
    reload: async () => {},
    reset: async () => {
      delete devicePrefsValues[id];
      parsedSettingsCache.delete(id);
      emit();
      return true;
    },
  } as SettingsState<Schema>;
}

const rpcHandlerCache = new Map<string, (input?: unknown) => Promise<unknown>>();

export function useRpc(contract: { name: string }): (input?: unknown) => Promise<unknown> {
  const existing = rpcHandlerCache.get(contract.name);
  if (existing) {
    return existing;
  }
  const fn = async (input?: unknown) => {
    const hostId =
      input && typeof input === "object" && "hostId" in input && typeof input.hostId === "string"
        ? input.hostId
        : "mac-studio-01";
    switch (contract.name) {
      case "team_collab.roster.status.request":
        return {
          members: SHOWCASE_ROSTER_MEMBERS,
          policies: buildShowcaseSidebarSnapshot(hostId).policies,
          discoveredAccounts: [],
          discoveredSshKeys: [],
          detectedServerHint: null,
        };
      case "team_collab.sidebar.snapshot.request": {
        const snap = buildShowcaseSidebarSnapshot(hostId);
        const stored = previewMemberPrefsByHost.get(hostId);
        return stored ? { ...snap, memberPrefs: Array.from(stored.values()) } : snap;
      }
      case "team_collab.sidebar.member_prefs.set.request": {
        const req = input as { prefs?: MemberSyncedPreferences } | undefined;
        if (!req?.prefs) {
          throw new Error("Missing member prefs payload");
        }
        return { prefs: savePreviewMemberPrefs(hostId, req.prefs) };
      }
      case "team_collab.triage.snapshot.request":
        return buildShowcaseTriageSnapshot(hostId);
      case "team_collab.usage.query.request":
        return buildShowcaseUsageOutput(hostId);
      case "team_collab.audit.query.request":
        return buildShowcaseAuditOutput(hostId);
      case "team_collab.handoff.detail.request":
        return SHOWCASE_HANDOFF_DETAIL;
      case "team_collab.bots.progress_report_read.request": {
        const req = (input ?? {}) as { botId?: string; fileName?: string };
        const fileName = req.fileName || SHOWCASE_PROGRESS_REPORT_CARD_DATA.fileName;
        return {
          found: true,
          markdown: SHOWCASE_PROGRESS_REPORT_MARKDOWN,
          updatedAt: SHOWCASE_PROGRESS_REPORT_CARD_DATA.generatedAt,
          fileName,
          localPath: `/Users/dev/.paseo/plugin-data/team-collab/bots/${req.botId || "release-conductor"}/reports/${fileName}`,
        };
      }
      case "team_collab.naming.status.request":
        return {
          agentRenameChannel: "cli",
          cliAvailable: true,
          cliPathPreview: "/opt/homebrew/bin/paseo",
          sdkSupportsAgentTitle: false,
          daemonProviders: [
            { provider: "gemini", model: "gemini-4-hydrogen", thinkingOptionId: null },
          ],
          availableModels: [
            {
              provider: "gemini",
              providerLabel: "Gemini",
              model: "gemini-4-hydrogen",
              modelLabel: "Gemini 4 Hydrogen",
            },
            {
              provider: "codex",
              providerLabel: "Codex",
              model: "gpt-5.4",
              modelLabel: "GPT-5.4",
            },
          ],
          projects: SHOWCASE_PROJECTS.map((p) => ({
            id: p.id,
            displayName: p.displayName,
            rootPath: p.rootPath,
          })),
        };
      case "team_collab.naming.preview.request": {
        const previewIn = (input ?? {}) as {
          target?: "workspace" | "agent";
          settingsDraft?: { workspace?: { template?: string }; agent?: { template?: string } };
        };
        const target = previewIn.target === "agent" ? "agent" : "workspace";
        const tpl =
          target === "agent"
            ? (previewIn.settingsDraft?.agent?.template ?? "[{role}] {action}")
            : (previewIn.settingsDraft?.workspace?.template ?? "[{owner}] {action}");
        return {
          title: renderNamingTemplate(
            tpl,
            {
              owner: "Alice Chen",
              ownerId: "alice",
              team: "fe",
              project: "storefront",
              branch: "fix/oauth-timeout",
              issue: "#412",
              role: "architect",
              date: new Date().toISOString().slice(0, 10),
              action: "修复 OAuth 登录回调超时",
              module: "Auth",
              summary: "处理令牌刷新超时异常",
              type: "修复",
            },
            target,
          ),
          slots: { action: "修复 OAuth 登录回调超时", module: "Auth", type: "修复" },
          sourceKind: "llm",
          usedLlm: true,
          modelUsed: "gemini/gemini-4-hydrogen",
          durationMs: 420,
          degradedReason: null,
        };
      }
      case "team_collab.model_routing.pool.inspect.request":
        return buildShowcaseModelRoutingPoolInspect();
      case "team_collab.model_routing.preview.request":
        return buildShowcaseModelRoutingPreview(
          (input ?? {}) as Parameters<typeof buildShowcaseModelRoutingPreview>[0],
        );
      case CLIENT_NOTIFICATION_FILTER_GET_RPC:
      case CLIENT_NOTIFICATION_FILTER_SET_RPC:
        return {
          supported: false,
          clientId: null,
          filter: DEFAULT_CLIENT_NOTIFICATION_FILTER,
        };
      default:
        return {};
    }
  };
  rpcHandlerCache.set(contract.name, fn);
  return fn;
}

export function getPaseoClient(hostId = "mac-studio-01") {
  const providerSnap = {
    entries: [
      {
        provider: "claude",
        label: "Claude",
        models: [
          { id: "claude-sonnet-4-5", label: "Sonnet 4.5" },
          { id: "claude-opus-4-5", label: "Opus 4.5" },
        ],
      },
      {
        provider: "codex",
        label: "Codex",
        models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
      },
      {
        provider: "gemini",
        label: "Gemini",
        models: [{ id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" }],
      },
    ],
  };

  return {
    workspaces: {
      list: async () => ({
        entries: toShowcaseWorkspaces().filter((w) => w.hostId === hostId),
        pageInfo: { hasMore: false, nextCursor: null },
        subscription: {
          subscribe: () => () => {},
          release: async () => {},
        },
      }),
      archive: async (_workspaceId: string) => ({ archivedAt: new Date().toISOString() }),
      subscribe: (_opts: unknown, cb: (evt: unknown) => void) => {
        const list = toShowcaseWorkspaces().filter((w) => w.hostId === hostId);
        queueMicrotask(() => cb({ type: "snapshot", entries: list }));
        return { close: () => {}, release: async () => {} };
      },
      ref: (_id: string) => ({
        setMetadata: async () => {},
        setTitle: async () => {},
        archive: async () => ({ archivedAt: new Date().toISOString() }),
        rename: async () => {},
      }),
    },
    agents: {
      list: async () => ({
        entries: toShowcaseAgents().filter((a) => a.hostId === hostId),
        pageInfo: { hasMore: false, nextCursor: null },
        subscription: {
          subscribe: () => () => {},
          release: async () => {},
        },
      }),
      subscribe: (_opts: unknown, cb: (evt: unknown) => void) => {
        const list = toShowcaseAgents().filter((a) => a.hostId === hostId);
        queueMicrotask(() => cb({ type: "snapshot", entries: list }));
        return { close: () => {}, release: async () => {} };
      },
      ref: (_id: string) => ({
        refresh: async () => ({}),
        sendPrompt: async () => {},
        respondToPermission: async () => {},
      }),
    },
    providers: {
      list: async () => providerSnap,
      snapshot: async () => providerSnap,
      subscribe: () => () => {},
    },
  };
}

export async function openExternalUrl(_url: string): Promise<void> {}

export function useNewWorkspace() {
  return {
    host: { id: "mac-studio-01", label: "mac-studio-01" },
    project: null,
    isolation: "worktree" as const,
    baseRef: null,
    branch: null,
    metadata: {},
    setMetadata: async () => {},
    setIsolation: async () => {},
    setBaseRef: async () => {},
    setBranch: async () => {},
  };
}

export function useComposer() {
  return {
    context: "agent" as const,
    prompt: "",
    attachments: [],
    agent: {
      provider: "claude",
      model: null,
      mode: null,
      thinking: null,
      options: {},
      metadata: {},
    },
    setPrompt: () => {},
    insertText: () => {},
    focus: async () => {},
    addAttachment: () => {},
    removeAttachment: () => {},
    setProvider: async () => {},
    setModel: async () => {},
    setMode: async () => {},
    setThinking: async () => {},
    setOptions: async () => {},
    setMetadata: async () => {},
  };
}

export function useComposers() {
  return [useComposer()];
}

export function resetPreviewHostState(): void {
  devicePrefsValues = createInitialDevicePrefsValues();
  parsedSettingsCache.clear();
  hostsInitialized = false;
  previewBotNavigationHandler = null;
  previewBotGraphNavigationHandler = null;
  rpcHandlerCache.clear();
  const g = globalThis as {
    __ccPreviewTriageState?: CcPreviewTriageState;
    __ccPreviewTaskOverrides?: Map<string, unknown>;
    __ccPreviewSettledThreads?: Set<string>;
  };
  delete g.__ccPreviewTriageState;
  delete g.__ccPreviewTaskOverrides;
  delete g.__ccPreviewSettledThreads;
  emit();
}

interface CcPreviewTriageState {
  pinnedById: Map<string, string | null>;
  archivedIds: Set<string>;
  canceledDelegationIds: Set<string>;
  nudgeCooldownUntil: Map<string, number>;
}

function getCcPreviewTriageState(): CcPreviewTriageState {
  const g = globalThis as { __ccPreviewTriageState?: CcPreviewTriageState };
  if (!g.__ccPreviewTriageState) {
    g.__ccPreviewTriageState = {
      pinnedById: new Map<string, string | null>([["thr-cc-gen-76", "2026-12-30T10:00:00.000Z"]]),
      archivedIds: new Set<string>(),
      canceledDelegationIds: new Set<string>(),
      nudgeCooldownUntil: new Map<string, number>(),
    };
  }
  return g.__ccPreviewTriageState;
}

function buildCcPreviewBotThreads(
  topo: ReturnType<typeof buildShowcaseBotTopology>,
  botId: string,
  state: CcPreviewTriageState,
): BotThreadSummary[] {
  const baseMs = Date.parse(topo.generatedAt);
  const rawThreads = (topo.threads ?? []).filter(
    (thr) => thr.botId === botId && !state.archivedIds.has(thr.threadId),
  );
  return rawThreads.map((thr) => {
    const pinnedOverride = state.pinnedById.has(thr.threadId)
      ? (state.pinnedById.get(thr.threadId) ?? null)
      : null;
    const isSettledDelegation =
      thr.kind === "delegation" && thr.lifecycleState === "ready_to_archive";
    return {
      threadId: thr.threadId,
      botId: thr.botId,
      agentId: thr.agentId,
      title: thr.title,
      isPrimary: thr.isPrimary,
      createdByMemberId: "acme-owner",
      createdAt: thr.lastActivityAt,
      lastActivityAt: thr.lastActivityAt,
      archivedAt: null,
      archivedReason: null,
      kind: thr.kind,
      pinnedAt: pinnedOverride,
      delegationSettledAt: isSettledDelegation
        ? new Date(Math.min(baseMs, Date.parse(thr.lastActivityAt))).toISOString()
        : null,
      liveStatus: thr.runtimeStatus,
    };
  });
}
