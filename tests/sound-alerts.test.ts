// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contributeServer from "../index.server.js";
import {
  DEFAULT_CLIENT_NOTIFICATION_FILTER,
  DEFAULT_DEVICE_SOUND_PREFERENCES,
  DEFAULT_HOST_SOUND_ALERT_SETTINGS,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_OWNER_META_KEY,
  TEAM_COLLAB_SOUND_META_KEY,
  teamCollabHandoffCreateRpc,
  teamCollabSoundEventsSubscription,
  teamCollabTriageSnapshotRpc,
  type HandoffEvent,
  type LiveIssue,
} from "../shared/contracts.js";
import {
  HIGH_PRIORITY_SOUND_EVENTS,
  SOUND_ALERT_EVENT_KINDS,
  SOUND_PACK_IDS,
  SOUND_PACKS,
  SOUND_TONE_CATALOG,
  classifyPermissionSoundEvent,
  classifyTurnStopSoundEvent,
  getDefaultToneForEvent,
  getToneSpec,
  isHighRiskPermissionCommand,
  parseWorkspaceSoundOverrideMetadata,
  resolveDefaultMemberSoundPack,
  resolveSoundAlertDecision,
  serializeWorkspaceSoundOverrideMetadata,
  type SoundAlertEventPayload,
} from "../shared/sound-alerts.js";
import { SoundAlertHub } from "../server/sound-alert-hub.js";
import { TriageMonitor } from "../server/triage-monitor.js";
import { UsageLedger } from "../server/usage-ledger.js";
import { CacheWarmthInspector } from "../server/cache-warmth.js";

