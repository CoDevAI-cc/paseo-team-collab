import { Platform } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getTeamCollabHostEntry,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
  setActiveTeamCollabWorkspace,
} from "../client/host-registry.js";
import {
  configureRemoteWorkspacesForTests,
  resetRemoteWorkspacesForTests,
  resolveEffectiveWorkspaceSoundOverride,
  saveCrossHostWorkspaceSoundOverride,
  type RemoteWorkspaceHostClient,
} from "../client/remote-workspaces.js";
import {
  ensureHostNotificationFilterStatus,
  flushSoundPlaybackQueueForTests,
  getHostNotificationFiltersSnapshot,
  getSoundEngineDebugSnapshotForTests,
  handleIncomingSoundAlertEvent,
  previewSoundPack,
  previewSoundTone,
  registerHostSoundRuntime,
  resetSoundEngineForTests,
  setHostSoundAlertSettingsCache,
  subscribeHostNotificationFilters,
  synthesizeToneWavBase64,
} from "../client/sound-engine.js";
import { DEFAULT_CLIENT_NOTIFICATION_FILTER } from "../shared/contracts.js";
import {
  isWebAppFocused,
  playWebAudioToneFallback,
  resetSidebarPreferencesForTests,
  resetWebAudioFallbackForTests,
  setDefaultMemberId,
  setSoundDndMinutes,
  toggleSoundMuted,
  updateDeviceSoundPreferences,
} from "../client/web.js";
import {
  DEFAULT_HOST_SOUND_ALERT_SETTINGS,
  getDefaultToneForEvent,
  getToneSpec,
  SOUND_PACK_IDS,
  TEAM_COLLAB_SOUND_META_KEY,
  type HostSoundAlertSettings,
  type SoundAlertEventPayload,
} from "../shared/contracts.js";

function cloneDefaultHostSoundAlertSettings(): HostSoundAlertSettings {
  return {
    ...DEFAULT_HOST_SOUND_ALERT_SETTINGS,
    memberConfigs: {},
    rules: [],
  };
}

const ORIGINAL_PLATFORM_OS = Platform.OS;

function setPlatformOs(os: typeof Platform.OS): void {
  Object.defineProperty(Platform, "OS", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: os,
  });
}

function makeSoundEvent(overrides: Partial<SoundAlertEventPayload> = {}): SoundAlertEventPayload {
  return {
    eventId: `evt_${Math.random().toString(36).slice(2)}`,
    hostId: "host-a",
    hostLabel: "Host A",
    occurredAt: "2026-12-01T00:00:00.000Z",
    eventKind: "task.completed",
    workspaceId: "ws-1",
    workspaceName: "Alpha",
    projectName: "paseo",
    branch: "main",
    workspaceLabels: [],
    agentId: "ag-1",
    agentTitle: "Implementer",
    isSubagent: false,
    isBackground: false,
    agentHarnessRole: "implementer",
    ownerId: "alice",
    ownerName: "Alice",
    ownerKind: "member",
    durationMs: 45_000,
    prUrl: null,
    stopKind: "completed",
    nudgeKind: null,
    liveIssueKind: null,
    handoffStatus: null,
    handoffTargetKind: null,
    handoffTargetId: null,
    handoffTargetTeamId: null,
    ...overrides,
  };
}

