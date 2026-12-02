import { AppState, Platform } from "react-native";
import {
  getDefaultToneForEvent,
  getToneSpec,
  HIGH_PRIORITY_SOUND_EVENTS,
  resolveSoundAlertDecision,
  type ClientNotificationFilter,
  type HostSoundAlertSettings,
  type SoundAlertCooldownState,
  type SoundAlertDecision,
  type SoundAlertEventKind,
  type SoundAlertEventPayload,
  type SoundPackId,
  type SoundToneSpec,
} from "../shared/contracts.js";
import {
  getActiveTeamCollabWorkspace,
  getTeamCollabHostEntry,
  getTeamCollabHosts,
} from "./host-registry.js";
import {
  getPendingOptimisticWorkspaceSoundOverride,
  resolveEffectiveWorkspaceSoundOverride,
} from "./remote-workspaces.js";
import {
  getDefaultMemberId,
  getDeviceSoundPreferences,
  isWebAppFocused,
  playWebAudioToneFallback,
} from "./web.js";

const WAV_SAMPLE_RATE = 22_050;
const WAV_NUM_CHANNELS = 1;
const WAV_BITS_PER_SAMPLE = 16;
const WAV_CACHE_LIMIT = 64;
const EVENT_DEDUP_LIMIT = 500;
const PLAYBACK_QUEUE_LIMIT = 3;
const PACK_PREVIEW_GAP_MS = 180;
const HOST_CACHE_TTL_MS = 30_000;

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export type HostPlayAudioFn = (source: { base64: string; mimeType: string }) => Promise<void>;

interface RegisteredHostSoundRuntime {
  readonly runtimeId: string;
  hostId: string | null;
  playAudio: HostPlayAudioFn | null;
  readSoundSettings: (() => Promise<HostSoundAlertSettings | null>) | null;
  readNotificationFilter: (() => Promise<ClientNotificationFilter | null>) | null;
}

interface CachedHostSettingsEntry {
  readonly settings: HostSoundAlertSettings;
  readonly revision: string | null;
  readonly updatedAtMs: number;
}

interface CachedNotificationFilterEntry {
  readonly filter: ClientNotificationFilter;
  readonly updatedAtMs: number;
}

interface QueuedSoundItem {
  readonly toneSpec: SoundToneSpec;
  readonly volume: number;
  readonly hostId: string | null;
  readonly priority: number;
  readonly enqueuedAtMs: number;
  readonly eventKind?: SoundAlertEventKind;
}

interface SoundEngineGlobalState {
  version: 3;
  nextRuntimeSeq: number;
  runtimes: Map<string, RegisteredHostSoundRuntime>;
  hostSettingsCache: Map<string, CachedHostSettingsEntry>;
  hostNotificationFilterCache: Map<string, CachedNotificationFilterEntry>;
  inFlightSettingsReads: Map<string, Promise<HostSoundAlertSettings | null>>;
  inFlightFilterReads: Map<string, Promise<ClientNotificationFilter | null>>;
  recentEventIds: string[];
  recentEventIdSet: Set<string>;
  cooldownState: {
    lastPlayedAtMs: number | null;
    lastPlayedByEventKind: Partial<Record<SoundAlertEventKind, number>>;
    lastCompletedAtMs: number | null;
  };
  wavCache: Map<string, string>;
  playbackQueue: QueuedSoundItem[];
  drainingPromise: Promise<void> | null;
  notificationFilterListeners: Set<() => void>;
  notificationFilterSnapshot: ReadonlyMap<string, ClientNotificationFilter>;
}

interface SoundEngineGlobalContainer {
  __teamCollabSoundEngine?: SoundEngineGlobalState;
}

