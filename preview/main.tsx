import { Component, createElement, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Keyboard, Pressable, ScrollView, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type {
  PluginHostNavigationActions,
  PluginHostProps,
  PluginSidebarViewProps,
} from "@getpaseo/plugin/client";
import logoSvgUrl from "../assets/logo.svg";
import { BotDelegationTimelineCard } from "../client/bot-delegation-timeline-card";
import { BotEditorModal } from "../client/bot-editor-modal";
import { BotGraphScreen } from "../client/bot-graph-screen";
import { BotLearningTab } from "../client/bot-learning-tab";
import { BotTasksScreen } from "../client/bot-tasks-screen";
import { BotWorkbenchScreen } from "../client/bot-workbench-screen";
import { HandoffPanel } from "../client/handoff-panel";
import { ProgressReportCard } from "../client/progress-report-card";
import { getCachedBotName, setActiveTeamCollabBot } from "../client/host-registry";
import { getSharedNavHistory } from "../client/sidebar-history";
import { TeamCollabSettingsScreen } from "../client/settings-screen";
import { TeamCollabSidebar } from "../client/sidebar-view";
import { TeamUsageScreen } from "../client/usage-screen";
import { updateBotWorkbenchShowHiddenBots, updateSidebarPreferences } from "../client/web";
import {
  getPreviewTheme,
  initShowcaseHostRegistry,
  setPreviewBotGraphNavigationHandler,
  setPreviewBotNavigationHandler,
  setPreviewBotTasksNavigationHandler,
} from "./host";
import {
  TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND,
  TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION,
  type BotGraphViewMode,
  type BotTaskListDirection,
} from "../shared/contracts";
import {
  TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
  TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
} from "../shared/delegation-card-model";
import {
  buildShowcaseCrossHostProbe,
  SHOWCASE_BOTS,
  SHOWCASE_DELEGATION_CARD_SCENARIOS,
  SHOWCASE_HANDOFF_DETAIL,
  SHOWCASE_MEMBERS,
  SHOWCASE_NAV_HISTORY_ENTRIES,
  SHOWCASE_PROGRESS_REPORT_CARD_DATA,
} from "./showcase";
import { Icon } from "./ui";

Reflect.set(globalThis, "global", globalThis);
initShowcaseHostRegistry();

const win = Reflect.get(globalThis, "window") as { location: { search: string } } | undefined;
const ALLOWED_VIEWS = new Set([
  "sidebar",
  "bots",
  "bot-editor",
  "bot-learning",
  "bot-graph",
  "office",
  "bot-tasks",
  "delegation-card",
  "progress-report",
  "handoff",
  "board",
  "triage",
  "ledger",
  "audit",
  "settings",
  "logo",
]);
const search = new URLSearchParams(win?.location.search ?? "");
const rawView = search.get("view");
const view = rawView && ALLOWED_VIEWS.has(rawView) ? rawView : null;
const activeTheme: PluginTheme = getPreviewTheme();
const rawWidth = Number(search.get("width"));
const sidebarWidth =
  Number.isFinite(rawWidth) && rawWidth >= 240 && rawWidth <= 520 ? Math.round(rawWidth) : 390;
const activeBotParam = search.get("activeBot")?.trim() || null;
const botIdParam = search.get("botId")?.trim() || null;
const editBotIdParam = search.get("editBotId")?.trim() || null;
const expandRoutingParam = search.get("expandRouting") === "1";
const threadIdParam = search.get("threadId")?.trim() || null;
const compactParam = search.get("compact") === "1";
const rawPlatformParam = search.get("platform")?.trim() || "";
let platformParam: "ios" | "android" | "web" = compactParam ? "ios" : "web";
if (rawPlatformParam === "ios" || rawPlatformParam === "android" || rawPlatformParam === "web") {
  platformParam = rawPlatformParam;
}
const keyboardParam = search.get("keyboard") === "1";
const showHiddenBotsParam = search.get("showHiddenBots") === "1";
const inspectorTabParam = search.get("inspectorTab")?.trim() || null;
const tasksDirectionRaw = search.get("tasksDirection")?.trim() || null;
const tasksDirectionParam: BotTaskListDirection | undefined =
  tasksDirectionRaw === "outbound" || tasksDirectionRaw === "received"
    ? tasksDirectionRaw
    : undefined;
const graphTabParam: BotGraphViewMode =
  search.get("tab")?.trim() === "task_flow" ? "task_flow" : "topology";
const graphViewModeRaw = search.get("viewMode")?.trim() || null;
let graphViewModeParam: "indicator" | "office" | null = null;
if (graphViewModeRaw === "indicator" || graphViewModeRaw === "office") {
  graphViewModeParam = graphViewModeRaw;
} else if (view === "office") {
  graphViewModeParam = "office";
}
const ecoViewRaw = search.get("ecoView")?.trim() || null;
const ecoViewParam: "list" | "map" | null =
  ecoViewRaw === "list" || ecoViewRaw === "map" ? ecoViewRaw : null;
const livePaneRaw = search.get("livePane")?.trim() || null;
let livePaneParam: "tasks" | "eco" | "flow" | "office" | null = null;
if (livePaneRaw === "tasks") livePaneParam = "tasks";
else if (livePaneRaw === "eco" || livePaneRaw === "views") livePaneParam = "eco";
else if (livePaneRaw === "flow" || livePaneRaw === "hierarchy") livePaneParam = "flow";
else if (livePaneRaw === "office") livePaneParam = "office";
const mobileMenuParam = search.get("mobileMenu") === "1";
const show30dParam = search.get("show30d") === "1";
if (show30dParam) {
  updateSidebarPreferences({ botGraphShowHistory30d: true });
}
const graphRootTaskParam = search.get("rootTaskId")?.trim() || null;
const graphRootTaskIdsRaw = search.get("rootTaskIds")?.trim() || "";
const graphRootTaskIdsParam = graphRootTaskIdsRaw
  ? graphRootTaskIdsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .join(",")
  : "";
const graphTaskIdParam = search.get("taskId")?.trim() || null;
const focusTaskIdParam = search.get("focusTaskId")?.trim() || null;
const hostIdParam = search.get("hostId")?.trim() || null;
const proposalIdParam = search.get("proposalId")?.trim() || null;
const learningModeParam = search.get("mode")?.trim() === "history" ? "history" : null;
const groupByParam = search.get("groupBy")?.trim() || null;
const seedNavHistoryParam = search.get("seedNavHistory") === "1";
const openNavHistoryParam = search.get("openNavHistory") === "1";
if (seedNavHistoryParam) {
  const nav = getSharedNavHistory();
  nav.clear();
  SHOWCASE_NAV_HISTORY_ENTRIES.forEach((entry) => {
    nav.visit(entry);
  });
  // Step back once so both Back (with source pill) and Forward buttons are active in screenshots.
  nav.back();
}
if (view === "sidebar") {
  let nextGroupBy: "owner" | "bot" | "status" = "owner";
  if (groupByParam === "bot") nextGroupBy = "bot";
  else if (groupByParam === "status") nextGroupBy = "status";
  updateSidebarPreferences({ groupBy: nextGroupBy });
  updateBotWorkbenchShowHiddenBots(showHiddenBotsParam);
}
if (activeBotParam) {
  const matchedBot = SHOWCASE_BOTS.find((item) => item.bot.id === activeBotParam);
  if (matchedBot) {
    setActiveTeamCollabBot({
      hostId: matchedBot.hostId,
      botId: matchedBot.bot.id,
      threadId: matchedBot.threads[0]?.threadId,
    });
  }
}

const doc = Reflect.get(globalThis, "document") as {
  body: { style: { background: string } };
  getElementById(id: string): object | null;
};
doc.body.style.background = view === "logo" ? "transparent" : activeTheme.colors.surface0;

if (keyboardParam) {
  const originalAddListener = Keyboard.addListener?.bind(Keyboard);
  const listenersByEvent = new Map<string, Set<() => void>>();
  Keyboard.addListener = ((eventName: string, handler: () => void) => {
    let bucket = listenersByEvent.get(eventName);
    if (!bucket) {
      bucket = new Set();
      listenersByEvent.set(eventName, bucket);
    }
    bucket.add(handler);
    const nativeSub = originalAddListener ? originalAddListener(eventName as never, handler) : null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (eventName === "keyboardDidShow") {
      timer = setTimeout(() => {
        timer = null;
        if (listenersByEvent.get("keyboardDidShow")?.has(handler)) {
          handler();
        }
      }, 30);
    }
    return {
      remove: () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        listenersByEvent.get(eventName)?.delete(handler);
        nativeSub?.remove?.();
      },
    };
  }) as typeof Keyboard.addListener;
}

