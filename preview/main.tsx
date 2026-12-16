import { Component, createElement, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Pressable, Text, View } from "react-native";
import type {
  PluginHostNavigationActions,
  PluginHostProps,
  PluginSidebarViewProps,
} from "@getpaseo/plugin/client";
import logoSvgUrl from "../assets/logo.svg";
import { BotWorkbenchScreen } from "../client/bot-workbench-screen";
import { HandoffPanel } from "../client/handoff-panel";
import { TeamCollabSettingsScreen } from "../client/settings-screen";
import { TeamCollabSidebar } from "../client/sidebar-view";
import { TeamUsageScreen } from "../client/usage-screen";
import { initShowcaseHostRegistry, setPreviewBotNavigationHandler, theme } from "./host";
import { buildShowcaseCrossHostProbe, SHOWCASE_HANDOFF_DETAIL, SHOWCASE_MEMBERS } from "./showcase";

Reflect.set(globalThis, "global", globalThis);
initShowcaseHostRegistry();

const win = Reflect.get(globalThis, "window") as { location: { search: string } } | undefined;
const ALLOWED_VIEWS = new Set([
  "sidebar",
  "bots",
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
const doc = Reflect.get(globalThis, "document") as {
  body: { style: { background: string } };
  getElementById(id: string): object | null;
};
doc.body.style.background = view === "logo" ? "transparent" : theme.colors.surface0;

const desktopLayout: PluginHostProps["layout"] = {
  compact: false,
  platform: "web",
  width: 1280,
  height: 820,
} as unknown as PluginHostProps["layout"];

const sidebarLayout: PluginHostProps["layout"] = {
  compact: false,
  platform: "web",
  width: 390,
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
}: {
  activeView: string;
  botParams?: { hostId: string; botId: string; threadId?: string };
}) {
  if (activeView === "bots") {
    const resolvedTarget = botParams ?? { hostId: "mac-studio-01", botId: "release-conductor" };
    return (
      <View style={{ flex: 1, height: "100%", backgroundColor: theme.colors.surface0 }}>
        <BotWorkbenchScreen
          theme={theme}
          layout={desktopLayout}
          host={macHost}
          params={resolvedTarget}
          navigation={hostNavigation}
        />
      </View>
    );
  }

  if (activeView === "sidebar") {
    return (
      <View
        style={{
          width: 390,
          height: "100%",
          backgroundColor: theme.colors.surface0,
          borderRightWidth: 1,
          borderRightColor: theme.colors.border,
        }}
      >
        <TeamCollabSidebar
          theme={theme}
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
      <View style={{ flex: 1, height: "100%", backgroundColor: theme.colors.surface0 }}>
        <HandoffPanel
          workspaceId="ws-offline-sync"
          hostId="linux-runner-eu"
          theme={theme}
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
      <View style={{ flex: 1, height: "100%", backgroundColor: theme.colors.surface0 }}>
        <TeamUsageScreen
          key={activeView}
          theme={theme}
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
      <View style={{ flex: 1, height: "100%", backgroundColor: theme.colors.surface0 }}>
        <TeamCollabSettingsScreen
          theme={theme}
          layout={desktopLayout}
          host={macHost}
          navigation={hostNavigation}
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
  { id: "handoff", label: "Handoff Panel" },
  { id: "triage", label: "Live Triage" },
  { id: "ledger", label: "Usage Ledger" },
  { id: "audit", label: "Audit Log" },
  { id: "settings", label: "Settings & Naming" },
] as const;

function PreviewApp() {
  const [tab, setTab] = useState<string>(view ?? "board");
  const [botTarget, setBotTarget] = useState<{
    hostId: string;
    botId: string;
    threadId?: string;
  }>({
    hostId: "mac-studio-01",
    botId: "release-conductor",
  });

  setPreviewBotNavigationHandler((target) => {
    setBotTarget(target);
    setTab("bots");
  });

  if (view) {
    return <SingleView activeView={view} botParams={botTarget} />;
  }

  return (
    <View style={{ flex: 1, height: "100%", backgroundColor: theme.colors.surface0 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 16,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          flexWrap: "wrap",
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontWeight: "700", marginRight: 8 }}>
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
                backgroundColor: active ? theme.colors.accent : theme.colors.surface2,
              }}
            >
              <Text
                style={{
                  color: active ? theme.colors.accentForeground : theme.colors.foregroundMuted,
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
        <SingleView activeView={tab} botParams={botTarget} />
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