function getEngineState(): SoundEngineGlobalState {
  const root = globalThis as SoundEngineGlobalContainer;
  if (!root.__teamCollabSoundEngine || root.__teamCollabSoundEngine.version !== 3) {
    root.__teamCollabSoundEngine = {
      version: 3,
      nextRuntimeSeq: 0,
      runtimes: new Map(),
      hostSettingsCache: new Map(),
      hostNotificationFilterCache: new Map(),
      inFlightSettingsReads: new Map(),
      inFlightFilterReads: new Map(),
      recentEventIds: [],
      recentEventIdSet: new Set(),
      cooldownState: {
        lastPlayedAtMs: null,
        lastPlayedByEventKind: {},
        lastCompletedAtMs: null,
      },
      wavCache: new Map(),
      playbackQueue: [],
      drainingPromise: null,
      notificationFilterListeners: new Set(),
      notificationFilterSnapshot: new Map(),
    };
  }
  return root.__teamCollabSoundEngine;
}

function encodeUint8ArrayBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) {
    return "";
  }
  const chunks: string[] = [];
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]!;
    const hasB1 = i + 1 < len;
    const hasB2 = i + 2 < len;
    const b1 = hasB1 ? bytes[i + 1]! : 0;
    const b2 = hasB2 ? bytes[i + 2]! : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    const c0 = BASE64_ALPHABET[(triplet >> 18) & 0x3f]!;
    const c1 = BASE64_ALPHABET[(triplet >> 12) & 0x3f]!;
    const c2 = hasB1 ? BASE64_ALPHABET[(triplet >> 6) & 0x3f]! : "=";
    const c3 = hasB2 ? BASE64_ALPHABET[triplet & 0x3f]! : "=";
    chunks.push(`${c0}${c1}${c2}${c3}`);
  }
  return chunks.join("");
}

function evaluateWaveform(waveform: "sine" | "triangle" | "square", phase: number): number {
  switch (waveform) {
    case "triangle": {
      const cycles = phase / (2 * Math.PI);
      return 2 * Math.abs(2 * (cycles - Math.floor(cycles + 0.5))) - 1;
    }
    case "square":
      return Math.sin(phase) >= 0 ? 1 : -1;
    case "sine":
    default:
      return Math.sin(phase);
  }
}

function writeWavHeader(view: DataView, dataByteLength: number): void {
  const blockAlign = (WAV_NUM_CHANNELS * WAV_BITS_PER_SAMPLE) / 8;
  const byteRate = WAV_SAMPLE_RATE * blockAlign;
  // "RIFF"
  view.setUint8(0, 0x52);
  view.setUint8(1, 0x49);
  view.setUint8(2, 0x46);
  view.setUint8(3, 0x46);
  view.setUint32(4, 36 + dataByteLength, true);
  // "WAVE"
  view.setUint8(8, 0x57);
  view.setUint8(9, 0x41);
  view.setUint8(10, 0x56);
  view.setUint8(11, 0x45);
  // "fmt "
  view.setUint8(12, 0x66);
  view.setUint8(13, 0x6d);
  view.setUint8(14, 0x74);
  view.setUint8(15, 0x20);
  view.setUint32(16, 16, true); // PCM subchunk size
  view.setUint16(20, 1, true); // PCM audio format
  view.setUint16(22, WAV_NUM_CHANNELS, true);
  view.setUint32(24, WAV_SAMPLE_RATE, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, WAV_BITS_PER_SAMPLE, true);
  // "data"
  view.setUint8(36, 0x64);
  view.setUint8(37, 0x61);
  view.setUint8(38, 0x74);
  view.setUint8(39, 0x61);
  view.setUint32(40, dataByteLength, true);
}

/**
 * Synthesizes a mono 16-bit 22050Hz PCM WAV audio payload encoded as Base64
 * with soft ADSR envelope and soft clipping protection.
 */