let layoutHeight = 820;
if (compactParam) {
  layoutHeight = keyboardParam ? 540 : 844;
}

const desktopLayout: PluginHostProps["layout"] = {
  compact: compactParam,
  platform: platformParam,
  width: compactParam ? 390 : 1280,
  height: layoutHeight,
} as unknown as PluginHostProps["layout"];

const sidebarLayout: PluginHostProps["layout"] = {
  compact: compactParam,
  platform: platformParam,
  width: sidebarWidth,
  height: 860,
} as unknown as PluginHostProps["layout"];

const sidebarNavigation: PluginSidebarViewProps["navigation"] = {
  openWorkspace: () => {},
  openAgent: () => {},
  openTerminal: () => {},
  openProject: () => {},
};

const hostNavigation: PluginHostNavigationActions = {
  openWorkspace: () => {},
  openAgent: () => {},
};

const macHost: PluginHostProps["host"] = {
  id: "mac-studio-01",
  label: "mac-studio-01",
};

function SingleView({
  activeView,
  botParams,
  graphParams,
  tasksParams,
}: {
  activeView: string;
  botParams?: {
    hostId: string;
    botId: string;
    botName?: string;
    threadId?: string;
    inspectorTab?: string;
    tasksDirection?: BotTaskListDirection;
    focusTaskId?: string;
  };
  graphParams?: {
    hostId: string;
    tab?: string;
    viewMode?: string;
    ecoView?: string;
    livePane?: string;
    mobileMenu?: string;
    rootTaskId?: string;
    rootTaskIds?: string;
    taskId?: string;
    focusBotId?: string;
  };
  tasksParams?: {
    hostId: string;
    botId?: string;
    direction?: BotTaskListDirection;
    focusTaskId?: string;
    actorMemberId?: string;
  };
}) {
  if (activeView === "bot-editor") {
    const matchedEditBot = editBotIdParam
      ? (SHOWCASE_BOTS.find((item) => item.bot.id === editBotIdParam) ?? null)
      : null;
    if (matchedEditBot) {
      return (
        <View style={{ flex: 1, height: "100%", backgroundColor: activeTheme.colors.surface0 }}>
          <BotWorkbenchScreen
            theme={activeTheme}
            layout={desktopLayout}
            host={macHost}
            params={{
              hostId: matchedEditBot.hostId,
              botId: matchedEditBot.bot.id,
              botName: matchedEditBot.bot.name,
              inspectorTab: "general",
            }}
            navigation={hostNavigation}
          />
        </View>
      );
    }
    return (
      <View style={{ flex: 1, height: "100%", backgroundColor: activeTheme.colors.surface0 }}>
        <BotEditorModal
          open
          onOpenChange={() => {}}
          theme={activeTheme}
          actorMemberId="alice"
          defaultHostId="mac-studio-01"
          initialTemplateId="custom"
        />
      </View>
    );
  }

  if (activeView === "delegation-card") {
    const delegationLayout = compactParam
      ? { compact: true, platform: "web" as const }
      : desktopLayout;
    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: activeTheme.colors.surface0 }}
        contentContainerStyle={{
          padding: compactParam ? 12 : 24,
          maxWidth: compactParam ? 390 : 760,
          width: "100%",
          alignSelf: "center",
          gap: 12,
        }}
      >
        {SHOWCASE_DELEGATION_CARD_SCENARIOS.map((scenario) => (
          <View key={scenario.id} testID={`preview-delegation-${scenario.id}`} style={{ gap: 4 }}>
            <BotDelegationTimelineCard
              theme={activeTheme}
              layout={delegationLayout}
              host={macHost}
              agentId="ag-acme-main"
              hostId="mac-studio-01"
              actorMemberId="alice"
              navigation={hostNavigation}
              timestamp={new Date()}
              initialTaskDetail={scenario.detail}
              initialFetchError={Boolean(scenario.fetchError)}
              initialPermission={scenario.permission ?? null}
              initialOwner={scenario.owner ?? null}
              defaultExpanded={scenario.defaultExpanded}
              defaultConfirmCancel={Boolean(scenario.defaultConfirmCancel)}
              defaultShowRawCall={Boolean(scenario.defaultShowRawCall)}
              initialNudgeCooldownMs={scenario.initialNudgeCooldownMs ?? 0}
              fetchDelegation={async ({ delegationId }) => ({
                found: true,
                delegation: null,
                task: null,
                canEdit: true,
                canCancel: !scenario.detail?.task.completedAt,
                canNudge: !scenario.detail?.task.completedAt,
                ...(delegationId === "del_acme_err_04" ? { found: false } : {}),
              })}
              nudgeDelegation={async () => ({
                ok: true,
                found: true,
                delegation: null,
                action: "nudged" as const,
                delivered: true,
              })}
              cancelDelegation={async () => ({
                ok: true,
                found: true,
                delegation: null,
                canceled: true,
                alreadyTerminal: false,
              })}
              item={{
                type: "plugin",
                kind: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
                version: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
                data: scenario.data,
              }}
            />
          </View>
        ))}
      </ScrollView>
    );
  }

  if (activeView === "progress-report") {
    return (
      <View
        style={{
          flex: 1,
          padding: 16,
          maxWidth: compactParam ? 390 : 960,
          backgroundColor: activeTheme.colors.surface0,
        }}
      >
        <ProgressReportCard
          theme={activeTheme}
          layout={desktopLayout}
          host={macHost}
          agentId="ag-bot-conductor"
          hostId="mac-studio-01"
          actorMemberId="alice"
          timestamp={new Date(SHOWCASE_PROGRESS_REPORT_CARD_DATA.generatedAt)}
          item={{
            type: "plugin",
            kind: TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND,
            version: TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION,
            data: SHOWCASE_PROGRESS_REPORT_CARD_DATA,
          }}
        />
      </View>
    );
  }

  if (activeView === "bot-learning") {
    return (
      <View style={{ flex: 1, height: "100%", backgroundColor: activeTheme.colors.surface0 }}>
        <BotLearningTab
          theme={activeTheme}
          layout={desktopLayout}
          host={macHost}
          params={{
            actorMemberId: "alice",
            ...(hostIdParam ? { hostId: hostIdParam } : {}),
            ...(botIdParam ? { botId: botIdParam } : {}),
            ...(proposalIdParam ? { proposalId: proposalIdParam } : {}),
            ...(learningModeParam ? { mode: learningModeParam } : {}),
          }}
          navigation={hostNavigation}
        />
      </View>
    );
  }

  if (activeView === "bot-graph" || activeView === "office") {
    const baseGraph = graphParams ?? {
      hostId: "mac-studio-01",
      tab: activeView === "office" ? "topology" : graphTabParam,
      ...(graphViewModeParam ? { viewMode: graphViewModeParam } : {}),
      ...(ecoViewParam ? { ecoView: ecoViewParam } : {}),
      ...(livePaneParam ? { livePane: livePaneParam } : {}),
      ...(mobileMenuParam ? { mobileMenu: "1" } : {}),
      ...(graphRootTaskParam ? { rootTaskId: graphRootTaskParam } : {}),
      ...(graphRootTaskIdsParam ? { rootTaskIds: graphRootTaskIdsParam } : {}),
      ...(graphTaskIdParam ? { taskId: graphTaskIdParam } : {}),
    };
    const resolvedGraph =
      activeView === "office" ? { ...baseGraph, tab: "topology", viewMode: "office" } : baseGraph;
    return (
      <View style={{ flex: 1, height: "100%", backgroundColor: activeTheme.colors.surface0 }}>
        <BotGraphScreen
          theme={activeTheme}
          layout={desktopLayout}
          host={macHost}
          params={resolvedGraph}
          navigation={hostNavigation}
        />
      </View>
    );
  }

  if (activeView === "bot-tasks") {
    const resolvedTasks = tasksParams ?? {
      hostId: "mac-studio-01",
      actorMemberId: "alice",
      ...(botIdParam ? { botId: botIdParam } : {}),
      ...(tasksDirectionParam ? { direction: tasksDirectionParam } : {}),
      ...(focusTaskIdParam ? { focusTaskId: focusTaskIdParam } : {}),
    };
    return (
      <View style={{ flex: 1, height: "100%", backgroundColor: activeTheme.colors.surface0 }}>
        <BotTasksScreen
          theme={activeTheme}
          layout={desktopLayout}
          host={macHost}
          params={resolvedTasks}
          navigation={hostNavigation}
        />
      </View>
    );
  }

  if (activeView === "bots") {
    const matchedParamBot = botIdParam
      ? SHOWCASE_BOTS.find((item) => item.bot.id === botIdParam)
      : null;
    const baseTarget = matchedParamBot
      ? {
          hostId: matchedParamBot.hostId,
          botId: matchedParamBot.bot.id,
          botName: matchedParamBot.bot.name,
        }
      : (botParams ?? {
          hostId: "mac-studio-01",
          botId: "release-conductor",
          botName:
            SHOWCASE_BOTS.find((item) => item.bot.id === "release-conductor")?.bot.name ??
            undefined,
        });
    const resolvedTarget = {
      ...baseTarget,
      ...(threadIdParam && !botParams?.threadId ? { threadId: threadIdParam } : {}),
      ...(inspectorTabParam && !botParams?.inspectorTab ? { inspectorTab: inspectorTabParam } : {}),
      ...(tasksDirectionParam && !botParams?.tasksDirection
        ? { tasksDirection: tasksDirectionParam }
        : {}),
    };
    const simulatedHeaderTitle =
      resolvedTarget.botName?.trim() ||
      getCachedBotName(resolvedTarget.hostId, resolvedTarget.botId) ||
      "Team Bot Workbench";
    return (
      <View style={{ flex: 1, height: "100%", backgroundColor: activeTheme.colors.surface0 }}>
        {compactParam ? (
          <View
            testID="preview-simulated-compact-header"
            style={{
              height: 60,
              paddingTop: 12,
              paddingHorizontal: 12,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              backgroundColor: activeTheme.colors.surface1,
              borderBottomWidth: 1,
              borderBottomColor: activeTheme.colors.border,
            }}
          >
            <Icon name="ChevronLeft" size={18} color={activeTheme.colors.foreground} />
            <Text
              numberOfLines={1}
              style={{
                flex: 1,
                fontSize: 16,
                fontWeight: "600",
                color: activeTheme.colors.foreground,
              }}
            >
              {simulatedHeaderTitle}
            </Text>
          </View>
        ) : null}
        <View style={{ flex: 1, minHeight: 0 }}>
          <BotWorkbenchScreen
            theme={activeTheme}
            layout={desktopLayout}
            host={macHost}
            params={resolvedTarget}
            navigation={hostNavigation}
          />
        </View>
      </View>
    );
  }

  if (activeView === "sidebar") {
    return (
      <View
        style={{
          width: sidebarWidth,
          height: "100%",
          backgroundColor: activeTheme.colors.surface0,
          borderRightWidth: 1,
          borderRightColor: activeTheme.colors.border,
        }}
      >
        <TeamCollabSidebar
          theme={activeTheme}
          layout={sidebarLayout}
          active={{
            workspace: {
              kind: "workspace",
              hostId: "mac-studio-01",
              id: "ws-apple-pay",
              key: JSON.stringify(["mac-studio-01", "ws-apple-pay"]),
            },
            agent: null,
          }}
          navigation={sidebarNavigation}
          dismiss={() => {}}
        />
      </View>
    );
  }

  if (activeView === "handoff") {
    return (
      <View style={{ flex: 1, height: "100%", backgroundColor: activeTheme.colors.surface0 }}>
        <HandoffPanel
          workspaceId="ws-offline-sync"
          hostId="linux-runner-eu"
          theme={activeTheme}
          layout={desktopLayout}
          navigation={hostNavigation}
          initialDetail={SHOWCASE_HANDOFF_DETAIL}
          rosterMembersOverride={SHOWCASE_MEMBERS}
          actingMemberIdOverride="alice"
          compatibleHostsOverride={[
            { hostId: "mac-studio-01", hostLabel: "mac-studio-01", supportsBinaryPayloads: true },
          ]}
          initialProbe={buildShowcaseCrossHostProbe("linux-runner-eu")}
        />
      </View>
    );
  }

  if (
    activeView === "board" ||
    activeView === "triage" ||
    activeView === "ledger" ||
    activeView === "audit"
  ) {
    return (
      <View style={{ flex: 1, height: "100%", backgroundColor: activeTheme.colors.surface0 }}>
        <TeamUsageScreen
          key={activeView}
          theme={activeTheme}
          layout={desktopLayout}
          host={macHost}
          params={{ tab: activeView }}
          navigation={hostNavigation}
          onOpenSettings={() => {}}
        />
      </View>
    );
  }

  if (activeView === "settings") {
    return (
      <View style={{ flex: 1, height: "100%", backgroundColor: activeTheme.colors.surface0 }}>
        <TeamCollabSettingsScreen
          theme={activeTheme}
          layout={desktopLayout}
          host={macHost}
          navigation={hostNavigation}
          defaultExpandRouting={expandRoutingParam}
          onOpenUsage={() => {}}
        />
      </View>
    );
  }

  // Logo rasterization stage (transparent background, exact 512x512)
  return (
    <View
      testID="logo-stage"
      style={{
        width: 512,
        height: 512,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {createElement("img", { src: logoSvgUrl, width: 512, height: 512, alt: "Team Collab logo" })}
    </View>
  );
}

const DEMO_TABS = [
  { id: "board", label: "Flow Board" },
  { id: "sidebar", label: "Team Sidebar" },
  { id: "bots", label: "Team Bots" },
  { id: "bot-editor", label: "Create Bot" },
  { id: "bot-learning", label: "Learning Proposals" },
  { id: "bot-graph", label: "Bot Graph" },
  { id: "office", label: "Virtual Office" },
  { id: "bot-tasks", label: "Bot Tasks" },
  { id: "handoff", label: "Handoff Panel" },
  { id: "triage", label: "Live Triage" },
  { id: "ledger", label: "Usage Ledger" },
  { id: "audit", label: "Audit Log" },
  { id: "settings", label: "Settings & Naming" },
] as const;

function PreviewApp() {
  const [tab, setTab] = useState<string>(
    view ?? (search.get("officeScenario")?.trim() ? "office" : "board"),
  );
  useEffect(() => {
    if (!openNavHistoryParam) return;
    const g = globalThis as {
      document?: { querySelector(selector: string): { click?(): void } | null };
    };
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tryOpen = () => {
      const btn = g.document?.querySelector('[data-testid="bot-workbench-nav-menu-btn"]');
      if (btn?.click) {
        btn.click();
        return;
      }
      attempts += 1;
      if (attempts < 15) {
        timer = setTimeout(tryOpen, 40);
      }
    };
    timer = setTimeout(tryOpen, 40);
    return () => {
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, []);
  const [botTarget, setBotTarget] = useState<{
    hostId: string;
    botId: string;
    botName?: string;
    threadId?: string;
    inspectorTab?: string;
    tasksDirection?: BotTaskListDirection;
    focusTaskId?: string;
  }>({
    hostId: "mac-studio-01",
    botId: "release-conductor",
    botName:
      SHOWCASE_BOTS.find((item) => item.bot.id === "release-conductor")?.bot.name ?? undefined,
    ...(tasksDirectionParam ? { tasksDirection: tasksDirectionParam } : {}),
  });
  const officeScenarioParam = search.get("officeScenario")?.trim() || null;
  const initialGraphViewMode = graphViewModeParam ?? (officeScenarioParam ? "office" : null);
  const [graphTarget, setGraphTarget] = useState<{
    hostId: string;
    tab?: string;
    viewMode?: string;
    ecoView?: string;
    livePane?: string;
    mobileMenu?: string;
    rootTaskId?: string;
    rootTaskIds?: string;
    taskId?: string;
    focusBotId?: string;
  }>({
    hostId: "mac-studio-01",
    tab: view === "office" ? "topology" : graphTabParam,
    ...(initialGraphViewMode ? { viewMode: initialGraphViewMode } : {}),
    ...(ecoViewParam ? { ecoView: ecoViewParam } : {}),
    ...(livePaneParam ? { livePane: livePaneParam } : {}),
    ...(mobileMenuParam ? { mobileMenu: "1" } : {}),
    ...(graphRootTaskParam ? { rootTaskId: graphRootTaskParam } : {}),
    ...(graphRootTaskIdsParam ? { rootTaskIds: graphRootTaskIdsParam } : {}),
    ...(graphTaskIdParam ? { taskId: graphTaskIdParam } : {}),
  });
  const [tasksTarget, setTasksTarget] = useState<{
    hostId: string;
    botId?: string;
    direction?: BotTaskListDirection;
    focusTaskId?: string;
    actorMemberId?: string;
  }>({
    hostId: "mac-studio-01",
    actorMemberId: "alice",
    ...(botIdParam ? { botId: botIdParam } : {}),
    ...(tasksDirectionParam ? { direction: tasksDirectionParam } : {}),
    ...(focusTaskIdParam ? { focusTaskId: focusTaskIdParam } : {}),
  });

  setPreviewBotNavigationHandler((target) => {
    setBotTarget(target);
    setTab("bots");
  });
  setPreviewBotGraphNavigationHandler((target) => {
    setGraphTarget({
      hostId: target.hostId,
      ...(target.tab ? { tab: target.tab } : {}),
      ...(target.rootTaskId ? { rootTaskId: target.rootTaskId } : {}),
      ...(target.rootTaskIds?.length ? { rootTaskIds: target.rootTaskIds.join(",") } : {}),
      ...(target.taskId ? { taskId: target.taskId } : {}),
      ...(target.focusBotId ? { focusBotId: target.focusBotId } : {}),
    });
    setTab("bot-graph");
  });
  setPreviewBotTasksNavigationHandler((target) => {
    setTasksTarget({
      hostId: target.hostId,
      actorMemberId: "alice",
      ...(target.botId ? { botId: target.botId } : {}),
      ...(target.direction ? { direction: target.direction } : {}),
      ...(target.focusTaskId ? { focusTaskId: target.focusTaskId } : {}),
    });
    setTab("bot-tasks");
  });

  if (view) {
    return (
      <SingleView
        activeView={view}
        botParams={botTarget}
        graphParams={graphTarget}
        tasksParams={tasksTarget}
      />
    );
  }

  return (
    <View style={{ flex: 1, height: "100%", backgroundColor: activeTheme.colors.surface0 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 16,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderBottomColor: activeTheme.colors.border,
          backgroundColor: activeTheme.colors.surface1,
          flexWrap: "wrap",
        }}
      >
        <Text style={{ color: activeTheme.colors.foreground, fontWeight: "700", marginRight: 8 }}>
          Team Collab Interactive Preview (Acme Corp Sandbox)
        </Text>
        {DEMO_TABS.map((item) => {
          const active = tab === item.id;
          return (
            <Pressable
              key={item.id}
              onPress={() => setTab(item.id)}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 6,
                backgroundColor: active ? activeTheme.colors.accent : activeTheme.colors.surface2,
              }}
            >
              <Text
                style={{
                  color: active
                    ? activeTheme.colors.accentForeground
                    : activeTheme.colors.foregroundMuted,
                  fontSize: 12,
                  fontWeight: active ? "600" : "500",
                }}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
      <View style={{ flex: 1, minHeight: 0 }}>
        <SingleView
          activeView={tab}
          botParams={botTarget}
          graphParams={graphTarget}
          tasksParams={tasksTarget}
        />
      </View>
    </View>
  );
}

class PreviewErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return (
        <View style={{ padding: 16 }}>
          <Text style={{ color: "#f87171", fontFamily: "monospace" }}>
            {this.state.error.stack || this.state.error.message}
          </Text>
        </View>
      );
    }
    return this.props.children;
  }
}

createRoot(doc.getElementById("root")!).render(
  <PreviewErrorBoundary>
    <PreviewApp />
  </PreviewErrorBoundary>,
);
