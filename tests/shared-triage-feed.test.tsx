import React, { act } from "react";
import TestRenderer from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamCollabTriageSnapshotOutput } from "../shared/contracts.js";

const mockHostsState: Array<{ serverId: string; label: string; status: string }> = [];

vi.mock("@getpaseo/plugin/client", () => ({
  getPaseoClient: () => ({
    workspaces: {
      list: async () => ({
        entries: [],
        pageInfo: { hasNextPage: false, endCursor: null },
        subscription: { subscribe: () => () => {}, release: async () => {} },
      }),
    },
    providers: {
      snapshot: async () => ({ providers: [] }),
      subscribe: () => () => {},
    },
  }),
  useHosts: () => [...mockHostsState],
  useProjects: () => [],
  useWorkspaces: () => [],
  useAgents: () => [],
  useSettings: undefined,
}));

import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import {
  resetRemoteWorkspacesForTests,
  useAggregatedSidebarWorkspaces,
  type AggregatedSidebarData,
} from "../client/remote-workspaces.js";
import { notifyRosterUpdated } from "../client/workspace-store.js";

function makeTriageSnapshot(hostId: string, revision: string): TeamCollabTriageSnapshotOutput {
  return {
    hostId,
    revision,
    generatedAt: "2026-12-02T08:00:00.000Z",
    monitorActive: true,
    readerKey: "device:test",
    unchanged: false,
    items: [],
    handoffs: [],
    cacheWarmth: [],
    budgetStatuses: [],
    counts: {
      permission: 0,
      question: 0,
      error: 0,
      liveIssue: 0,
      handoff: 0,
      unread: 0,
      running: 0,
      delegatedRunning: 0,
      totalActionable: 0,
    },
  };
}

describe("SharedTriageFeed lifecycle & concurrency", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockHostsState.length = 0;
    resetTeamCollabHostRegistry();
    resetRemoteWorkspacesForTests();
  });

  afterEach(() => {
    resetTeamCollabHostRegistry();
    resetRemoteWorkspacesForTests();
    vi.useRealTimers();
  });

  it("keeps single-consumer triage subscription intact across host connect, roster refresh, and multiple consumers", async () => {
    const snapshots: Array<AggregatedSidebarData["federatedTriage"]> = [];
    let triageFetchCount = 0;

    function SidebarHarness({ id }: { id: string }) {
      const data = useAggregatedSidebarWorkspaces(30_000, null);
      if (id === "primary") {
        snapshots.push(data.federatedTriage);
      }
      return null;
    }

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(SidebarHarness, { id: "primary" }));
    });
    expect(triageFetchCount).toBe(0);
    expect(snapshots.at(-1)).toBeNull();

    // Host connects after initial mount -> triageHostKey changes while consumers === 1
    mockHostsState.push({ serverId: "srv_a", label: "Host A", status: "online" });
    const reg = registerTeamCollabHost({
      hostId: "srv_a",
      latestSnapshot: {
        hostId: "srv_a",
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
      },
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => ({
        hostId: "srv_a",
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
      fetchTriageSnapshot: async () => {
        triageFetchCount += 1;
        return makeTriageSnapshot("srv_a", `rev_${triageFetchCount}`);
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(triageFetchCount).toBe(1);
    expect(snapshots.at(-1)?.hostStatuses[0]?.revision).toBe("rev_1");

    // Roster update while consumers === 1 must not orphan useSyncExternalStore
    await act(async () => {
      notifyRosterUpdated();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(triageFetchCount).toBe(2);
    expect(snapshots.at(-1)?.hostStatuses[0]?.revision).toBe("rev_2");

    // Mounting two extra consumers shares the same feed without extra polls on 30s tick
    await act(async () => {
      renderer!.update(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(SidebarHarness, { id: "primary" }),
          React.createElement(SidebarHarness, { id: "board" }),
          React.createElement(SidebarHarness, { id: "links" }),
        ),
      );
      await Promise.resolve();
    });
    expect(triageFetchCount).toBe(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      await Promise.resolve();
    });
    expect(triageFetchCount).toBe(3);
    expect(snapshots.at(-1)?.hostStatuses[0]?.revision).toBe("rev_3");

    await act(async () => {
      renderer?.unmount();
    });
    reg.dispose();
  });

  it("drops stale in-flight triage responses when all hosts disconnect mid-flight", async () => {
    let resolveInFlight: ((snap: TeamCollabTriageSnapshotOutput) => void) | null = null;
    let latestTriage: AggregatedSidebarData["federatedTriage"] = null;

    function SidebarHarness() {
      const data = useAggregatedSidebarWorkspaces(30_000, null);
      latestTriage = data.federatedTriage;
      return null;
    }

    mockHostsState.push({ serverId: "srv_race", label: "Race Host", status: "online" });
    const reg = registerTeamCollabHost({
      hostId: "srv_race",
      latestSnapshot: {
        hostId: "srv_race",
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
      },
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => ({
        hostId: "srv_race",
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
      fetchTriageSnapshot: () =>
        new Promise<TeamCollabTriageSnapshotOutput>((resolve) => {
          resolveInFlight = resolve;
        }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(SidebarHarness));
    });
    expect(resolveInFlight).not.toBeNull();

    // Host disconnects while fetchTriageSnapshot is still in flight
    await act(async () => {
      reg.dispose();
      mockHostsState.length = 0;
    });

    // Late resolution must NOT resurrect stale triage state
    await act(async () => {
      resolveInFlight!(makeTriageSnapshot("srv_race", "rev_stale"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestTriage).toBeNull();

    await act(async () => {
      renderer?.unmount();
    });
  });
});