export function synthesizeToneWavBase64(spec: SoundToneSpec, volume: number): string {
  const clampedVolume = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 0));
  const quantizedVolume = Math.round(clampedVolume * 100);
  const cacheKey = `${spec.id}@${quantizedVolume}`;

  const state = getEngineState();
  const cached = state.wavCache.get(cacheKey);
  if (cached !== undefined) {
    state.wavCache.delete(cacheKey);
    state.wavCache.set(cacheKey, cached);
    return cached;
  }

  let totalEndMs = 40;
  for (const note of spec.notes) {
    const endMs = Math.max(0, note.delayMs ?? 0) + Math.max(20, note.durationMs);
    if (endMs > totalEndMs) {
      totalEndMs = endMs;
    }
  }
  const numSamples = Math.max(1, Math.ceil(((totalEndMs + 10) / 1000) * WAV_SAMPLE_RATE));
  const dataByteLength = numSamples * 2;
  const wavBuffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(wavBuffer);
  writeWavHeader(view, dataByteLength);

  if (quantizedVolume > 0 && spec.notes.length > 0) {
    const effectiveVol = quantizedVolume / 100;
    const mixBuffer = new Float32Array(numSamples);

    for (const note of spec.notes) {
      const startSample = Math.max(0, Math.floor(((note.delayMs ?? 0) / 1000) * WAV_SAMPLE_RATE));
      const noteSamples = Math.max(
        1,
        Math.min(numSamples - startSample, Math.floor((note.durationMs / 1000) * WAV_SAMPLE_RATE)),
      );
      if (noteSamples <= 0) {
        continue;
      }

      const noteGain = Math.max(0, Math.min(1, note.gain ?? 0.25)) * effectiveVol;
      const attackSamples = Math.min(
        Math.floor(noteSamples * 0.35),
        Math.round(0.01 * WAV_SAMPLE_RATE),
      );
      const releaseSamples = Math.min(
        noteSamples - attackSamples,
        Math.max(Math.round(0.025 * WAV_SAMPLE_RATE), Math.floor(noteSamples * 0.45)),
      );
      const releaseStart = noteSamples - releaseSamples;
      const hasSweep = typeof note.sweepToHz === "number" && note.sweepToHz > 0;
      let phase = 0;

      for (let i = 0; i < noteSamples; i += 1) {
        const progress = noteSamples > 1 ? i / (noteSamples - 1) : 0;
        const freq = hasSweep
          ? note.freqHz + (note.sweepToHz! - note.freqHz) * progress
          : note.freqHz;
        phase += (2 * Math.PI * freq) / WAV_SAMPLE_RATE;

        let envelope = 1;
        if (attackSamples > 0 && i < attackSamples) {
          envelope = i / attackSamples;
        } else if (releaseSamples > 0 && i >= releaseStart) {
          const relProgress = (i - releaseStart) / releaseSamples;
          envelope = Math.max(0, 1 - relProgress);
        }

        mixBuffer[startSample + i] += evaluateWaveform(note.waveform, phase) * envelope * noteGain;
      }
    }

    for (let i = 0; i < numSamples; i += 1) {
      const shaped = Math.tanh(mixBuffer[i]!);
      const clamped = Math.max(-1, Math.min(1, shaped));
      view.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
    }
  }

  const base64 = encodeUint8ArrayBase64(new Uint8Array(wavBuffer));
  if (state.wavCache.size >= WAV_CACHE_LIMIT) {
    const oldestKey = state.wavCache.keys().next().value;
    if (oldestKey !== undefined) {
      state.wavCache.delete(oldestKey);
    }
  }
  state.wavCache.set(cacheKey, base64);
  return base64;
}

export interface HostSoundRuntimeHandle {
  setHostId(hostId: string | null): void;
  setHostSettings(settings: HostSoundAlertSettings, revision?: string | null): void;
  setNotificationFilter(filter: ClientNotificationFilter): void;
  dispose(): void;
}