describe("client sound engine, WAV synthesis, and workspace overrides", () => {
  beforeEach(() => {
    setPlatformOs("web");
    resetSoundEngineForTests();
    resetTeamCollabHostRegistry();
    resetRemoteWorkspacesForTests();
    resetSidebarPreferencesForTests();
    resetWebAudioFallbackForTests();
  });

  afterEach(() => {
    setPlatformOs(ORIGINAL_PLATFORM_OS);
    resetSoundEngineForTests();
    resetTeamCollabHostRegistry();
    resetRemoteWorkspacesForTests();
    resetSidebarPreferencesForTests();
    resetWebAudioFallbackForTests();
    vi.restoreAllMocks();
  });

  it("synthesizes a valid RIFF/WAVE 16-bit 22050Hz mono Base64 payload, supports silence, and hits LRU cache", () => {
    const spec = getToneSpec("retro.waiting.permission_high_risk")!;
    expect(spec).toBeTruthy();

    const base64 = synthesizeToneWavBase64(spec, 0.75);
    expect(base64.length).toBeGreaterThan(60);

    const bytes = Buffer.from(base64, "base64");
    expect(bytes.toString("ascii", 0, 4)).toBe("RIFF");
    expect(bytes.toString("ascii", 8, 12)).toBe("WAVE");
    expect(bytes.toString("ascii", 12, 16)).toBe("fmt ");
    expect(bytes.toString("ascii", 36, 40)).toBe("data");
    expect(bytes.readUInt16LE(20)).toBe(1); // PCM
    expect(bytes.readUInt16LE(22)).toBe(1); // Mono
    expect(bytes.readUInt32LE(24)).toBe(22050); // Sample rate
    expect(bytes.readUInt16LE(34)).toBe(16); // Bits per sample
    const dataSize = bytes.readUInt32LE(40);
    expect(bytes.length).toBe(44 + dataSize);
    expect(bytes.readUInt32LE(4)).toBe(36 + dataSize);

    // At least some non-zero PCM sample frames exist for non-zero volume
    let hasNonZeroSample = false;
    for (let offset = 44; offset < bytes.length; offset += 2) {
      if (bytes.readInt16LE(offset) !== 0) {
        hasNonZeroSample = true;
        break;
      }
    }
    expect(hasNonZeroSample).toBe(true);

    // Cache hit returns identical string and keeps cache entry
    const second = synthesizeToneWavBase64(spec, 0.75);
    expect(second).toBe(base64);
    expect(getSoundEngineDebugSnapshotForTests().wavCacheSize).toBe(1);

    // Zero volume produces a valid RIFF/WAVE header with all-zero PCM samples
    const silentBase64 = synthesizeToneWavBase64(spec, 0);
    const silentBytes = Buffer.from(silentBase64, "base64");
    expect(silentBytes.toString("ascii", 0, 4)).toBe("RIFF");
    expect(silentBytes.toString("ascii", 8, 12)).toBe("WAVE");
    let anyNonZeroSilent = false;
    for (let offset = 44; offset < silentBytes.length; offset += 2) {
      if (silentBytes.readInt16LE(offset) !== 0) {
        anyNonZeroSilent = true;
        break;
      }
    }
    expect(anyNonZeroSilent).toBe(false);

    // Eviction caps LRU cache at 64 entries
    for (const packId of SOUND_PACK_IDS) {
      for (let pct = 10; pct <= 100; pct += 10) {
        synthesizeToneWavBase64(getDefaultToneForEvent(packId, "task.completed"), pct / 100);
      }
    }
    expect(getSoundEngineDebugSnapshotForTests().wavCacheSize).toBeLessThanOrEqual(64);
  });

  it("deduplicates eventId across hosts, enforces cooldown, lets high-priority bypass & preempt queue <= 3", async () => {
    const playedCalls: Array<{ base64: string; mimeType: string }> = [];
    let releaseFirstPlay!: () => void;
    let firstBlocked = true;

    const runtime = registerHostSoundRuntime({
      hostId: "host-a",
      playAudio: async (source) => {
        playedCalls.push(source);
        if (firstBlocked) {
          firstBlocked = false;
          await new Promise<void>((resolve) => {
            releaseFirstPlay = resolve;
          });
        }
      },
    });
    setHostSoundAlertSettingsCache("host-a", cloneDefaultHostSoundAlertSettings());
    updateDeviceSoundPreferences({
      enabled: true,
      muted: false,
      dndUntil: null,
      volume: 0.8,
      cooldownMs: 5000,
      focusPolicy: "always",
    });

    // 1. Duplicate eventId across hosts is ignored
    const d1 = await handleIncomingSoundAlertEvent(
      makeSoundEvent({ eventId: "dup-1", eventKind: "task.completed" }),
      { nowMs: 1000 },
    );
    expect(d1?.shouldPlay).toBe(true);
    const d1Dup = await handleIncomingSoundAlertEvent(
      makeSoundEvent({ eventId: "dup-1", eventKind: "task.completed" }),
      { nowMs: 1050 },
    );
    expect(d1Dup).toBeNull();

    // 2. Same kind within cooldown (5000ms) is suppressed
    const dCooldown = await handleIncomingSoundAlertEvent(
      makeSoundEvent({ eventId: "evt-cool", eventKind: "task.completed" }),
      { nowMs: 2000 },
    );
    expect(dCooldown?.shouldPlay).toBe(false);
    expect(dCooldown?.reason).toBe("cooldown");

    // 3. Different low-priority events queue up while first playback is blocked
    const low1 = await handleIncomingSoundAlertEvent(
      makeSoundEvent({ eventId: "evt-low-1", eventKind: "task.failed" }),
      { nowMs: 2100 },
    );
    const low2 = await handleIncomingSoundAlertEvent(
      makeSoundEvent({ eventId: "evt-low-2", eventKind: "task.quota" }),
      { nowMs: 2200 },
    );
    const low3 = await handleIncomingSoundAlertEvent(
      makeSoundEvent({ eventId: "evt-low-3", eventKind: "task.live_issue" }),
      { nowMs: 2300 },
    );
    expect(low1?.shouldPlay).toBe(true);
    expect(low2?.shouldPlay).toBe(true);
    expect(low3?.shouldPlay).toBe(true);
    expect(getSoundEngineDebugSnapshotForTests().queueLength).toBe(3);

    // 4. First high-priority event plays immediately into queue; second within cooldown bypasses cooldown AND preempts oldest low item
    const highSeed = await handleIncomingSoundAlertEvent(
      makeSoundEvent({ eventId: "evt-high-seed", eventKind: "waiting.permission_high_risk" }),
      { nowMs: 2350 },
    );
    expect(highSeed?.shouldPlay).toBe(true);

    const highEvt = await handleIncomingSoundAlertEvent(
      makeSoundEvent({ eventId: "evt-high-1", eventKind: "waiting.permission_high_risk" }),
      { nowMs: 2400 },
    );
    expect(highEvt?.shouldPlay).toBe(true);
    expect(highEvt?.bypassedQuietRule).toBe(true);

    const snap = getSoundEngineDebugSnapshotForTests();
    expect(snap.queueLength).toBe(3);
    expect(snap.queuedToneIds[0]).toContain("waiting.permission_high_risk");
    expect(snap.queuedToneIds).not.toContain(low1?.toneId);
    expect(snap.queuedToneIds).not.toContain(low2?.toneId);

    releaseFirstPlay();
    await flushSoundPlaybackQueueForTests();
    expect(playedCalls.length).toBe(4); // 1 initial + 3 queued
    expect(playedCalls.every((c) => c.mimeType === "audio/wav")).toBe(true);
    runtime.dispose();
  });

  it("lazily reads host settings and respects focusPolicy inactive_workspace", async () => {
    const readMock = vi.fn(async () => ({
      ...cloneDefaultHostSoundAlertSettings(),
      memberConfigs: {
        alice: { packId: "retro" as const, eventTones: {} },
      },
    }));

    const reg = registerTeamCollabHost({
      hostId: "host-lazy",
      assignWorkspace: async () => {
        throw new Error("unused");
      },
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      readSoundSettings: readMock,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });
    const rt = registerHostSoundRuntime({
      hostId: "host-lazy",
      playAudio: async () => {},
    });

    // Simulate focused web document
    const originalDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      visibilityState: "visible",
      hasFocus: () => true,
    };
    try {
      expect(isWebAppFocused()).toBe(true);
      updateDeviceSoundPreferences({
        enabled: true,
        muted: false,
        dndUntil: null,
        voiceMode: "owner",
        focusPolicy: "inactive_workspace",
      });
      setActiveTeamCollabWorkspace({ hostId: "host-lazy", workspaceId: "ws-active" });

      // Active workspace + low-priority task.completed -> suppressed
      const activeDecision = await handleIncomingSoundAlertEvent(
        makeSoundEvent({
          eventId: "evt-active-ws",
          hostId: "host-lazy",
          workspaceId: "ws-active",
          eventKind: "task.completed",
        }),
        { nowMs: 10_000 },
      );
      expect(readMock).toHaveBeenCalledTimes(1);
      expect(activeDecision?.shouldPlay).toBe(false);
      expect(activeDecision?.reason).toBe("active_workspace_focused");

      // Inactive workspace uses lazily loaded retro pack for alice
      const inactiveDecision = await handleIncomingSoundAlertEvent(
        makeSoundEvent({
          eventId: "evt-other-ws",
          hostId: "host-lazy",
          workspaceId: "ws-other",
          eventKind: "task.completed",
        }),
        { nowMs: 11_000 },
      );
      expect(readMock).toHaveBeenCalledTimes(1); // cached after first read
      expect(inactiveDecision?.shouldPlay).toBe(true);
      expect(inactiveDecision?.packId).toBe("retro");
    } finally {
      (globalThis as { document?: unknown }).document = originalDoc;
      rt.dispose();
      reg.dispose();
    }
  });

  it("falls back to Web Audio API when client.playAudio is unavailable and handles preview APIs & DND helpers", async () => {
    const startedOscillators: Array<{ type: string; freq: number }> = [];
    class FakeAudioContext {
      currentTime = 0;
      state = "running";
      destination = {};
      createOscillator() {
        const osc = {
          type: "sine",
          frequency: {
            setValueAtTime: (val: number) => {
              startedOscillators.push({ type: osc.type, freq: val });
            },
            linearRampToValueAtTime: () => {},
          },
          connect: () => {},
          start: () => {},
          stop: () => {},
        };
        return osc;
      }
      createGain() {
        return {
          gain: {
            setValueAtTime: () => {},
            linearRampToValueAtTime: () => {},
          },
          connect: () => {},
        };
      }
    }

    const prevAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
    (globalThis as { AudioContext?: unknown }).AudioContext = FakeAudioContext;
    try {
      await previewSoundTone("chime.task.completed", 0.5);
      expect(startedOscillators.length).toBe(3); // chime.task.completed has 3 notes

      startedOscillators.length = 0;
      await previewSoundPack("marimba", 0.6);
      expect(startedOscillators.length).toBe(5); // 3 notes (completed) + 2 notes (waiting)

      // Silent resolve when AudioContext is missing
      resetWebAudioFallbackForTests();
      (globalThis as { AudioContext?: unknown }).AudioContext = undefined;
      await expect(
        playWebAudioToneFallback(getToneSpec("chime.task.completed")!.notes, 0.5),
      ).resolves.toBeUndefined();
    } finally {
      (globalThis as { AudioContext?: unknown }).AudioContext = prevAudioCtx;
    }

    // DND and mute helpers
    const mutedState = toggleSoundMuted();
    expect(mutedState.muted).toBe(true);
    const unmutedState = toggleSoundMuted();
    expect(unmutedState.muted).toBe(false);

    const dndState = setSoundDndMinutes(30);
    expect(typeof dndState.dndUntil).toBe("number");
    expect(dndState.dndUntil!).toBeGreaterThan(Date.now());
    const clearedState = setSoundDndMinutes(null);
    expect(clearedState.dndUntil).toBeNull();
  });

  it("applies optimistic workspace sound override and rolls back on setMetadata failure", async () => {
    let shouldFail = false;
    const setMetadataCalls: Array<Record<string, unknown>> = [];

    configureRemoteWorkspacesForTests({
      connect: () => ({
        workspaces: {
          list: (async () => ({
            entries: [],
            subscription: {
              subscribe: () => () => {},
              release: async () => {},
            },
          })) as RemoteWorkspaceHostClient["workspaces"]["list"],
          ref: () => ({
            setMetadata: async (patch) => {
              setMetadataCalls.push(patch);
              if (shouldFail) {
                throw new Error("Network write error");
              }
            },
          }),
        },
        providers: {
          snapshot: async () => ({}),
          subscribe: () => () => {},
        },
      }),
    });

    const savedPromise = saveCrossHostWorkspaceSoundOverride("host-1", "ws-1", {
      packId: "bell",
    });
    // Optimistically visible immediately before promise settles
    expect(resolveEffectiveWorkspaceSoundOverride("host-1", "ws-1")).toEqual({ packId: "bell" });
    const saved = await savedPromise;
    expect(saved).toEqual({ packId: "bell" });
    expect(setMetadataCalls[0]).toEqual({
      [TEAM_COLLAB_SOUND_META_KEY]: { packId: "bell" },
    });

    // Subsequent failure rolls back to previous settled override ({ packId: "bell" })
    shouldFail = true;
    const failPromise = saveCrossHostWorkspaceSoundOverride("host-1", "ws-1", {
      muted: true,
    });
    expect(resolveEffectiveWorkspaceSoundOverride("host-1", "ws-1")).toEqual({ muted: true });
    await expect(failPromise).rejects.toThrow("Network write error");
    expect(resolveEffectiveWorkspaceSoundOverride("host-1", "ws-1")).toEqual({ packId: "bell" });
  });

  it("honors server-pushed workspaceOverride without mounted sidebar and refreshes stale host settings on revision change", async () => {
    const playAudioMock = vi.fn(async () => {});
    let revisionCount = 1;
    const readSoundSettingsMock = vi.fn(async () => ({
      ...cloneDefaultHostSoundAlertSettings(),
      memberConfigs: {
        alice: {
          packId: revisionCount === 1 ? ("chime" as const) : ("warm" as const),
          eventTones: {},
        },
      },
    }));

    const rt = registerHostSoundRuntime({
      hostId: "host-sync",
      playAudio: playAudioMock,
      readSoundSettings: readSoundSettingsMock,
    });

    try {
      setDefaultMemberId("alice");

      // 1. Initial load fetches rev_1 (chime)
      const d1 = await handleIncomingSoundAlertEvent(
        makeSoundEvent({
          eventId: "ev-rev-1",
          hostId: "host-sync",
          workspaceId: "ws-unmounted",
          hostSettingsRevision: "rev_1",
          ownerId: "alice",
        }),
        { nowMs: 1_000 },
      );
      expect(readSoundSettingsMock).toHaveBeenCalledTimes(1);
      expect(d1?.shouldPlay).toBe(true);
      expect(d1?.packId).toBe("chime");

      // 2. Server-pushed workspaceOverride mutes ws-unmounted even without sidebar mounted
      const d2 = await handleIncomingSoundAlertEvent(
        makeSoundEvent({
          eventId: "ev-ws-muted",
          hostId: "host-sync",
          workspaceId: "ws-unmounted",
          hostSettingsRevision: "rev_1",
          workspaceOverride: { muted: true },
          ownerId: "alice",
        }),
        { nowMs: 5_000 },
      );
      expect(readSoundSettingsMock).toHaveBeenCalledTimes(1); // still fresh
      expect(d2?.shouldPlay).toBe(false);
      expect(d2?.reason).toBe("workspace_muted");

      // 3. Revision bump rev_2 immediately triggers reload -> switches to warm
      revisionCount = 2;
      const d3 = await handleIncomingSoundAlertEvent(
        makeSoundEvent({
          eventId: "ev-rev-2",
          hostId: "host-sync",
          workspaceId: "ws-unmounted",
          hostSettingsRevision: "rev_2",
          workspaceOverride: null,
          ownerId: "alice",
        }),
        { nowMs: 9_000 },
      );
      expect(readSoundSettingsMock).toHaveBeenCalledTimes(2);
      expect(d3?.shouldPlay).toBe(true);
      expect(d3?.packId).toBe("warm");
      await flushSoundPlaybackQueueForTests();
    } finally {
      rt.dispose();
    }
  });

  it("does not inherit event owner teams when device defaultMemberId is null", async () => {
    const playAudioMock = vi.fn(async () => {});
    const rt = registerHostSoundRuntime({
      hostId: "host-scope",
      playAudio: playAudioMock,
      readSoundSettings: async () => cloneDefaultHostSoundAlertSettings(),
    });
    const reg = registerTeamCollabHost({
      hostId: "host-scope",
      assignWorkspace: async () => ({
        workspaceId: "ws",
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({
        hostId: "host-scope",
        members: [
          {
            id: "bob",
            name: "Bob",
            email: "bob@acme.example",
            teams: ["qa"],
            enabled: true,
            credentials: {
              gitProvider: "github",
              hasHttpToken: false,
              httpTokenPreview: null,
              httpServerUrl: null,
              hasGiteaToken: false,
              giteaTokenPreview: null,
              hasGithubToken: false,
              githubTokenPreview: null,
              hasSshKey: false,
              sshKeyPathPreview: null,
              platformCredentials: [],
            },
          },
        ],
        policies: {
          enforceWorktreeOnCreate: true,
          blockUnclaimedGitCommitPush: true,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 90,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
        budgetStatuses: [],
        handoffs: [],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    try {
      await reg.entry.fetchSnapshot();
      setDefaultMemberId(null);
      updateDeviceSoundPreferences({
        scopeMode: "custom",
        customScope: {
          mode: "selected",
          ownerIds: ["alice"],
          includeUnclaimed: false,
          includeSystemBot: false,
        },
      });

      const decision = await handleIncomingSoundAlertEvent(
        makeSoundEvent({
          eventId: "ev-handoff-leak-guard",
          hostId: "host-scope",
          eventKind: "waiting.handoff",
          ownerId: "bob",
          handoffTargetKind: "team",
          handoffTargetTeamId: "qa",
        }),
        { nowMs: 2_000 },
      );
      expect(decision?.shouldPlay).toBe(false);
      expect(decision?.reason).toBe("filtered");
    } finally {
      rt.dispose();
      reg.dispose();
    }
  });

  it("forwards readNotificationFilter via host-registry, publishes filter snapshots, and avoids fail-open on transient errors", async () => {
    let listenerCount = 0;
    const unsub = subscribeHostNotificationFilters(() => {
      listenerCount += 1;
    });

    const makeMockHostInput = (
      hostId: string,
      hostLabel: string,
      readNotificationFilter?: () => Promise<typeof DEFAULT_CLIENT_NOTIFICATION_FILTER | null>,
    ) => ({
      hostId,
      assignWorkspace: async () => ({
        workspaceId: "ws-1",
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => ({
        hostId,
        hostLabel,
        enabled: true,
        members: [],
        labels: [],
        labelColors: [],
        savedViews: [],
        policies: {
          enforceWorktreeOnCreate: true,
          blockUnclaimedGitCommitPush: true,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 90,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
        budgetStatuses: [],
        handoffs: [],
      }),
      ...(readNotificationFilter ? { readNotificationFilter } : {}),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const unsupportedHost = registerTeamCollabHost(makeMockHostInput("host-legacy", "Legacy"));

    let shouldFail = true;
    const supportedHost = registerTeamCollabHost(
      makeMockHostInput("host-modern", "Modern", async () => {
        if (shouldFail) {
          return null;
        }
        return {
          ...DEFAULT_CLIENT_NOTIFICATION_FILTER,
          mode: "selected",
          ownerIds: ["jerry"],
        };
      }),
    );

    const rt = registerHostSoundRuntime({
      hostId: "host-runtime",
      playAudio: null,
    });

    try {
      expect(typeof getTeamCollabHostEntry("host-modern")?.readNotificationFilter).toBe("function");

      // Legacy host without reader -> unsupported
      expect(await ensureHostNotificationFilterStatus("host-legacy")).toEqual({
        status: "unsupported",
      });

      // Transient null read -> unavailable (must NOT cache or fail-open)
      expect(await ensureHostNotificationFilterStatus("host-modern")).toEqual({
        status: "unavailable",
      });
      expect(getHostNotificationFiltersSnapshot().has("host-modern")).toBe(false);

      // Recovery on retry -> loaded and published to subscribers
      shouldFail = false;
      const recovered = await ensureHostNotificationFilterStatus("host-modern");
      expect(recovered.status).toBe("loaded");
      expect(getHostNotificationFiltersSnapshot().get("host-modern")?.ownerIds).toEqual(["jerry"]);
      expect(listenerCount).toBeGreaterThanOrEqual(1);

      // HostSoundRuntimeHandle.setNotificationFilter also publishes snapshot
      const prevCount = listenerCount;
      rt.setNotificationFilter({
        ...DEFAULT_CLIENT_NOTIFICATION_FILTER,
        mode: "selected",
        ownerIds: ["alice"],
      });
      expect(getHostNotificationFiltersSnapshot().get("host-runtime")?.ownerIds).toEqual(["alice"]);
      expect(listenerCount).toBe(prevCount + 1);
    } finally {
      unsub();
      rt.dispose();
      supportedHost.dispose();
      unsupportedHost.dispose();
    }
  });

  it("suppresses other owners when follow_notification_filter fails to load or falls back across hosts", async () => {
    const playAudioMock = vi.fn(async () => {});
    const rtWithFailingFilter = registerHostSoundRuntime({
      hostId: "host-failing-filter",
      playAudio: playAudioMock,
      readSoundSettings: async () => DEFAULT_HOST_SOUND_ALERT_SETTINGS,
      readNotificationFilter: async () => null,
    });

    try {
      // 1. Host has a filter reader that returns null -> must suppress (no fail-open to "all")
      const blocked = await handleIncomingSoundAlertEvent(
        makeSoundEvent({
          eventId: "evt_fail_open_guard_1",
          hostId: "host-failing-filter",
          ownerId: "bob",
          ownerName: "Bob",
        }),
        { nowMs: 1_000 },
      );
      expect(blocked).toMatchObject({ shouldPlay: false, reason: "filtered" });

      // 2. Host without filter reader inherits selected filter from another cached host or defaultMemberId
      rtWithFailingFilter.setNotificationFilter({
        ...DEFAULT_CLIENT_NOTIFICATION_FILTER,
        mode: "selected",
        ownerIds: ["jerry"],
      });
      const bobOnOtherHost = await handleIncomingSoundAlertEvent(
        makeSoundEvent({
          eventId: "evt_cross_host_bob",
          hostId: "host-without-reader",
          ownerId: "bob",
          ownerName: "Bob",
        }),
        { nowMs: 2_000 },
      );
      expect(bobOnOtherHost).toMatchObject({ shouldPlay: false, reason: "filtered" });

      const jerryOnOtherHost = await handleIncomingSoundAlertEvent(
        makeSoundEvent({
          eventId: "evt_cross_host_jerry",
          hostId: "host-without-reader",
          ownerId: "jerry",
          ownerName: "Jerry",
        }),
        { nowMs: 3_000 },
      );
      expect(jerryOnOtherHost).toMatchObject({ shouldPlay: true, reason: "play" });
    } finally {
      rtWithFailingFilter.dispose();
    }
  });
});