function makeSoundEvent(overrides: Partial<SoundAlertEventPayload> = {}): SoundAlertEventPayload {
  return {
    eventId: "evt_1",
    hostId: "srv_local",
    hostLabel: "Local",
    occurredAt: "2026-12-01T06:00:00.000Z",
    eventKind: "task.completed",
    workspaceId: "ws_1",
    workspaceName: "Feature Auth",
    projectName: "paseo-app",
    branch: "feat/auth",
    workspaceLabels: [],
    agentId: "ag_1",
    agentTitle: "Implement auth",
    isSubagent: false,
    isBackground: false,
    agentHarnessRole: null,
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

describe("shared/sound-alerts", () => {
  describe("event classification", () => {
    it("recognizes all 11 standard event kinds and high-priority set", () => {
      expect(SOUND_ALERT_EVENT_KINDS).toHaveLength(11);
      expect(HIGH_PRIORITY_SOUND_EVENTS.has("waiting.permission_high_risk")).toBe(true);
      expect(HIGH_PRIORITY_SOUND_EVENTS.has("waiting.permission_plan")).toBe(true);
      expect(HIGH_PRIORITY_SOUND_EVENTS.has("waiting.question_modal")).toBe(true);
      expect(HIGH_PRIORITY_SOUND_EVENTS.has("waiting.permission_tool")).toBe(false);
      expect(HIGH_PRIORITY_SOUND_EVENTS.has("task.completed")).toBe(false);
    });

    it("classifies permission requests into tool, high_risk, plan, and question_modal", () => {
      expect(
        classifyPermissionSoundEvent({
          request: {
            id: "req_1",
            kind: "tool",
            name: "shell",
            detail: { type: "shell", command: "npm test" },
          },
        }),
      ).toBe("waiting.permission_tool");

      expect(
        classifyPermissionSoundEvent({
          request: {
            id: "req_2",
            kind: "mode",
            name: "mode_switch",
            actions: [{ id: "allow", label: "Allow", behavior: "allow" }],
          },
        }),
      ).toBe("waiting.permission_tool");

      expect(
        classifyPermissionSoundEvent({
          request: { id: "req_3", kind: "plan", name: "exit_plan_mode" },
        }),
      ).toBe("waiting.permission_plan");

      expect(
        classifyPermissionSoundEvent({
          request: { id: "req_4", kind: "question", name: "ask_user_question" },
        }),
      ).toBe("waiting.question_modal");

      // Persistent action -> high risk
      expect(
        classifyPermissionSoundEvent({
          request: {
            id: "req_5",
            kind: "tool",
            name: "shell",
            actions: [
              { id: "allow_always", label: "Always Allow", behavior: "allow" },
              { id: "deny", label: "Deny", behavior: "deny" },
            ],
          },
        }),
      ).toBe("waiting.permission_high_risk");

      // Non-empty suggestions -> high risk
      expect(
        classifyPermissionSoundEvent({
          request: {
            id: "req_6",
            kind: "tool",
            name: "edit",
            suggestions: [{ type: "addRules" }],
          },
        }),
      ).toBe("waiting.permission_high_risk");

      // Guard blocked -> high risk
      expect(
        classifyPermissionSoundEvent({
          request: {
            id: "req_7",
            kind: "tool",
            name: "shell",
            detail: { type: "shell", command: "git commit -m test" },
          },
          blockedByGuard: true,
        }),
      ).toBe("waiting.permission_high_risk");
    });

    it("detects high-risk shell/SQL commands", () => {
      for (const dangerous of [
        "rm -rf /tmp/build",
        "rm -fr ./dist",
        "git push --force origin main",
        "git push origin main -f",
        "git reset --hard HEAD~3",
        "psql -c 'DROP TABLE users;'",
        "chmod 777 ./scripts/deploy.sh",
      ]) {
        expect(isHighRiskPermissionCommand(dangerous)).toBe(true);
        expect(
          classifyPermissionSoundEvent({
            request: {
              id: `req_${dangerous}`,
              kind: "tool",
              name: "shell",
              input: { command: dangerous },
            },
          }),
        ).toBe("waiting.permission_high_risk");
      }

      expect(isHighRiskPermissionCommand("git status")).toBe(false);
      expect(isHighRiskPermissionCommand("npm run typecheck")).toBe(false);
    });

    it("classifies turn stop kinds and suppresses canceled turns", () => {
      expect(classifyTurnStopSoundEvent({ stopKind: "canceled" })).toBeNull();
      expect(classifyTurnStopSoundEvent({ stopKind: "asks_user" })).toBe("waiting.asks_user");
      expect(classifyTurnStopSoundEvent({ stopKind: "quota" })).toBe("task.quota");
      expect(classifyTurnStopSoundEvent({ stopKind: "failed" })).toBe("task.failed");
      expect(classifyTurnStopSoundEvent({ stopKind: "unfinished" })).toBe("task.failed");
      expect(classifyTurnStopSoundEvent({ stopKind: "silent" })).toBe("task.failed");
      expect(
        classifyTurnStopSoundEvent({
          stopKind: "completed",
          prUrl: "https://github.com/org/repo/pull/12",
        }),
      ).toBe("task.pr_created");
      expect(classifyTurnStopSoundEvent({ stopKind: "completed", prUrl: null })).toBe(
        "task.completed",
      );
    });
  });

  describe("sound packs and tone catalog", () => {
    it("provides 6 distinct packs covering all 11 events plus short/long completion variants", () => {
      expect(SOUND_PACK_IDS).toEqual(["chime", "marimba", "bell", "minimal", "retro", "warm"]);
      expect(Object.keys(SOUND_PACKS)).toHaveLength(6);

      const serializedProfiles = new Set<string>();
      for (const packId of SOUND_PACK_IDS) {
        for (const eventKind of SOUND_ALERT_EVENT_KINDS) {
          const spec = getDefaultToneForEvent(packId, eventKind);
          expect(spec.packId).toBe(packId);
          expect(spec.notes.length).toBeGreaterThan(0);
          expect(getToneSpec(spec.id)).toEqual(spec);
          expect(SOUND_TONE_CATALOG[spec.id]).toEqual(spec);
          serializedProfiles.add(JSON.stringify(spec.notes));
        }
        const shortSpec = getDefaultToneForEvent(packId, "task.completed", "short");
        const longSpec = getDefaultToneForEvent(packId, "task.completed", "long");
        const normalSpec = getDefaultToneForEvent(packId, "task.completed");
        expect(shortSpec.id).not.toBe(normalSpec.id);
        expect(longSpec.id).not.toBe(normalSpec.id);
        expect(shortSpec.id).not.toBe(longSpec.id);
        expect(getToneSpec(shortSpec.id)).toEqual(shortSpec);
        expect(getToneSpec(longSpec.id)).toEqual(longSpec);
      }
      // Different packs/events must produce distinguishable note recipes
      expect(serializedProfiles.size).toBeGreaterThanOrEqual(
        6 * SOUND_ALERT_EVENT_KINDS.length - 4,
      );
      expect(getToneSpec("nonexistent.tone")).toBeNull();
    });

    it("deterministically assigns default sound packs by memberId with system-bot pinned to minimal", () => {
      expect(resolveDefaultMemberSoundPack("system-bot")).toBe("minimal");
      const alicePack = resolveDefaultMemberSoundPack("alice");
      expect(SOUND_PACK_IDS).toContain(alicePack);
      expect(resolveDefaultMemberSoundPack("alice")).toBe(alicePack);

      const distinctPacks = new Set(
        ["alice", "bob", "carol", "dave", "erin", "frank", "grace", "heidi", "ivan", "judy"].map(
          (id) => resolveDefaultMemberSoundPack(id),
        ),
      );
      expect(distinctPacks.size).toBeGreaterThanOrEqual(3);
    });
  });

  describe("workspace sound override metadata", () => {
    it("parses and serializes team-collab.sound metadata cleanly", () => {
      const serialized = serializeWorkspaceSoundOverrideMetadata({
        muted: false,
        packId: "marimba",
        completedToneId: "marimba.task.completed",
        waitingToneId: null,
      });
      expect(serialized).toEqual({
        muted: false,
        packId: "marimba",
        completedToneId: "marimba.task.completed",
      });
      expect(
        parseWorkspaceSoundOverrideMetadata({
          "team-collab.sound": {
            muted: true,
            packId: "unknown-future-pack",
            completedToneId: "retro.task.pr_created",
          },
        }),
      ).toEqual({
        muted: true,
        packId: undefined,
        completedToneId: "retro.task.pr_created",
        waitingToneId: undefined,
      });
      expect(serializeWorkspaceSoundOverrideMetadata({})).toBeNull();
      expect(parseWorkspaceSoundOverrideMetadata(null)).toBeNull();
    });
  });

  describe("resolveSoundAlertDecision precedence chain", () => {
    it("1. enforces device master gates (disabled, muted, dndUntil)", () => {
      const ev = makeSoundEvent();
      expect(
        resolveSoundAlertDecision({
          event: ev,
          devicePrefs: { ...DEFAULT_DEVICE_SOUND_PREFERENCES, enabled: false },
        }),
      ).toMatchObject({ shouldPlay: false, reason: "disabled", toneId: null });

      expect(
        resolveSoundAlertDecision({
          event: ev,
          devicePrefs: { ...DEFAULT_DEVICE_SOUND_PREFERENCES, muted: true },
        }),
      ).toMatchObject({ shouldPlay: false, reason: "muted", toneId: null });

      expect(
        resolveSoundAlertDecision({
          event: ev,
          nowMs: 1_000,
          devicePrefs: { ...DEFAULT_DEVICE_SOUND_PREFERENCES, dndUntil: 5_000 },
        }),
      ).toMatchObject({ shouldPlay: false, reason: "dnd", toneId: null });

      // Expired DND does not block
      expect(
        resolveSoundAlertDecision({
          event: ev,
          nowMs: 6_000,
          devicePrefs: { ...DEFAULT_DEVICE_SOUND_PREFERENCES, dndUntil: 5_000 },
        }),
      ).toMatchObject({ shouldPlay: true, reason: "play" });
    });

    it("2. filters by notification filter or custom scope, and allows targeted handoffs", () => {
      const bobEvent = makeSoundEvent({ ownerId: "bob", ownerName: "Bob" });
      const unclaimedEvent = makeSoundEvent({
        ownerId: null,
        ownerName: null,
        ownerKind: "unclaimed",
      });
      const botEvent = makeSoundEvent({
        ownerId: "system-bot",
        ownerName: "System Bot",
        ownerKind: "bot",
      });

      // Selected filter for alice blocks bob, unclaimed, bot
      const selectedFilter = {
        ...DEFAULT_CLIENT_NOTIFICATION_FILTER,
        mode: "selected" as const,
        ownerIds: ["alice"],
      };
      expect(
        resolveSoundAlertDecision({
          event: bobEvent,
          notificationFilter: selectedFilter,
        }),
      ).toMatchObject({ shouldPlay: false, reason: "filtered" });

      expect(
        resolveSoundAlertDecision({
          event: unclaimedEvent,
          notificationFilter: selectedFilter,
        }),
      ).toMatchObject({ shouldPlay: false, reason: "filtered" });

      expect(
        resolveSoundAlertDecision({
          event: botEvent,
          notificationFilter: { ...selectedFilter, includeSystemBot: true },
        }),
      ).toMatchObject({ shouldPlay: true, reason: "play" });

      // Event category toggle off in notificationFilter blocks
      expect(
        resolveSoundAlertDecision({
          event: makeSoundEvent({ ownerId: "alice", eventKind: "task.completed" }),
          notificationFilter: {
            ...selectedFilter,
            events: { ...selectedFilter.events, agentFinished: false },
          },
        }),
      ).toMatchObject({ shouldPlay: false, reason: "filtered" });

      // Custom scope overrides notificationFilter
      expect(
        resolveSoundAlertDecision({
          event: bobEvent,
          notificationFilter: selectedFilter,
          devicePrefs: {
            ...DEFAULT_DEVICE_SOUND_PREFERENCES,
            scopeMode: "custom",
            customScope: {
              mode: "selected",
              ownerIds: ["bob"],
              includeUnclaimed: false,
              includeSystemBot: false,
            },
          },
        }),
      ).toMatchObject({ shouldPlay: true, reason: "play" });

      // Targeted handoff to member or member's team passes even when owner is bob
      expect(
        resolveSoundAlertDecision({
          event: makeSoundEvent({
            eventKind: "waiting.handoff",
            ownerId: "bob",
            handoffStatus: "handed_off",
            handoffTargetKind: "member",
            handoffTargetId: "alice",
          }),
          defaultMemberId: "alice",
          notificationFilter: selectedFilter,
        }),
      ).toMatchObject({ shouldPlay: true, reason: "play" });

      expect(
        resolveSoundAlertDecision({
          event: makeSoundEvent({
            eventKind: "waiting.handoff",
            ownerId: "bob",
            handoffStatus: "handed_off",
            handoffTargetKind: "team",
            handoffTargetTeamId: "qa",
          }),
          defaultMemberId: "alice",
          memberTeams: ["qa"],
          notificationFilter: selectedFilter,
        }),
      ).toMatchObject({ shouldPlay: true, reason: "play" });
    });

    it("3. suppresses subagent/background noise per subagentPolicy", () => {
      const subTask = makeSoundEvent({ isSubagent: true, eventKind: "task.completed" });
      const bgHighRisk = makeSoundEvent({
        isBackground: true,
        eventKind: "waiting.permission_high_risk",
      });
      const subPlan = makeSoundEvent({ isSubagent: true, eventKind: "waiting.permission_plan" });

      expect(
        resolveSoundAlertDecision({
          event: subTask,
          devicePrefs: { ...DEFAULT_DEVICE_SOUND_PREFERENCES, subagentPolicy: "waiting_only" },
        }),
      ).toMatchObject({ shouldPlay: false, reason: "subagent_suppressed" });

      expect(
        resolveSoundAlertDecision({
          event: bgHighRisk,
          devicePrefs: { ...DEFAULT_DEVICE_SOUND_PREFERENCES, subagentPolicy: "waiting_only" },
        }),
      ).toMatchObject({ shouldPlay: true, reason: "play" });

      expect(
        resolveSoundAlertDecision({
          event: subPlan,
          devicePrefs: { ...DEFAULT_DEVICE_SOUND_PREFERENCES, subagentPolicy: "mute" },
        }),
      ).toMatchObject({ shouldPlay: false, reason: "subagent_suppressed" });

      expect(
        resolveSoundAlertDecision({
          event: subTask,
          devicePrefs: { ...DEFAULT_DEVICE_SOUND_PREFERENCES, subagentPolicy: "all" },
        }),
      ).toMatchObject({ shouldPlay: true, reason: "play" });
    });

    it("4. respects workspace mute override before focus gate", () => {
      expect(
        resolveSoundAlertDecision({
          event: makeSoundEvent({ eventKind: "waiting.permission_high_risk" }),
          workspaceOverride: { muted: true },
          isAppFocused: true,
          isActiveWorkspace: true,
        }),
      ).toMatchObject({ shouldPlay: false, reason: "workspace_muted" });
    });

    it("5. enforces focus policies while allowing high-priority events through inactive_workspace", () => {
      const normalDone = makeSoundEvent({ eventKind: "task.completed" });
      const questionModal = makeSoundEvent({ eventKind: "waiting.question_modal" });

      expect(
        resolveSoundAlertDecision({
          event: questionModal,
          devicePrefs: { ...DEFAULT_DEVICE_SOUND_PREFERENCES, focusPolicy: "background_only" },
          isAppFocused: true,
          isActiveWorkspace: false,
        }),
      ).toMatchObject({ shouldPlay: false, reason: "app_focused" });

      expect(
        resolveSoundAlertDecision({
          event: normalDone,
          devicePrefs: { ...DEFAULT_DEVICE_SOUND_PREFERENCES, focusPolicy: "inactive_workspace" },
          isAppFocused: true,
          isActiveWorkspace: true,
        }),
      ).toMatchObject({ shouldPlay: false, reason: "active_workspace_focused" });

      // High-priority event penetrates active_workspace focus suppression
      expect(
        resolveSoundAlertDecision({
          event: questionModal,
          devicePrefs: { ...DEFAULT_DEVICE_SOUND_PREFERENCES, focusPolicy: "inactive_workspace" },
          isAppFocused: true,
          isActiveWorkspace: true,
        }),
      ).toMatchObject({ shouldPlay: true, reason: "play", bypassedQuietRule: true });

      expect(
        resolveSoundAlertDecision({
          event: normalDone,
          devicePrefs: { ...DEFAULT_DEVICE_SOUND_PREFERENCES, focusPolicy: "always" },
          isAppFocused: true,
          isActiveWorkspace: true,
        }),
      ).toMatchObject({ shouldPlay: true, reason: "play", bypassedQuietRule: false });
    });

    it("6. enforces 2s cooldown deduplication and lets high-priority events bypass", () => {
      const nowMs = 10_000;
      expect(
        resolveSoundAlertDecision({
          event: makeSoundEvent({ eventKind: "task.pr_created" }),
          nowMs,
          cooldownState: { lastCompletedAtMs: 9_000 },
        }),
      ).toMatchObject({ shouldPlay: false, reason: "cooldown" });

      expect(
        resolveSoundAlertDecision({
          event: makeSoundEvent({ eventKind: "waiting.permission_tool" }),
          nowMs,
          cooldownState: {
            lastCompletedAtMs: 9_000,
            lastPlayedByEventKind: { "task.completed": 9_000 },
          },
        }),
      ).toMatchObject({ shouldPlay: true, reason: "play" });

      expect(
        resolveSoundAlertDecision({
          event: makeSoundEvent({ eventKind: "waiting.permission_high_risk" }),
          nowMs,
          cooldownState: {
            lastPlayedByEventKind: { "waiting.permission_high_risk": 9_200 },
          },
        }),
      ).toMatchObject({ shouldPlay: true, reason: "play", bypassedQuietRule: true });
    });

    it("7. resolves sound source in strict priority: workspace override -> rules -> duration tier -> member config -> default hash", () => {
      const baseEvent = makeSoundEvent({
        projectName: "billing-service",
        workspaceLabels: ["@team:qa", "urgent"],
        agentHarnessRole: "review",
        branch: "hotfix/payment-retry",
        durationMs: 180_000,
        ownerId: "bob",
      });

      const hostSettings = {
        ...DEFAULT_HOST_SOUND_ALERT_SETTINGS,
        memberConfigs: {
          alice: {
            packId: "bell" as const,
            eventTones: { "task.pr_created": "retro.task.pr_created" },
          },
          bob: {
            packId: "warm" as const,
            eventTones: {},
          },
        },
        rules: [
          {
            id: "rule_qa_review",
            name: "QA Review",
            enabled: true,
            projects: ["billing-*"],
            labels: ["@team:qa"],
            roles: ["review"],
            keywords: ["payment"],
            minDurationMs: 60_000,
            maxDurationMs: null,
            eventScope: "task" as const,
            action: "pack" as const,
            packId: "retro" as const,
          },
          {
            id: "rule_mute_short",
            name: "Mute trivial",
            enabled: true,
            projects: [],
            labels: [],
            roles: [],
            keywords: ["trivial"],
            minDurationMs: null,
            maxDurationMs: 10_000,
            eventScope: "all" as const,
            action: "mute" as const,
          },
        ],
      };

      // (a) Workspace override wins over rules
      expect(
        resolveSoundAlertDecision({
          event: baseEvent,
          hostSettings,
          workspaceOverride: { completedToneId: "marimba.task.completed" },
        }),
      ).toMatchObject({
        shouldPlay: true,
        toneId: "marimba.task.completed",
        packId: "marimba",
      });

      // (b) Rule wins over duration tier & member config
      expect(
        resolveSoundAlertDecision({
          event: baseEvent,
          hostSettings,
        }),
      ).toMatchObject({
        shouldPlay: true,
        toneId: "retro.task.completed",
        packId: "retro",
      });

      // Rule mute action blocks
      expect(
        resolveSoundAlertDecision({
          event: makeSoundEvent({ branch: "chore/trivial-fix", durationMs: 5_000 }),
          hostSettings,
        }),
      ).toMatchObject({ shouldPlay: false, reason: "rule_muted" });

      // (c) Duration tiering when no workspace override or rule matches
      const unmatchedEvent = makeSoundEvent({
        projectName: "other-proj",
        ownerId: "bob",
        durationMs: 10_000,
      });
      expect(
        resolveSoundAlertDecision({
          event: unmatchedEvent,
          hostSettings,
          devicePrefs: { ...DEFAULT_DEVICE_SOUND_PREFERENCES, voiceMode: "owner" },
        }),
      ).toMatchObject({
        shouldPlay: true,
        toneId: "warm.task.completed.short",
        packId: "warm",
        resolvedMemberId: "bob",
      });

      expect(
        resolveSoundAlertDecision({
          event: { ...unmatchedEvent, durationMs: 150_000 },
          hostSettings,
          devicePrefs: { ...DEFAULT_DEVICE_SOUND_PREFERENCES, voiceMode: "owner" },
        }),
      ).toMatchObject({
        shouldPlay: true,
        toneId: "warm.task.completed.long",
        packId: "warm",
      });

      expect(
        resolveSoundAlertDecision({
          event: unmatchedEvent,
          hostSettings: { ...hostSettings, shortTaskMode: "mute" },
        }),
      ).toMatchObject({ shouldPlay: false, reason: "short_task_muted" });

      // (d) Member eventTones in self mode vs deterministic hash fallback
      expect(
        resolveSoundAlertDecision({
          event: makeSoundEvent({
            projectName: "other-proj",
            eventKind: "task.pr_created",
            ownerId: "bob",
          }),
          hostSettings,
          defaultMemberId: "alice",
          devicePrefs: { ...DEFAULT_DEVICE_SOUND_PREFERENCES, voiceMode: "self" },
        }),
      ).toMatchObject({
        shouldPlay: true,
        toneId: "retro.task.pr_created",
        packId: "retro",
        resolvedMemberId: "alice",
      });

      const carolDefaultPack = resolveDefaultMemberSoundPack("carol");
      expect(
        resolveSoundAlertDecision({
          event: makeSoundEvent({
            projectName: "other-proj",
            eventKind: "waiting.asks_user",
            ownerId: "carol",
          }),
          hostSettings,
          devicePrefs: { ...DEFAULT_DEVICE_SOUND_PREFERENCES, voiceMode: "owner" },
        }),
      ).toMatchObject({
        shouldPlay: true,
        toneId: `${carolDefaultPack}.waiting.asks_user`,
        packId: carolDefaultPack,
        resolvedMemberId: "carol",
      });
    });
  });

  describe("server/sound-alert-hub & index.server.ts integration", () => {
    let tmpDir: string;
    let cleanup: (() => void | Promise<void>) | undefined;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-sound-hub-"));
      cleanup = undefined;
    });

    afterEach(async () => {
      if (cleanup) {
        await cleanup();
        cleanup = undefined;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("SoundAlertHub manages subscribers, deduplicates eventId, handles backpressure/errors, and emits all alert types", async () => {
      const hub = new SoundAlertHub();
      const received: SoundAlertEventPayload[] = [];
      const controller1 = new AbortController();
      const controller2 = new AbortController();

      hub.addSubscriber((ev) => {
        received.push(ev);
      }, controller1.signal);
      hub.addSubscriber(() => {
        throw new Error("broken subscriber pipe");
      }, controller2.signal);

      expect(hub.getSubscriberCount()).toBe(2);

      const emitted = hub.emitTurnStopAlert({
        agentId: "ag_1",
        turnId: "turn_1",
        stopKind: "completed",
        prUrl: "https://github.com/org/repo/pull/99",
        durationMs: 12_000,
        hostId: "srv_1",
        hostLabel: "Host 1",
        workspaceId: "ws_1",
        workspaceName: "PR Fix",
        projectName: "paseo",
        branch: "fix/pr",
        workspaceLabels: ["@team:fe"],
        owner: {
          id: "alice",
          name: "Alice",
          email: "alice@example.com",
          kind: "member",
          assignedAt: "2026-12-01T00:00:00.000Z",
        },
      });
      expect(emitted?.eventKind).toBe("task.pr_created");
      // Duplicate turnId is deduplicated
      hub.emitTurnStopAlert({
        agentId: "ag_1",
        turnId: "turn_1",
        stopKind: "completed",
        prUrl: "https://github.com/org/repo/pull/99",
        hostId: "srv_1",
      });
      expect(received).toHaveLength(1);
      // Broken subscriber was cleaned up automatically
      expect(hub.getSubscriberCount()).toBe(1);

      // Canceled turn emits nothing
      expect(
        hub.emitTurnStopAlert({
          agentId: "ag_1",
          turnId: "turn_2",
          stopKind: "canceled",
          hostId: "srv_1",
        }),
      ).toBeNull();

      // Permission, Handoff, LiveIssue
      const perm = hub.emitPermissionAlert({
        request: {
          id: "perm_1",
          kind: "tool",
          name: "shell",
          detail: { type: "shell", command: "rm -rf /tmp/foo" },
        },
        agentId: "ag_1",
        hostId: "srv_1",
      });
      expect(perm.eventKind).toBe("waiting.permission_high_risk");

      const handoffEvent: HandoffEvent = {
        handoffId: "hof_1",
        workspaceId: "ws_1",
        seq: 1,
        actionKind: "return_changes",
        status: "changes_requested",
        fromOwnerId: "bob",
        fromOwnerName: "Bob",
        fromTeamId: "qa",
        toTargetKind: "member",
        toMemberId: "alice",
        toMemberName: "Alice",
        toTeamId: "fe",
        note: "Please fix lint",
        checklist: [],
        gitBranch: "feat/x",
        isDirty: false,
        dirtyFileCount: 0,
        prUrl: null,
        resultSummarySnapshot: null,
        changedFiles: [],
        createdAt: "2026-12-01T06:00:00.000Z",
      };
      const handoff = hub.emitHandoffAlert({
        workspaceId: "ws_1",
        event: handoffEvent,
        hostId: "srv_1",
      });
      expect(handoff?.eventKind).toBe("waiting.handoff");
      expect(handoff?.handoffTargetId).toBe("alice");

      const liveIssue: LiveIssue = {
        kind: "looping",
        key: "loop:edit:src/a.ts",
        toolName: "edit",
        repeatCount: 4,
        silentMs: null,
        summary: "Repeated edit failure",
        detectedAt: "2026-12-01T06:01:00.000Z",
      };
      hub.emitLiveIssueAlert({ agentId: "ag_1", liveIssue, hostId: "srv_1" });
      hub.emitLiveIssueAlert({ agentId: "ag_1", liveIssue, hostId: "srv_1" });

      expect(received.map((e) => e.eventKind)).toEqual([
        "task.pr_created",
        "waiting.permission_high_risk",
        "waiting.handoff",
        "task.live_issue",
      ]);

      controller1.abort();
      expect(hub.getSubscriberCount()).toBe(0);
      hub.dispose();
    });

    it("TriageMonitor emits liveIssue callback only on first detection per key", async () => {
      let nowMs = Date.parse("2026-12-01T06:00:00.000Z");
      const ledger = new UsageLedger({ dataDir: tmpDir });
      const cacheWarmth = new CacheWarmthInspector({
        claudeProjectsDirs: [path.join(tmpDir, "no-claude")],
        now: () => nowMs,
      });
      const detected: Array<{ agentId: string; key: string }> = [];
      const monitor = new TriageMonitor({
        usageLedger: ledger,
        cacheWarmth,
        getPolicies: () => DEFAULT_TEAM_COLLAB_SETTINGS,
        now: () => nowMs,
        onLiveIssueDetected: ({ agent, liveIssue }) => {
          detected.push({ agentId: agent.id, key: liveIssue.key });
        },
      });
      monitor.markAgentLive("ag_stuck");

      const fakePaseo = {
        workspaces: { list: async () => ({ entries: [] }) },
        agents: {
          list: async () => ({
            entries: [
              {
                id: "ag_stuck",
                workspaceId: "ws_1",
                status: "running",
                lastActivityAt: "2026-12-01T05:45:00.000Z",
                activeTurn: { id: "t1", startedAt: "2026-12-01T05:40:00.000Z" },
                pendingPermissions: [],
              },
            ],
          }),
          ref: () => ({
            timeline: {
              refetch: async () => ({ entries: [] }),
            },
          }),
        },
      };

      await monitor.getSnapshot({ includeIdle: false }, fakePaseo as never, "srv_1");
      await monitor.runInspectionPass(fakePaseo as never);
      await monitor.runInspectionPass(fakePaseo as never);

      expect(detected).toHaveLength(1);
      expect(detected[0]?.agentId).toBe("ag_stuck");

      monitor.dispose();
      ledger.close();
    });

    it("index.server.ts streams turn, permission, handoff, and liveIssue sound events via subscription", async () => {
      const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      const subHandlers = new Map<
        string,
        (
          input: unknown,
          ctx: { paseo: unknown; push: (ev: unknown) => Promise<void>; signal: AbortSignal },
        ) => void | Promise<void>
      >();
      const hookHandlers = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
      const permissionResponses: Array<{ requestId: string; response: unknown }> = [];
      const timelineEntriesByAgent = new Map<string, unknown[]>();
      const workspaces = new Map<string, Record<string, unknown>>([
        [
          "ws_1",
          {
            id: "ws_1",
            name: "Checkout API",
            projectDisplayName: "shop-backend",
            projectRootPath: "/tmp/shop-backend",
            branch: "feat/checkout",
            labels: ["@team:be", "urgent"],
            metadata: {
              [TEAM_COLLAB_OWNER_META_KEY]: {
                id: "alice",
                name: "Alice",
                email: "alice@acme.local",
                kind: "member",
                assignedAt: "2026-12-01T00:00:00.000Z",
              },
              [TEAM_COLLAB_SOUND_META_KEY]: { packId: "marimba" },
            },
          },
        ],
        [
          "ws_2",
          {
            id: "ws_2",
            name: "Worker Queue",
            projectDisplayName: "shop-backend",
            projectRootPath: "/tmp/shop-backend",
            branch: "feat/queue",
            labels: ["@team:be"],
            metadata: {
              [TEAM_COLLAB_OWNER_META_KEY]: {
                id: "alice",
                name: "Alice",
                email: "alice@acme.local",
                kind: "member",
                assignedAt: "2026-12-01T00:00:00.000Z",
              },
            },
          },
        ],
        [
          "ws_unclaimed",
          {
            id: "ws_unclaimed",
            name: "Unclaimed Repo",
            projectDisplayName: "unclaimed-proj",
            branch: "main",
            labels: [],
            metadata: {},
          },
        ],
      ]);

      const mockPaseo = {
        hosts: {
          list: async () => ({
            self: { serverId: "srv_local", label: "Local Host" },
            hosts: [],
          }),
        },
        workspaces: {
          list: async () => ({ entries: Array.from(workspaces.values()) }),
          ref: (id: string) => ({
            current: () => workspaces.get(id) ?? null,
            refresh: async () => workspaces.get(id) ?? null,
            setMetadata: async (patch: Record<string, unknown>) => {
              const cur = workspaces.get(id) ?? { id, metadata: {} };
              const nextMeta = { ...(cur.metadata as Record<string, unknown>), ...patch };
              workspaces.set(id, { ...cur, metadata: nextMeta });
            },
          }),
        },
        agents: {
          list: async () => ({
            entries: [
              {
                id: "ag_loop",
                workspaceId: "ws_2",
                status: "running",
                title: "Checkout Worker",
                lastActivityAt: new Date(Date.now() - 20 * 60_000).toISOString(),
                activeTurn: {
                  id: "turn_loop",
                  startedAt: new Date(Date.now() - 25 * 60_000).toISOString(),
                },
                pendingPermissions: [],
                metadata: {
                  agentHarness: { role: "backend", phase: "build", currentTier: "sonnet" },
                },
              },
            ],
          }),
          ref: (id: string) => {
            let workspaceId = "ws_1";
            if (id === "ag_unclaimed") {
              workspaceId = "ws_unclaimed";
            } else if (id === "ag_loop") {
              workspaceId = "ws_2";
            }
            return {
              current: () => ({
                id,
                workspaceId,
                title: "Checkout Worker",
                labels: {},
                metadata: {
                  agentHarness: { role: "backend", phase: "build", currentTier: "sonnet" },
                },
              }),
              refresh: async () => ({
                agent: {
                  id,
                  workspaceId,
                  title: "Checkout Worker",
                  labels: {},
                  metadata: {
                    agentHarness: { role: "backend", phase: "build", currentTier: "sonnet" },
                  },
                },
              }),
              timeline: {
                refetch: async () => ({
                  entries: timelineEntriesByAgent.get(id) ?? [],
                }),
              },
              respondToPermission: async (req: { requestId: string; response: unknown }) => {
                permissionResponses.push(req);
              },
            };
          },
        },
      };

      const mockServer: PluginServerContext = {
        registerSettings: (definition) => ({
          read: async () => ({
            status: "ready" as const,
            revision: "rev_1",
            values: definition.schema.parse({
              ...DEFAULT_TEAM_COLLAB_SETTINGS,
              members: [
                { id: "alice", name: "Alice", email: "alice@acme.local", teams: ["be"] },
                { id: "bob", name: "Bob", email: "bob@acme.local", teams: ["qa"] },
              ],
            }),
          }),
          subscribe: () => () => {},
        }),
        handle(contract, handler) {
          if ("event" in contract) {
            subHandlers.set(contract.name, handler as never);
          } else {
            rpcHandlers.set(contract.name, handler as never);
          }
        },
        addHook(name, handler) {
          hookHandlers.set(name, handler as never);
          return () => {};
        },
        on: () => () => {},
        before: () => () => {},
        registerProvider: () => {},
        registerUsageSource: () => {},
        registerWorktreeManager: () => () => {},
        registerTunnelProvider: () => () => {},
        notifications: {
          send: async () => ({ status: "sent", notificationId: "n1" }),
        },
      };

      cleanup = contributeServer(mockServer, { dataDir: tmpDir });

      const subHandler = subHandlers.get(teamCollabSoundEventsSubscription.name);
      expect(subHandler).toBeTypeOf("function");

      const controller = new AbortController();
      const pushedEvents: SoundAlertEventPayload[] = [];
      const subReturn = subHandler!(
        {},
        {
          paseo: mockPaseo,
          push: async (ev) => {
            pushedEvents.push(teamCollabSoundEventsSubscription.event.parse(ev));
          },
          signal: controller.signal,
        },
      );
      // Must return void (not a Promise that closes the subscription immediately)
      expect(subReturn).toBeUndefined();

      const ctx = { paseo: mockPaseo, signal: controller.signal };

      // 1. Turn completed with PR URL
      const turnBefore = hookHandlers.get("agent.turn.before")!;
      const turnAfter = hookHandlers.get("agent.turn.after")!;
      const agent = {
        id: "ag_1",
        workspaceId: "ws_1",
        parentAgentId: null,
        provider: "claude",
        cwd: tmpDir,
        title: "Checkout Worker",
        background: false,
        metadata: {},
      };
      await turnBefore({ agent, turnId: "t_pr" }, ctx);
      timelineEntriesByAgent.set("ag_1", [
        {
          turnId: "t_pr",
          item: {
            type: "assistant_message",
            text: "Opened PR https://github.com/acme/shop/pull/42",
          },
        },
      ]);
      await turnAfter({ agent, turnId: "t_pr", outcome: { kind: "completed" } }, ctx);

      // 2. Turn asks user
      await turnBefore({ agent, turnId: "t_ask" }, ctx);
      timelineEntriesByAgent.set("ag_1", [
        {
          turnId: "t_ask",
          item: { type: "assistant_message", text: "Should I proceed with migration?" },
        },
      ]);
      await turnAfter({ agent, turnId: "t_ask", outcome: { kind: "completed" } }, ctx);

      // 3. Turn canceled -> must NOT emit sound; quota & failed -> emit task.quota & task.failed
      await turnBefore({ agent, turnId: "t_cancel" }, ctx);
      await turnAfter(
        { agent, turnId: "t_cancel", outcome: { kind: "canceled", reason: "user" } },
        ctx,
      );

      await turnBefore({ agent, turnId: "t_quota" }, ctx);
      timelineEntriesByAgent.set("ag_1", []);
      await turnAfter(
        {
          agent,
          turnId: "t_quota",
          outcome: { kind: "failed", error: { message: "429 rate limit exceeded" } },
        },
        ctx,
      );

      await turnBefore({ agent, turnId: "t_fail" }, ctx);
      await turnAfter(
        {
          agent,
          turnId: "t_fail",
          outcome: { kind: "failed", error: { message: "Process crashed" } },
        },
        ctx,
      );

      // 4. Permission hooks: tool + question + plan + guard-blocked high risk
      const permBefore = hookHandlers.get("agent.permission.before")!;
      const flushPermissionAlert = () => new Promise<void>((resolve) => setImmediate(resolve));
      await permBefore(
        {
          agent,
          request: {
            id: "req_tool",
            kind: "tool",
            name: "shell",
            detail: { type: "shell", command: "npm test" },
          },
        },
        ctx,
      );
      await flushPermissionAlert();
      await permBefore(
        {
          agent,
          request: { id: "req_question", kind: "question", name: "ask_user_question" },
        },
        ctx,
      );
      await flushPermissionAlert();
      await permBefore(
        {
          agent,
          request: { id: "req_plan", kind: "plan", name: "exit_plan_mode" },
        },
        ctx,
      );
      await flushPermissionAlert();
      await permBefore(
        {
          agent: { ...agent, id: "ag_unclaimed", workspaceId: "ws_unclaimed" },
          request: {
            id: "req_blocked_commit",
            kind: "tool",
            name: "shell",
            detail: { type: "shell", command: "git commit -m test" },
          },
        },
        ctx,
      );
      await flushPermissionAlert();
      expect(permissionResponses.some((r) => r.requestId === "req_blocked_commit")).toBe(true);

      // 5. Handoff create RPC -> waiting.handoff
      const handoffHandler = rpcHandlers.get(teamCollabHandoffCreateRpc.name)!;
      const handoffRes = (await handoffHandler(
        {
          workspaceId: "ws_1",
          targetKind: "member",
          targetMemberId: "bob",
          actorMemberId: "alice",
          actionKind: "handoff",
          note: "Ready for QA",
          checklist: [],
          interruptRunning: false,
        },
        ctx,
      )) as { ok?: boolean };
      expect(handoffRes.ok).toBe(true);

      // 6. Triage poll detects stuck ag_loop -> emits task.live_issue once
      vi.useFakeTimers();
      try {
        const triageHandler = rpcHandlers.get(teamCollabTriageSnapshotRpc.name)!;
        await hookHandlers.get("agent.create.after")!({ agent: { ...agent, id: "ag_loop" } }, ctx);
        await triageHandler({ includeIdle: false }, ctx);
        await vi.advanceTimersByTimeAsync(31_000);
        await vi.advanceTimersByTimeAsync(31_000);
      } finally {
        vi.useRealTimers();
      }

      expect(pushedEvents.map((e) => e.eventKind)).toEqual([
        "task.pr_created",
        "waiting.asks_user",
        "task.quota",
        "task.failed",
        "waiting.permission_tool",
        "waiting.question_modal",
        "waiting.permission_plan",
        "waiting.permission_high_risk",
        "waiting.handoff",
        "task.live_issue",
      ]);

      expect(pushedEvents[0]).toMatchObject({
        projectName: "shop-backend",
        workspaceName: "Checkout API",
        workspaceLabels: ["@team:be", "urgent"],
        agentHarnessRole: "backend",
        ownerId: "alice",
      });

      controller.abort();
    });
  });
});