export function registerHostSoundRuntime(options: {
  hostId?: string | null;
  playAudio?: HostPlayAudioFn | null;
  readSoundSettings?: (() => Promise<HostSoundAlertSettings | null>) | null;
  readNotificationFilter?: (() => Promise<ClientNotificationFilter | null>) | null;
}): HostSoundRuntimeHandle {
  const state = getEngineState();
  const runtimeId = `sound_rt_${++state.nextRuntimeSeq}`;
  const runtime: RegisteredHostSoundRuntime = {
    runtimeId,
    hostId: options.hostId?.trim() || null,
    playAudio: typeof options.playAudio === "function" ? options.playAudio : null,
    readSoundSettings:
      typeof options.readSoundSettings === "function" ? options.readSoundSettings : null,
    readNotificationFilter:
      typeof options.readNotificationFilter === "function" ? options.readNotificationFilter : null,
  };
  state.runtimes.set(runtimeId, runtime);

  let disposed = false;
  return {
    setHostId(nextHostId: string | null) {
      if (disposed) return;
      runtime.hostId = nextHostId?.trim() || null;
    },
    setHostSettings(settings: HostSoundAlertSettings, revision?: string | null) {
      if (disposed || !runtime.hostId) return;
      state.hostSettingsCache.set(runtime.hostId, {
        settings,
        revision: revision ?? null,
        updatedAtMs: Date.now(),
      });
    },
    setNotificationFilter(filter: ClientNotificationFilter) {
      if (disposed || !runtime.hostId) return;
      setHostNotificationFilterCache(runtime.hostId, filter);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      state.runtimes.delete(runtimeId);
    },
  };
}

export function setHostSoundAlertSettingsCache(
  hostId: string | null | undefined,
  settings: HostSoundAlertSettings,
  revision?: string | null,
): void {
  const trimmed = hostId?.trim();
  if (!trimmed) return;
  const state = getEngineState();
  const existing = state.hostSettingsCache.get(trimmed);
  state.hostSettingsCache.set(trimmed, {
    settings,
    revision: revision !== undefined ? (revision ?? null) : (existing?.revision ?? null),
    updatedAtMs: Date.now(),
  });
}

export function getHostSoundAlertSettingsCache(
  hostId: string | null | undefined,
): HostSoundAlertSettings | null {
  const trimmed = hostId?.trim();
  if (!trimmed) return null;
  return getEngineState().hostSettingsCache.get(trimmed)?.settings ?? null;
}

