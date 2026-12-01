import { Component, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Text, View } from "react-native";
import type {
  PluginHostNavigationActions,
  PluginHostProps,
  PluginSidebarViewProps,
} from "@getpaseo/plugin/client";
import logoSvgUrl from "../assets/logo.svg";
import { HandoffPanel } from "../client/handoff-panel";
import { TeamCollabSidebar } from "../client/sidebar-view";
import { TeamUsageScreen } from "../client/usage-screen";
import { initShowcaseHostRegistry, theme } from "./host";
import { buildShowcaseCrossHostProbe, SHOWCASE_HANDOFF_DETAIL, SHOWCASE_MEMBERS } from "./showcase";

Reflect.set(globalThis, "global", globalThis);
initShowcaseHostRegistry();

const win = Reflect.get(globalThis, "window") as { location: { search: string } } | undefined;
const search = new URLSearchParams(win?.location.search ?? "");
const view = search.get("view") ?? "sidebar";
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

function PreviewApp() {
  if (view === "sidebar") {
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

  if (view === "handoff") {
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

  if (view === "board" || view === "triage" || view === "ledger" || view === "audit") {
    return (
      <View style={{ flex: 1, height: "100%", backgroundColor: theme.colors.surface0 }}>
        <TeamUsageScreen
          theme={theme}
          layout={desktopLayout}
          host={macHost}
          params={{ tab: view }}
          navigation={hostNavigation}
          onOpenSettings={() => {}}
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
