// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { listLiveAgentsForSweep } from "../server/bot-sweep-helpers.js";
import {
  DEFAULT_HOST_SNAPSHOT_TTL_MS,
  HOST_LIST_MAX_PAGE_LIMIT,
  HostSnapshotService,
  MAX_HOST_LIST_MAX_PAGES,
  normalizeHostAgentEntry,
  normalizeHostPageInfo,
  paginateHostList,
  toActiveAgentSnapshot,
  toLiveAgentMeta,
  toLiveAgentState,
  toSweepLiveAgentInfo,
} from "../server/host-snapshot-service.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function walkTypeScriptFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTypeScriptFiles(full));
    } else if (entry.isFile() && /\.(?:ts|tsx|mts|cts)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("normalizeHostPageInfo", () => {
  it("normalizes hasMore/nextCursor, hasNextPage/endCursor, and mixed shapes", () => {
    expect(normalizeHostPageInfo({ hasMore: true, nextCursor: "c1" })).toEqual({
      hasMore: true,
      nextCursor: "c1",
    });
    expect(normalizeHostPageInfo({ hasNextPage: true, endCursor: "c2" })).toEqual({
      hasMore: true,
      nextCursor: "c2",
    });
    expect(normalizeHostPageInfo({ hasMore: true, endCursor: "c3" })).toEqual({
      hasMore: true,
      nextCursor: "c3",
    });
    expect(normalizeHostPageInfo({ hasNextPage: true, nextCursor: "c4" })).toEqual({
      hasMore: true,
      nextCursor: "c4",
    });
    expect(normalizeHostPageInfo({ hasMore: false, hasNextPage: true, endCursor: "c5" })).toEqual({
      hasMore: true,
      nextCursor: "c5",
    });
    expect(normalizeHostPageInfo({ hasMore: true, nextCursor: "   " })).toEqual({
      hasMore: false,
      nextCursor: null,
    });
    expect(normalizeHostPageInfo(null)).toEqual({
      hasMore: false,
      nextCursor: null,
    });
  });
});

describe("paginateHostList", () => {
  it("follows mixed pagination cursors and clamps pageLimit to [1, 200]", async () => {
    const seenPages: Array<{ limit: number; cursor?: string }> = [];
    const res = await paginateHostList<{ id: string }>({
      pageLimit: 999,
      fetchPage: async (page) => {
        seenPages.push(page);
        if (!page.cursor) {
          return {
            entries: [{ id: "a" }],
            pageInfo: { hasMore: true, nextCursor: "c1" },
          };
        }
        if (page.cursor === "c1") {
          return {
            entries: [{ id: "b" }],
            pageInfo: { hasNextPage: true, endCursor: "c2" },
          };
        }
        return {
          entries: [{ id: "c" }],
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
    });

    expect(seenPages).toEqual([
      { limit: HOST_LIST_MAX_PAGE_LIMIT },
      { limit: HOST_LIST_MAX_PAGE_LIMIT, cursor: "c1" },
      { limit: HOST_LIST_MAX_PAGE_LIMIT, cursor: "c2" },
    ]);
    expect(res).toEqual({
      entries: [{ id: "a" }, { id: "b" }, { id: "c" }],
      complete: true,
      pagesFetched: 3,
      truncatedReason: "none",
    });

    const lowLimitPages: number[] = [];
    await paginateHostList({
      pageLimit: 0,
      fetchPage: async (page) => {
        lowLimitPages.push(page.limit);
        return { entries: [], pageInfo: { hasMore: false } };
      },
    });
    expect(lowLimitPages).toEqual([1]);
  });

  it("stops on self-loop (A -> A) and multi-step cursor cycle (A -> B -> A)", async () => {
    const selfLoop = await paginateHostList<{ id: string }>({
      fetchPage: async (page) => ({
        entries: [{ id: page.cursor ?? "root" }],
        pageInfo: { hasMore: true, nextCursor: "A" },
      }),
    });
    expect(selfLoop.complete).toBe(false);
    expect(selfLoop.truncatedReason).toBe("cursor_cycle");
    expect(selfLoop.pagesFetched).toBe(2);

    const multiStep = await paginateHostList<{ id: string }>({
      fetchPage: async (page) => {
        if (!page.cursor) {
          return { entries: [{ id: "0" }], pageInfo: { hasMore: true, nextCursor: "A" } };
        }
        if (page.cursor === "A") {
          return { entries: [{ id: "1" }], pageInfo: { hasNextPage: true, endCursor: "B" } };
        }
        return { entries: [{ id: "2" }], pageInfo: { hasMore: true, endCursor: "A" } };
      },
    });
    expect(multiStep.complete).toBe(false);
    expect(multiStep.truncatedReason).toBe("cursor_cycle");
    expect(multiStep.pagesFetched).toBe(3);
  });

  it("marks complete: false with max_pages when hitting maxPages cap", async () => {
    const res = await paginateHostList<{ id: string }>({
      maxPages: 3,
      fetchPage: async (page) => ({
        entries: [{ id: page.cursor ?? "p0" }],
        pageInfo: { hasMore: true, nextCursor: `c_${page.cursor ?? "0"}` },
      }),
    });
    expect(res.complete).toBe(false);
    expect(res.truncatedReason).toBe("max_pages");
    expect(res.pagesFetched).toBe(3);
  });

  it("supports earlyStop without fetching subsequent pages", async () => {
    const fetchPage = vi.fn(async (page: { limit: number; cursor?: string }) => ({
      entries: [{ id: page.cursor ? "target" : "other" }],
      pageInfo: { hasMore: true, nextCursor: "c1" },
    }));
    const res = await paginateHostList<{ id: string }>({
      fetchPage,
      earlyStop: (collected) => collected.some((x) => x.id === "target"),
    });
    expect(res.complete).toBe(false);
    expect(res.truncatedReason).toBe("early_stop");
    expect(res.pagesFetched).toBe(2);
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it("supports last_wins, first_wins, and none dedupe policies", async () => {
    const pages = [
      {
        entries: [
          { id: "x", v: 1 },
          { id: "y", v: 1 },
        ],
        pageInfo: { hasMore: true, nextCursor: "c1" },
      },
      { entries: [{ id: "x", v: 2 }], pageInfo: { hasMore: false } },
    ];
    const run = (dedupePolicy: "last_wins" | "first_wins" | "none") => {
      let idx = 0;
      return paginateHostList<{ id: string; v: number }>({
        getKey: (e) => e.id,
        dedupePolicy,
        fetchPage: async () => pages[idx++]!,
      });
    };
    expect((await run("last_wins")).entries).toEqual([
      { id: "x", v: 2 },
      { id: "y", v: 1 },
    ]);
    expect((await run("first_wins")).entries).toEqual([
      { id: "x", v: 1 },
      { id: "y", v: 1 },
    ]);
    expect((await run("none")).entries).toEqual([
      { id: "x", v: 1 },
      { id: "y", v: 1 },
      { id: "x", v: 2 },
    ]);
  });
});

describe("HostSnapshotService", () => {
  it("coalesces concurrent calls into 1 agents.list call, enforces 2s TTL, and increments version", async () => {
    let clock = 1_000;
    const deferred = createDeferred<{ entries: unknown[]; pageInfo: { hasMore: boolean } }>();
    const listMock = vi.fn(() => deferred.promise);
    const paseo = { agents: { list: listMock } } as never;
    const svc = new HostSnapshotService({ ttlMs: DEFAULT_HOST_SNAPSHOT_TTL_MS, now: () => clock });

    // Simulate concurrent callers: bots.list / tasks_list / brain_read / graph
    const p1 = svc.getLiveAgentsSnapshot(paseo);
    const p2 = svc.getLiveAgentsSnapshot(paseo);
    const p3 = svc.getLiveAgentsSnapshot(paseo);
    const p4 = svc.getLiveAgentsSnapshot(paseo);

    expect(listMock).toHaveBeenCalledTimes(1);
    expect(listMock).toHaveBeenCalledWith({
      includeBackground: true,
      page: { limit: HOST_LIST_MAX_PAGE_LIMIT },
    });

    deferred.resolve({
      entries: [{ id: "ag_1", status: "running", background: true }],
      pageInfo: { hasMore: false },
    });
    const [s1, s2, s3, s4] = await Promise.all([p1, p2, p3, p4]);
    expect(s1?.version).toBe(1);
    expect(s2).toBe(s1);
    expect(s3).toBe(s1);
    expect(s4).toBe(s1);

    // Within 2s TTL -> cache hit
    clock = 2_999;
    const sHit = await svc.getLiveAgentsSnapshot(paseo);
    expect(sHit).toBe(s1);
    expect(listMock).toHaveBeenCalledTimes(1);

    // At 2s TTL expiry -> fresh fetch with version incremented
    clock = 3_000;
    listMock.mockImplementationOnce(async () => ({
      entries: [{ id: "ag_1", status: "idle", background: false }],
      pageInfo: { hasMore: false },
    }));
    const sExpired = await svc.getLiveAgentsSnapshot(paseo);
    expect(listMock).toHaveBeenCalledTimes(2);
    expect(sExpired?.version).toBe(2);
    expect(sExpired?.byId.get("ag_1")?.status).toBe("idle");
  });

  it("isolates includeArchived cache from active snapshot", async () => {
    const listMock = vi.fn(async (req: { includeArchived?: boolean }) => ({
      entries: req.includeArchived
        ? [
            { id: "ag_live", status: "idle" },
            { id: "ag_arch", status: "closed", archivedAt: "2026-01-01T00:00:00.000Z" },
          ]
        : [{ id: "ag_live", status: "idle" }],
      pageInfo: { hasMore: false },
    }));
    const paseo = { agents: { list: listMock } } as never;
    const svc = new HostSnapshotService({ now: () => 5_000 });

    const active = await svc.getLiveAgentsSnapshot(paseo);
    const withArchived = await svc.getLiveAgentsSnapshot(paseo, { includeArchived: true });
    const activeAgain = await svc.getLiveAgentsSnapshot(paseo);

    expect(listMock).toHaveBeenCalledTimes(2);
    expect(active?.byId.has("ag_arch")).toBe(false);
    expect(withArchived?.byId.has("ag_arch")).toBe(true);
    expect(activeAgain).toBe(active);
  });

  it("guards against generation races on invalidateAgents/invalidateWorkspaces/dispose", async () => {
    const deferred = createDeferred<{ entries: unknown[]; pageInfo: { hasMore: boolean } }>();
    const listAgents = vi.fn(() => deferred.promise);
    const listWorkspaces = vi.fn(async () => ({
      entries: [{ id: "ws_1", name: "Acme" }],
      pageInfo: { hasMore: false },
    }));
    const paseo = { agents: { list: listAgents }, workspaces: { list: listWorkspaces } } as never;
    const svc = new HostSnapshotService({ now: () => 10_000 });

    // Load workspaces first
    const wsSnap = await svc.getWorkspacesSnapshot(paseo);
    expect(wsSnap?.entries).toHaveLength(1);

    // Start in-flight agents fetch, then invalidate agents only
    const stalePromise = svc.getLiveAgentsSnapshot(paseo);
    svc.invalidateAgents();
    // Workspaces cache must remain intact
    const wsHit = await svc.getWorkspacesSnapshot(paseo);
    expect(wsHit).toBe(wsSnap);
    expect(listWorkspaces).toHaveBeenCalledTimes(1);

    deferred.resolve({
      entries: [{ id: "ag_stale", status: "running" }],
      pageInfo: { hasMore: false },
    });
    await stalePromise;

    // Next call must NOT see stale writeback
    listAgents.mockImplementationOnce(async () => ({
      entries: [{ id: "ag_fresh", status: "idle" }],
      pageInfo: { hasMore: false },
    }));
    const freshSnap = await svc.getLiveAgentsSnapshot(paseo);
    expect(listAgents).toHaveBeenCalledTimes(2);
    expect(freshSnap?.byId.has("ag_stale")).toBe(false);
    expect(freshSnap?.byId.has("ag_fresh")).toBe(true);

    // invalidateWorkspaces clears workspaces only
    svc.invalidateWorkspaces();
    await svc.getWorkspacesSnapshot(paseo);
    expect(listWorkspaces).toHaveBeenCalledTimes(2);
    expect(await svc.getLiveAgentsSnapshot(paseo)).toBe(freshSnap);

    // dispose returns null and prevents further fetches
    svc.dispose();
    expect(await svc.getLiveAgentsSnapshot(paseo)).toBeNull();
    expect(await svc.getWorkspacesSnapshot(paseo)).toBeNull();
  });

  it("never negative-caches errors and honors throwOnError per caller", async () => {
    const deferred = createDeferred<{ entries: unknown[]; pageInfo: { hasMore: boolean } }>();
    const listMock = vi.fn(() => deferred.promise);
    const paseo = { agents: { list: listMock } } as never;
    const svc = new HostSnapshotService({ now: () => 20_000 });

    const silentPromise = svc.getLiveAgentsSnapshot(paseo);
    const strictPromise = svc.getLiveAgentsSnapshot(paseo, { throwOnError: true });
    deferred.reject(new Error("boom"));

    expect(await silentPromise).toBeNull();
    await expect(strictPromise).rejects.toThrow("boom");

    // Next call immediately retries (no negative cache, inFlight released)
    listMock.mockImplementationOnce(async () => ({
      entries: [{ id: "ag_ok", status: "idle" }],
      pageInfo: { hasMore: false },
    }));
    const recovered = await svc.getLiveAgentsSnapshot(paseo);
    expect(listMock).toHaveBeenCalledTimes(2);
    expect(recovered?.byId.has("ag_ok")).toBe(true);
  });

  it("projects normalized agents cleanly into all 4 domain views", () => {
    const normalized = normalizeHostAgentEntry({
      agent: {
        id: "ag_42",
        title: "  Worker  ",
        status: "Running",
        workspaceId: "ws_1",
        cwd: "/tmp/repo",
        background: false,
        labels: { "paseo.parent-agent-id": "ag_parent", extra: 123 },
        metadata: { "team-collab.task-id": "tsk_0123456789abcdef" },
        updatedAt: "2026-12-28T10:00:00.000Z",
        lastActivityAt: "2026-12-28T09:59:00.000Z",
        runtimeInfo: { provider: "codex", model: "gpt-5", modeId: "code" },
        availableModes: [{ id: "code" }, "plan"],
        pendingPermissions: [{ id: "p1", kind: "other", name: "bash" }],
        waitingOn: 2,
        localWaitingOn: 1,
        backgroundWork: { count: 3 },
      },
    })!;

    expect(toLiveAgentMeta(normalized)).toMatchObject({
      id: "ag_42",
      title: "Worker",
      lastActivityAt: "2026-12-28T10:00:00.000Z",
      parentAgentId: "ag_parent",
      pendingPermissions: 1,
      waitingOn: 2,
      localWaitingOn: 1,
      backgroundWorkCount: 3,
      metadataTaskId: "tsk_0123456789abcdef",
    });
    expect(toLiveAgentState(normalized)).toMatchObject({
      title: "Worker",
      status: "Running",
      provider: "codex",
      model: "gpt-5",
      currentModeId: "code",
      availableModeIds: ["code", "plan"],
      parentAgentId: "ag_parent",
      backgroundWorkCount: 3,
    });
    expect(toSweepLiveAgentInfo(normalized)).toEqual({
      id: "ag_42",
      parentAgentId: "ag_parent",
      status: "running",
      archivedAt: null,
      lastActivityAt: "2026-12-28T09:59:00.000Z",
      pendingPermissions: 1,
      waitingOn: 2,
      localWaitingOn: 1,
    });
    expect(toActiveAgentSnapshot(normalized)).toMatchObject({
      id: "ag_42",
      title: "  Worker  ",
      labels: { "paseo.parent-agent-id": "ag_parent" },
      lastActivityAt: "2026-12-28T09:59:00.000Z",
      parentAgentId: "ag_parent",
    });
  });

  it("listLiveAgentsForSweep fails closed (returns null) when snapshot is incomplete", async () => {
    const svc = new HostSnapshotService();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const loopingPaseo = {
        agents: {
          list: async () => ({
            entries: [{ id: "ag_1", status: "running" }],
            pageInfo: { hasMore: true, nextCursor: "loop" },
          }),
        },
      } as never;
      expect(await listLiveAgentsForSweep(loopingPaseo, "Test sweep", svc)).toBeNull();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("forceRefresh skips cached and in-flight entries and updates cache when generation is unchanged", async () => {
    const firstInFlight = createDeferred<{ entries: unknown[]; pageInfo: { hasMore: boolean } }>();
    const forcedInFlight = createDeferred<{ entries: unknown[]; pageInfo: { hasMore: boolean } }>();
    const afterForcedInFlight = createDeferred<{
      entries: unknown[];
      pageInfo: { hasMore: boolean };
    }>();
    const listMock = vi
      .fn()
      .mockImplementationOnce(() => ({
        entries: [{ id: "ag_cached", status: "idle" }],
        pageInfo: { hasMore: false },
      }))
      .mockImplementationOnce(() => forcedInFlight.promise)
      .mockImplementationOnce(() => firstInFlight.promise)
      .mockImplementationOnce(() => afterForcedInFlight.promise);
    const paseo = { agents: { list: listMock } } as never;
    let clock = 50_000;
    const svc = new HostSnapshotService({ now: () => clock });

    // Populate cache (v1), then verify forceRefresh skips cached snapshot and writes back (v2)
    const cached1 = await svc.getLiveAgentsSnapshot(paseo);
    expect(cached1?.version).toBe(1);
    expect(cached1?.byId.has("ag_cached")).toBe(true);

    const pForcedCachedSkip = svc.getLiveAgentsSnapshot(paseo, { forceRefresh: true });
    expect(listMock).toHaveBeenCalledTimes(2);
    forcedInFlight.resolve({
      entries: [{ id: "ag_forced_1", status: "idle" }],
      pageInfo: { hasMore: false },
    });
    const forced1 = await pForcedCachedSkip;
    expect(forced1?.version).toBe(2);
    expect(await svc.getLiveAgentsSnapshot(paseo)).toBe(forced1);

    // Expire cache, start regular A, then forceRefresh B skips A's in-flight and clears it for C
    clock = 52_500;
    const pRegular = svc.getLiveAgentsSnapshot(paseo);
    const pAfterForced = svc.getLiveAgentsSnapshot(paseo, { forceRefresh: true });
    expect(listMock).toHaveBeenCalledTimes(4);

    afterForcedInFlight.resolve({
      entries: [{ id: "ag_forced_2", status: "idle" }],
      pageInfo: { hasMore: false },
    });
    const forced2 = await pAfterForced;
    expect(forced2?.version).toBe(3);

    firstInFlight.resolve({
      entries: [{ id: "ag_stale", status: "running" }],
      pageInfo: { hasMore: false },
    });
    await pRegular;

    const cachedAfter = await svc.getLiveAgentsSnapshot(paseo);
    expect(cachedAfter).toBe(forced2);
    expect(cachedAfter?.byId.has("ag_forced_2")).toBe(true);
    expect(cachedAfter?.byId.has("ag_stale")).toBe(false);
    expect(listMock).toHaveBeenCalledTimes(4);
  });

  it("prevents stale regular or 20-page truncated responses from overwriting newer forceRefresh or 50-page complete snapshots", async () => {
    // Case 1: regular A starts -> forceRefresh B starts & finishes first (v1) -> A finishes later
    const reqA = createDeferred<{ entries: unknown[]; pageInfo: { hasMore: boolean } }>();
    const reqB = createDeferred<{ entries: unknown[]; pageInfo: { hasMore: boolean } }>();
    const listMock1 = vi
      .fn()
      .mockImplementationOnce(() => reqA.promise)
      .mockImplementationOnce(() => reqB.promise);
    const paseo1 = { agents: { list: listMock1 } } as never;
    const svc1 = new HostSnapshotService({ now: () => 60_000 });

    const pA = svc1.getLiveAgentsSnapshot(paseo1);
    const pB = svc1.getLiveAgentsSnapshot(paseo1, { forceRefresh: true });
    reqB.resolve({
      entries: [{ id: "ag_b", status: "idle" }],
      pageInfo: { hasMore: false },
    });
    const snapB = await pB;
    expect(snapB?.version).toBe(1);

    reqA.resolve({
      entries: [{ id: "ag_a_old", status: "running" }],
      pageInfo: { hasMore: false },
    });
    const snapA = await pA;
    expect(snapA?.version).toBe(1);
    expect(await svc1.getLiveAgentsSnapshot(paseo1)).toBe(snapB);
    expect(listMock1).toHaveBeenCalledTimes(2);

    // Case 2: slow maxPages=20 truncated A starts -> maxPages=50 complete B starts & finishes first -> A finishes later
    // Also verify A finishing while B is still in-flight does NOT clear B's inFlight pointer
    const page20First = createDeferred<{
      entries: unknown[];
      pageInfo: { hasMore: boolean; nextCursor?: string };
    }>();
    const page50First = createDeferred<{ entries: unknown[]; pageInfo: { hasMore: boolean } }>();
    let callCount = 0;
    const paseo2 = {
      agents: {
        list: vi.fn((req: { page?: { cursor?: string } }) => {
          callCount += 1;
          if (!req.page?.cursor) {
            return callCount === 1 ? page20First.promise : page50First.promise;
          }
          const idx = Number(req.page.cursor);
          return Promise.resolve({
            entries: [{ id: `ag_trunc_${idx}`, status: "idle" }],
            pageInfo: { hasMore: true, nextCursor: String(idx + 1) },
          });
        }),
      },
    } as never;
    const svc2 = new HostSnapshotService({ now: () => 70_000 });

    const p20 = svc2.getLiveAgentsSnapshot(paseo2, { maxPages: 20 });
    const p50 = svc2.getLiveAgentsSnapshot(paseo2, { maxPages: MAX_HOST_LIST_MAX_PAGES });
    const p50Joiner = svc2.getLiveAgentsSnapshot(paseo2, { maxPages: MAX_HOST_LIST_MAX_PAGES });
    expect(callCount).toBe(2); // p50Joiner coalesced onto p50

    page50First.resolve({
      entries: [{ id: "ag_complete_50", status: "idle" }],
      pageInfo: { hasMore: false },
    });
    const [snap50, snap50Joined] = await Promise.all([p50, p50Joiner]);
    expect(snap50?.complete).toBe(true);
    expect(snap50?.version).toBe(1);
    expect(snap50Joined).toBe(snap50);

    page20First.resolve({
      entries: [{ id: "ag_trunc_0", status: "running" }],
      pageInfo: { hasMore: true, nextCursor: "1" },
    });
    const snap20 = await p20;
    expect(snap20?.complete).toBe(false);
    expect(snap20?.version).toBe(1);

    const cachedFinal = await svc2.getLiveAgentsSnapshot(paseo2, {
      maxPages: MAX_HOST_LIST_MAX_PAGES,
    });
    expect(cachedFinal).toBe(snap50);
    expect(cachedFinal?.complete).toBe(true);
    expect(cachedFinal?.version).toBe(1);
  });

  it("enforces maxPages cache upgrade rules (20 truncated misses 50, 20 complete hits 50)", async () => {
    let mode: "truncate" | "complete" = "truncate";
    const listMock = vi.fn(async (req: { page?: { cursor?: string } }) => {
      if (mode === "truncate") {
        const next = req.page?.cursor ? String(Number(req.page.cursor) + 1) : "1";
        return {
          entries: [{ id: `ag_${next}`, status: "idle" }],
          pageInfo: { hasMore: true, nextCursor: next },
        };
      }
      return {
        entries: [{ id: "ag_done", status: "idle" }],
        pageInfo: { hasMore: false },
      };
    });
    const paseo = { agents: { list: listMock } } as never;
    const svc = new HostSnapshotService({ now: () => 80_000 });

    // 20-page truncated snapshot
    const trunc20 = await svc.getLiveAgentsSnapshot(paseo, { maxPages: 20 });
    expect(trunc20?.complete).toBe(false);
    expect(trunc20?.truncatedReason).toBe("max_pages");
    expect(listMock).toHaveBeenCalledTimes(20);

    // 50-page request must NOT reuse 20-page truncated snapshot
    const trunc50 = await svc.getLiveAgentsSnapshot(paseo, { maxPages: MAX_HOST_LIST_MAX_PAGES });
    expect(listMock).toHaveBeenCalledTimes(70);
    expect(trunc50?.version).toBe(2);

    // Now test complete 20-page snapshot reused by 50-page request
    svc.invalidateAgents();
    listMock.mockClear();
    mode = "complete";

    const complete20 = await svc.getLiveAgentsSnapshot(paseo, { maxPages: 20 });
    expect(complete20?.complete).toBe(true);
    expect(listMock).toHaveBeenCalledTimes(1);

    const reused50 = await svc.getLiveAgentsSnapshot(paseo, { maxPages: MAX_HOST_LIST_MAX_PAGES });
    expect(reused50).toBe(complete20);
    expect(listMock).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent getWorkspacesSnapshot calls and never negative-caches errors", async () => {
    const deferred = createDeferred<{ entries: unknown[]; pageInfo: { hasMore: boolean } }>();
    const listMock = vi.fn(() => deferred.promise);
    const paseo = { workspaces: { list: listMock } } as never;
    const svc = new HostSnapshotService({ now: () => 90_000 });

    const p1 = svc.getWorkspacesSnapshot(paseo);
    const p2 = svc.getWorkspacesSnapshot(paseo, { throwOnError: true });
    expect(listMock).toHaveBeenCalledTimes(1);

    deferred.reject(new Error("ws down"));
    expect(await p1).toBeNull();
    await expect(p2).rejects.toThrow("ws down");

    // Retry immediately succeeds (no negative cache) and coalesces concurrent callers
    const okDeferred = createDeferred<{ entries: unknown[]; pageInfo: { hasMore: boolean } }>();
    listMock.mockImplementationOnce(() => okDeferred.promise);
    const ok1 = svc.getWorkspacesSnapshot(paseo);
    const ok2 = svc.getWorkspacesSnapshot(paseo);
    expect(listMock).toHaveBeenCalledTimes(2);
    okDeferred.resolve({
      entries: [{ id: "ws_1", name: "Acme" }],
      pageInfo: { hasMore: false },
    });
    const [s1, s2] = await Promise.all([ok1, ok2]);
    expect(s1?.version).toBe(1);
    expect(s2).toBe(s1);
  });
});

describe("Static guard: no unmigrated Paseo list pagination loops", () => {
  it("forbids direct workspaces.list / agents.list calls outside host-snapshot-service.ts (and Lane A allowlist)", () => {
    const repoRoot = process.cwd();
    const files = [
      path.join(repoRoot, "index.server.ts"),
      ...walkTypeScriptFiles(path.join(repoRoot, "server")),
    ];
    // Temporary allowlist: server/attribution-guard.ts is owned by Lane A and will be migrated after merge.
    const allowlist = new Set(["server/host-snapshot-service.ts", "server/attribution-guard.ts"]);
    const offenders: string[] = [];
    const callPattern = /\b(?:workspaces|agents)\.list\s*!?\s*\(/g;

    for (const file of files) {
      const rel = path.relative(repoRoot, file).replace(/\\/g, "/");
      if (allowlist.has(rel)) continue;
      const stripped = stripComments(fs.readFileSync(file, "utf8"));
      if (callPattern.test(stripped)) {
        offenders.push(rel);
      }
      callPattern.lastIndex = 0;
    }

    expect(offenders).toEqual([]);
  });

  it("forbids touching providers.snapshot() in server/host-snapshot-service.ts", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "server/host-snapshot-service.ts"),
      "utf8",
    );
    expect(stripComments(source)).not.toMatch(/providers\s*\.\s*snapshot\s*\(/);
  });
});