function publishHostNotificationFilterSnapshot(state: SoundEngineGlobalState): void {
  const next = new Map<string, ClientNotificationFilter>();
  for (const [hostId, entry] of state.hostNotificationFilterCache.entries()) {
    next.set(hostId, entry.filter);
  }
  state.notificationFilterSnapshot = next;
  for (const listener of state.notificationFilterListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function subscribeHostNotificationFilters(listener: () => void): () => void {
  const state = getEngineState();
  state.notificationFilterListeners.add(listener);
  return () => {
    state.notificationFilterListeners.delete(listener);
  };
}

export function getHostNotificationFiltersSnapshot(): ReadonlyMap<
  string,
  ClientNotificationFilter
> {
  return getEngineState().notificationFilterSnapshot;
}

export function setHostNotificationFilterCache(
  hostId: string | null | undefined,
  filter: ClientNotificationFilter,
): void {
  const trimmed = hostId?.trim();
  if (!trimmed) return;
  const state = getEngineState();
  state.hostNotificationFilterCache.set(trimmed, {
    filter,
    updatedAtMs: Date.now(),
  });
  publishHostNotificationFilterSnapshot(state);
}

export function getHostNotificationFilterCache(
  hostId: string | null | undefined,
): ClientNotificationFilter | null {
  const trimmed = hostId?.trim();
  if (!trimmed) return null;
  return getEngineState().hostNotificationFilterCache.get(trimmed)?.filter ?? null;
}

function findSoundSettingsReaderForHost(
  state: SoundEngineGlobalState,
  hostId: string,
): (() => Promise<HostSoundAlertSettings | null>) | null {
  for (const runtime of state.runtimes.values()) {
    if (runtime.hostId === hostId && runtime.readSoundSettings) {
      return runtime.readSoundSettings;
    }
  }
  const entry = getTeamCollabHostEntry(hostId);
  return entry?.readSoundSettings ?? null;
}

function findNotificationFilterReaderForHost(
  state: SoundEngineGlobalState,
  hostId: string,
): (() => Promise<ClientNotificationFilter | null>) | null {
  for (const runtime of state.runtimes.values()) {
    if (runtime.hostId === hostId && runtime.readNotificationFilter) {
      return runtime.readNotificationFilter;
    }
  }
  const entry = getTeamCollabHostEntry(hostId);
  return entry?.readNotificationFilter ?? null;
}

async function resolveHostSoundSettings(
  state: SoundEngineGlobalState,
  hostId: string,
  expectedRevision: string | null | undefined,
  nowMs: number,
): Promise<HostSoundAlertSettings | null> {
  const cached = state.hostSettingsCache.get(hostId);
  const revisionMatches =
    !expectedRevision || !cached?.revision || cached.revision === expectedRevision;
  const isFresh = Boolean(cached && nowMs - cached.updatedAtMs < HOST_CACHE_TTL_MS);
  if (cached && revisionMatches && isFresh) {
    return cached.settings;
  }

  const reader = findSoundSettingsReaderForHost(state, hostId);
  if (!reader) {
    return cached?.settings ?? null;
  }

  const existingInFlight = state.inFlightSettingsReads.get(hostId);
  if (existingInFlight) {
    return existingInFlight;
  }

  const promise = Promise.resolve()
    .then(() => reader())
    .then((loaded) => {
      if (loaded) {
        const prev = state.hostSettingsCache.get(hostId);
        state.hostSettingsCache.set(hostId, {
          settings: loaded,
          revision: expectedRevision ?? prev?.revision ?? null,
          updatedAtMs: Date.now(),
        });
        return loaded;
      }
      return cached?.settings ?? null;
    })
    .catch(() => cached?.settings ?? null)
    .finally(() => {
      if (state.inFlightSettingsReads.get(hostId) === promise) {
        state.inFlightSettingsReads.delete(hostId);
      }
    });
  state.inFlightSettingsReads.set(hostId, promise);
  return promise;
}

async function resolveHostNotificationFilter(
  state: SoundEngineGlobalState,
  hostId: string,
  nowMs: number,
): Promise<ClientNotificationFilter | null> {
  const cached = state.hostNotificationFilterCache.get(hostId);
  if (cached && nowMs - cached.updatedAtMs < HOST_CACHE_TTL_MS) {
    return cached.filter;
  }

  const reader = findNotificationFilterReaderForHost(state, hostId);
  if (!reader) {
    return cached?.filter ?? null;
  }

  const existingInFlight = state.inFlightFilterReads.get(hostId);
  if (existingInFlight) {
    return existingInFlight;
  }

  const promise = Promise.resolve()
    .then(() => reader())
    .then((loaded) => {
      if (loaded) {
        state.hostNotificationFilterCache.set(hostId, {
          filter: loaded,
          updatedAtMs: Date.now(),
        });
        publishHostNotificationFilterSnapshot(state);
        return loaded;
      }
      return cached?.filter ?? null;
    })
    .catch(() => cached?.filter ?? null)
    .finally(() => {
      if (state.inFlightFilterReads.get(hostId) === promise) {
        state.inFlightFilterReads.delete(hostId);
      }
    });
  state.inFlightFilterReads.set(hostId, promise);
  return promise;
}

export type HostNotificationFilterLoadStatus =
  | { readonly status: "loaded"; readonly filter: ClientNotificationFilter }
  | { readonly status: "unsupported" }
  | { readonly status: "unavailable" };

export async function ensureHostNotificationFilterStatus(
  hostId: string | null | undefined,
): Promise<HostNotificationFilterLoadStatus> {
  const trimmed = hostId?.trim();
  if (!trimmed) {
    return { status: "unavailable" };
  }
  const state = getEngineState();
  const filter = await resolveHostNotificationFilter(state, trimmed, Date.now());
  if (filter) {
    return { status: "loaded", filter };
  }
  const hasReader = findNotificationFilterReaderForHost(state, trimmed) !== null;
  if (!hasReader && getTeamCollabHostEntry(trimmed)) {
    return { status: "unsupported" };
  }
  return { status: "unavailable" };
}

function resolveMemberTeamsForSound(
  hostId: string,
  memberId: string | null | undefined,
): readonly string[] | null {
  const targetId = memberId?.trim();
  if (!targetId) {
    return null;
  }
  const hostEntry = getTeamCollabHostEntry(hostId);
  const hostMatch = hostEntry?.latestSnapshot?.members.find((m) => m.id === targetId);
  if (hostMatch?.teams) {
    return hostMatch.teams;
  }
  for (const entry of getTeamCollabHosts()) {
    const found = entry.latestSnapshot?.members.find((m) => m.id === targetId);
    if (found?.teams) {
      return found.teams;
    }
  }
  return null;
}

function recordSeenEventId(state: SoundEngineGlobalState, eventId: string): boolean {
  if (state.recentEventIdSet.has(eventId)) {
    return false;
  }
  state.recentEventIdSet.add(eventId);
  state.recentEventIds.push(eventId);
  while (state.recentEventIds.length > EVENT_DEDUP_LIMIT) {
    const evicted = state.recentEventIds.shift();
    if (evicted !== undefined) {
      state.recentEventIdSet.delete(evicted);
    }
  }
  return true;
}

function resolveClientAppFocused(): boolean {
  if (Platform.OS === "web") {
    return isWebAppFocused();
  }
  try {
    const appState = AppState as { currentState?: string } | undefined;
    return appState?.currentState === "active";
  } catch {
    return false;
  }
}

async function playToneThroughHostOrFallback(
  toneSpec: SoundToneSpec,
  volume: number,
  preferredHostId: string | null,
): Promise<void> {
  const clampedVolume = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 0));
  if (clampedVolume <= 0) {
    return;
  }

  const state = getEngineState();
  const candidates: HostPlayAudioFn[] = [];
  if (preferredHostId) {
    for (const rt of state.runtimes.values()) {
      if (rt.hostId === preferredHostId && rt.playAudio) {
        candidates.push(rt.playAudio);
      }
    }
  }
  for (const rt of state.runtimes.values()) {
    if (rt.playAudio && !candidates.includes(rt.playAudio)) {
      candidates.push(rt.playAudio);
    }
  }

  if (candidates.length > 0) {
    const base64 = synthesizeToneWavBase64(toneSpec, clampedVolume);
    for (const playAudio of candidates) {
      try {
        await playAudio({ base64, mimeType: "audio/wav" });
        return;
      } catch {
        // Try next available player or Web Audio fallback
      }
    }
  }

  if (Platform.OS === "web") {
    await playWebAudioToneFallback(toneSpec.notes, clampedVolume);
  }
}

function enqueueSoundPlayback(state: SoundEngineGlobalState, item: QueuedSoundItem): void {
  const queue = state.playbackQueue;
  let insertIdx = queue.length;
  for (let i = 0; i < queue.length; i += 1) {
    if (queue[i]!.priority < item.priority) {
      insertIdx = i;
      break;
    }
  }
  queue.splice(insertIdx, 0, item);

  while (queue.length > PLAYBACK_QUEUE_LIMIT) {
    let dropIdx = 0;
    for (let i = 1; i < queue.length; i += 1) {
      const candidate = queue[i]!;
      const worst = queue[dropIdx]!;
      if (
        candidate.priority < worst.priority ||
        (candidate.priority === worst.priority && candidate.enqueuedAtMs < worst.enqueuedAtMs)
      ) {
        dropIdx = i;
      }
    }
    queue.splice(dropIdx, 1);
  }

  startDrainQueue(state);
}

function startDrainQueue(state: SoundEngineGlobalState): Promise<void> {
  if (state.drainingPromise) {
    return state.drainingPromise;
  }

  state.drainingPromise = (async () => {
    try {
      while (state.playbackQueue.length > 0) {
        const next = state.playbackQueue.shift()!;
        await playToneThroughHostOrFallback(next.toneSpec, next.volume, next.hostId);
      }
    } finally {
      state.drainingPromise = null;
      if (state.playbackQueue.length > 0) {
        startDrainQueue(state);
      }
    }
  })();

  return state.drainingPromise;
}

/**
 * Processes a sound event from a host subscription, applies client routing,
 * deduplication, cooldown, focus and workspace overrides, and enqueues audio playback.
 * Returns null if the eventId was already processed from another connection.
 */
export async function handleIncomingSoundAlertEvent(
  event: SoundAlertEventPayload,
  options?: { nowMs?: number },
): Promise<SoundAlertDecision | null> {
  const state = getEngineState();
  if (!recordSeenEventId(state, event.eventId)) {
    return null;
  }

  const nowMs = options?.nowMs ?? Date.now();
  const [hostSettings, resolvedNotificationFilter] = await Promise.all([
    resolveHostSoundSettings(state, event.hostId, event.hostSettingsRevision, nowMs),
    resolveHostNotificationFilter(state, event.hostId, nowMs),
  ]);
  const devicePrefs = getDeviceSoundPreferences();
  const defaultMemberId = getDefaultMemberId();

  let effectiveNotificationFilter = resolvedNotificationFilter;
  if (devicePrefs.scopeMode === "follow_notification_filter" && !effectiveNotificationFilter) {
    const hasFilterReader = findNotificationFilterReaderForHost(state, event.hostId) !== null;
    // Check if another connected host already has a loaded filter (e.g. before this host's runtime bound or when unsupported/unavailable).
    for (const entry of state.hostNotificationFilterCache.values()) {
      if (entry.filter.mode === "selected") {
        effectiveNotificationFilter = entry.filter;
        break;
      }
      effectiveNotificationFilter ??= entry.filter;
    }
    if (!effectiveNotificationFilter && defaultMemberId) {
      effectiveNotificationFilter = {
        mode: "selected",
        ownerIds: [defaultMemberId],
        includeUnclaimed: false,
        includeSystemBot: false,
        events: {
          agentFinished: true,
          agentPermission: true,
          agentError: true,
          terminal: true,
          plugin: true,
        },
      };
    } else if (!effectiveNotificationFilter && hasFilterReader) {
      // Host exposes notification filtering but failed to load or returned unsupported without a fallback: fail closed.
      effectiveNotificationFilter = {
        mode: "selected",
        ownerIds: [],
        includeUnclaimed: false,
        includeSystemBot: false,
        events: {
          agentFinished: true,
          agentPermission: true,
          agentError: true,
          terminal: true,
          plugin: true,
        },
      };
    }
  }

  const memberTeams = resolveMemberTeamsForSound(event.hostId, defaultMemberId);
  let workspaceOverride = null;
  if (event.workspaceId) {
    const pendingOptimistic = getPendingOptimisticWorkspaceSoundOverride(
      event.hostId,
      event.workspaceId,
    );
    if (pendingOptimistic.hasPending) {
      workspaceOverride = pendingOptimistic.value;
    } else if (event.workspaceOverride !== undefined) {
      workspaceOverride = event.workspaceOverride;
    } else {
      workspaceOverride = resolveEffectiveWorkspaceSoundOverride(event.hostId, event.workspaceId);
    }
  }
  const activeWs = getActiveTeamCollabWorkspace();
  const isActiveWorkspace = Boolean(
    activeWs &&
    event.workspaceId &&
    activeWs.hostId === event.hostId &&
    activeWs.workspaceId === event.workspaceId,
  );
  const isAppFocused = resolveClientAppFocused();
  const cooldownSnapshot: SoundAlertCooldownState = {
    lastPlayedAtMs: state.cooldownState.lastPlayedAtMs,
    lastPlayedByEventKind: { ...state.cooldownState.lastPlayedByEventKind },
    lastCompletedAtMs: state.cooldownState.lastCompletedAtMs,
  };

  const decision = resolveSoundAlertDecision({
    event,
    hostSettings,
    devicePrefs,
    defaultMemberId,
    memberTeams,
    notificationFilter: effectiveNotificationFilter,
    workspaceOverride,
    isAppFocused,
    isActiveWorkspace,
    nowMs,
    cooldownState: cooldownSnapshot,
  });

  if (decision.shouldPlay && decision.toneId) {
    state.cooldownState.lastPlayedAtMs = nowMs;
    state.cooldownState.lastPlayedByEventKind[decision.eventKind] = nowMs;
    if (decision.eventKind === "task.completed" || decision.eventKind === "task.pr_created") {
      state.cooldownState.lastCompletedAtMs = nowMs;
    }

    const spec = getToneSpec(decision.toneId);
    if (spec) {
      enqueueSoundPlayback(state, {
        toneSpec: spec,
        volume: decision.volume,
        hostId: event.hostId,
        priority: HIGH_PRIORITY_SOUND_EVENTS.has(decision.eventKind) ? 2 : 1,
        enqueuedAtMs: nowMs,
        eventKind: decision.eventKind,
      });
    }
  }

  return decision;
}

/** Immediately plays a single tone ID for settings or picker preview. */
export async function previewSoundTone(toneId: string, volume?: number): Promise<void> {
  const spec = getToneSpec(toneId);
  if (!spec) {
    return;
  }
  const prefs = getDeviceSoundPreferences();
  const effectiveVolume =
    typeof volume === "number" && Number.isFinite(volume) ? volume : prefs.volume;
  if (effectiveVolume <= 0) {
    return;
  }
  await playToneThroughHostOrFallback(spec, effectiveVolume, null);
}

/** Plays a sound pack's completion tone followed by its waiting tone (~180ms apart). */
export async function previewSoundPack(packId: SoundPackId, volume?: number): Promise<void> {
  const prefs = getDeviceSoundPreferences();
  const effectiveVolume =
    typeof volume === "number" && Number.isFinite(volume) ? volume : prefs.volume;
  if (effectiveVolume <= 0) {
    return;
  }
  const completedSpec = getDefaultToneForEvent(packId, "task.completed");
  const waitingSpec = getDefaultToneForEvent(packId, "waiting.permission_tool");
  await playToneThroughHostOrFallback(completedSpec, effectiveVolume, null);
  await new Promise<void>((resolve) => {
    setTimeout(resolve, PACK_PREVIEW_GAP_MS);
  });
  await playToneThroughHostOrFallback(waitingSpec, effectiveVolume, null);
}

export async function flushSoundPlaybackQueueForTests(): Promise<void> {
  const state = getEngineState();
  if (state.drainingPromise) {
    await state.drainingPromise;
  }
}

export function getSoundEngineDebugSnapshotForTests(): {
  wavCacheSize: number;
  queueLength: number;
  queuedToneIds: string[];
  seenEventCount: number;
  cachedHostSettingsCount: number;
} {
  const state = getEngineState();
  return {
    wavCacheSize: state.wavCache.size,
    queueLength: state.playbackQueue.length,
    queuedToneIds: state.playbackQueue.map((item) => item.toneSpec.id),
    seenEventCount: state.recentEventIds.length,
    cachedHostSettingsCount: state.hostSettingsCache.size,
  };
}

export function resetSoundEngineForTests(): void {
  const root = globalThis as SoundEngineGlobalContainer;
  root.__teamCollabSoundEngine = undefined;
}
