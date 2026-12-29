// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCanonicalRpcCacheKey,
  DEFAULT_RPC_READ_CACHE_TTL_MS,
  normalizeSortedUniqueStrings,
  RpcReadCache,
} from "../server/rpc-read-cache.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("RpcReadCache", () => {
  it("normalizes canonical cache keys and sorted unique string lists", () => {
    expect(normalizeSortedUniqueStrings(undefined)).toBeNull();
    expect(normalizeSortedUniqueStrings(null)).toBeNull();
    expect(normalizeSortedUniqueStrings([" ws-b ", "ws-a", "ws-b", ""])).toEqual(["ws-a", "ws-b"]);

    const keyA = buildCanonicalRpcCacheKey({
      b: 2,
      a: 1,
      ignored: undefined,
      nested: { y: true, x: "ok", skip: undefined },
    });
    const keyB = buildCanonicalRpcCacheKey({
      nested: { x: "ok", y: true },
      a: 1,
      b: 2,
    });
    expect(keyA).toBe(keyB);
    expect(keyA).not.toContain("ignored");
  });

  it("caches responses for the short TTL and refreshes after expiry", async () => {
    let nowMs = 1_000;
    let calls = 0;
    const cache = new RpcReadCache({
      defaultTtlMs: DEFAULT_RPC_READ_CACHE_TTL_MS,
      now: () => nowMs,
    });

    const first = await cache.getOrLoad("bots.get", '{"botId":"b1"}', async () => {
      calls += 1;
      return { seq: calls };
    });
    expect(first).toEqual({ seq: 1 });
    expect(calls).toBe(1);
    expect(cache.size()).toBe(1);

    nowMs += DEFAULT_RPC_READ_CACHE_TTL_MS - 1;
    const second = await cache.getOrLoad("bots.get", '{"botId":"b1"}', async () => {
      calls += 1;
      return { seq: calls };
    });
    expect(second).toEqual({ seq: 1 });
    expect(calls).toBe(1);

    nowMs += 1;
    const third = await cache.getOrLoad("bots.get", '{"botId":"b1"}', async () => {
      calls += 1;
      return { seq: calls };
    });
    expect(third).toEqual({ seq: 2 });
    expect(calls).toBe(2);
  });

  it("coalesces concurrent requests with the same key via single-flight", async () => {
    const deferred = createDeferred<{ value: number }>();
    let calls = 0;
    const cache = new RpcReadCache({ defaultTtlMs: 2_000 });

    const p1 = cache.getOrLoad("bots.list", "actor:a", () => {
      calls += 1;
      return deferred.promise;
    });
    const p2 = cache.getOrLoad("bots.list", "actor:a", () => {
      calls += 1;
      return Promise.resolve({ value: 999 });
    });
    const p3 = cache.getOrLoad("bots.list", "actor:b", async () => {
      calls += 1;
      return { value: 2 };
    });

    expect(calls).toBe(2);
    expect(cache.inFlightSize()).toBe(2); // actor:a (shared by p1/p2) + actor:b (p3)

    deferred.resolve({ value: 1 });
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual({ value: 1 });
    expect(r2).toEqual({ value: 1 });
    expect(r3).toEqual({ value: 2 });
    expect(cache.inFlightSize()).toBe(0);
    expect(cache.size()).toBe(2);
  });

  it("does not cache failures and clears in-flight entry immediately", async () => {
    const deferred = createDeferred<string>();
    let calls = 0;
    const cache = new RpcReadCache({ defaultTtlMs: 2_000 });

    const p1 = cache.getOrLoad("triage.snapshot", "k1", () => {
      calls += 1;
      return deferred.promise;
    });
    const p2 = cache.getOrLoad("triage.snapshot", "k1", () => {
      calls += 1;
      return Promise.resolve("should-not-run");
    });

    deferred.reject(new Error("boom"));
    await expect(p1).rejects.toThrow("boom");
    await expect(p2).rejects.toThrow("boom");
    expect(calls).toBe(1);
    expect(cache.size()).toBe(0);
    expect(cache.inFlightSize()).toBe(0);

    const retry = await cache.getOrLoad("triage.snapshot", "k1", async () => {
      calls += 1;
      return "recovered";
    });
    expect(retry).toBe("recovered");
    expect(calls).toBe(2);
    expect(cache.size()).toBe(1);
  });

  it("handles synchronous loader throws without polluting in-flight or cache", async () => {
    const cache = new RpcReadCache({ defaultTtlMs: 2_000 });
    await expect(
      cache.getOrLoad("bots.get", "sync-err", () => {
        throw new Error("sync boom");
      }),
    ).rejects.toThrow("sync boom");
    expect(cache.size()).toBe(0);
    expect(cache.inFlightSize()).toBe(0);
  });

  it("invalidates only targeted buckets and blocks stale in-flight writes after invalidation", async () => {
    const oldFlight = createDeferred<string>();
    const newFlight = createDeferred<string>();
    let calls = 0;
    const cache = new RpcReadCache({ defaultTtlMs: 2_000 });

    await cache.getOrLoad("sidebar.snapshot", "s1", async () => "sidebar-v1");

    const staleReq = cache.getOrLoad("bots.get", "b1", () => {
      calls += 1;
      return oldFlight.promise;
    });

    cache.invalidateBuckets(["bots.get"]);
    expect(cache.size()).toBe(1); // sidebar.snapshot untouched
    expect(cache.inFlightSize()).toBe(0);

    const freshReq = cache.getOrLoad("bots.get", "b1", () => {
      calls += 1;
      return newFlight.promise;
    });
    expect(calls).toBe(2);

    // Resolving the stale flight must NOT overwrite cache or evict newFlight.
    oldFlight.resolve("stale-bot");
    expect(await staleReq).toBe("stale-bot");
    expect(cache.inFlightSize()).toBe(1);

    newFlight.resolve("fresh-bot");
    expect(await freshReq).toBe("fresh-bot");
    expect(cache.inFlightSize()).toBe(0);

    const after = await cache.getOrLoad("bots.get", "b1", async () => "should-hit-cache");
    expect(after).toBe("fresh-bot");

    const sidebarAfter = await cache.getOrLoad("sidebar.snapshot", "s1", async () => "sidebar-v2");
    expect(sidebarAfter).toBe("sidebar-v1");
  });

  it("prunes expired entries before LRU eviction and enforces maxEntries", async () => {
    let nowMs = 0;
    const cache = new RpcReadCache({
      defaultTtlMs: 1_000,
      maxEntries: 2,
      now: () => nowMs,
    });

    await cache.getOrLoad("bots.get", "a", async () => "va");
    nowMs = 200;
    await cache.getOrLoad("bots.get", "b", async () => "vb");
    // Touch "a" so "b" becomes oldest.
    await cache.getOrLoad("bots.get", "a", async () => "va-miss");
    await cache.getOrLoad("bots.get", "c", async () => "vc");

    expect(cache.size()).toBe(2);
    // "a" was touched so it survived; "b" was evicted and must reload.
    expect(await cache.getOrLoad("bots.get", "a", async () => "va-new")).toBe("va");
    expect(await cache.getOrLoad("bots.get", "b", async () => "vb-new")).toBe("vb-new");

    // Advance past expiry of "a" (1000) while "b" (1200) is still live.
    nowMs = 1_100;
    await cache.getOrLoad("bots.get", "d", async () => "vd");
    expect(cache.size()).toBe(2); // expired "a" pruned, live "b" and new "d" survive
    expect(await cache.getOrLoad("bots.get", "b", async () => "vb-miss")).toBe("vb-new");
  });

  it("caches bots.brain_read with 2s TTL, single-flight, canonical key isolation, and narrow invalidation", async () => {
    let nowMs = 10_000;
    let calls = 0;
    const cache = new RpcReadCache({
      defaultTtlMs: DEFAULT_RPC_READ_CACHE_TTL_MS,
      now: () => nowMs,
    });

    const keyNull = buildCanonicalRpcCacheKey({ botId: "b1", actorMemberId: null });
    const keyNullOtherOrder = buildCanonicalRpcCacheKey({ actorMemberId: null, botId: "b1" });
    const keyOtherActor = buildCanonicalRpcCacheKey({ botId: "b1", actorMemberId: "alice" });
    const keyOtherBot = buildCanonicalRpcCacheKey({ botId: "b2", actorMemberId: null });
    expect(keyNull).toBe(keyNullOtherOrder);
    expect(keyNull).not.toBe(keyOtherActor);
    expect(keyNull).not.toBe(keyOtherBot);

    const flight = createDeferred<{ rev: number }>();
    const p1 = cache.getOrLoad("bots.brain_read", keyNull, () => {
      calls += 1;
      return flight.promise;
    });
    const p2 = cache.getOrLoad("bots.brain_read", keyNullOtherOrder, async () => {
      calls += 1;
      return { rev: 999 };
    });
    const pOtherActor = cache.getOrLoad("bots.brain_read", keyOtherActor, async () => {
      calls += 1;
      return { rev: 2 };
    });
    expect(calls).toBe(2);

    flight.resolve({ rev: 1 });
    expect(await Promise.all([p1, p2, pOtherActor])).toEqual([{ rev: 1 }, { rev: 1 }, { rev: 2 }]);

    // Warm hit within 2s TTL
    nowMs += DEFAULT_RPC_READ_CACHE_TTL_MS - 1;
    expect(
      await cache.getOrLoad("bots.brain_read", keyNull, async () => {
        calls += 1;
        return { rev: 3 };
      }),
    ).toEqual({ rev: 1 });
    expect(calls).toBe(2);

    // Other buckets stay unaffected when bots.brain_read is invalidated
    await cache.getOrLoad("triage.snapshot", "t1", async () => "triage-v1");
    await cache.getOrLoad("bots.list", "l1", async () => "list-v1");
    cache.invalidateBuckets(["bots.brain_read"]);
    expect(await cache.getOrLoad("triage.snapshot", "t1", async () => "triage-v2")).toBe(
      "triage-v1",
    );
    expect(await cache.getOrLoad("bots.list", "l1", async () => "list-v2")).toBe("list-v1");

    // Invalidating unrelated buckets must NOT wipe bots.brain_read
    await cache.getOrLoad("bots.brain_read", keyNull, async () => {
      calls += 1;
      return { rev: 4 };
    });
    expect(calls).toBe(3);
    cache.invalidateBuckets(["bots.list", "bots.get", "triage.snapshot", "sidebar.snapshot"]);
    expect(
      await cache.getOrLoad("bots.brain_read", keyNull, async () => {
        calls += 1;
        return { rev: 5 };
      }),
    ).toEqual({ rev: 4 });
    expect(calls).toBe(3);

    // invalidateAll bumps bots.brain_read generation and prevents stale in-flight population
    const staleFlight = createDeferred<{ rev: number }>();
    const staleRead = cache.getOrLoad("bots.brain_read", keyOtherBot, () => {
      calls += 1;
      return staleFlight.promise;
    });
    cache.invalidateAll();
    staleFlight.resolve({ rev: 99 });
    expect(await staleRead).toEqual({ rev: 99 });
    expect(
      await cache.getOrLoad("bots.brain_read", keyOtherBot, async () => {
        calls += 1;
        return { rev: 6 };
      }),
    ).toEqual({ rev: 6 });
    expect(calls).toBe(5);
  });

  it("clears cache and bypasses storage after dispose", async () => {
    let calls = 0;
    const cache = new RpcReadCache({ defaultTtlMs: 5_000 });
    await cache.getOrLoad("triage.snapshot", "t1", async () => {
      calls += 1;
      return calls;
    });
    expect(cache.size()).toBe(1);

    cache.dispose();
    expect(cache.size()).toBe(0);
    expect(cache.inFlightSize()).toBe(0);

    const v2 = await cache.getOrLoad("triage.snapshot", "t1", async () => {
      calls += 1;
      return calls;
    });
    expect(v2).toBe(2);
    expect(cache.size()).toBe(0);
  });

  it("retains the 5 active buckets in invalidateAll and rejects removed tasks_list bucket at type level", async () => {
    const cache = new RpcReadCache({ defaultTtlMs: 5_000 });
    const activeBuckets = [
      "bots.list",
      "bots.get",
      "bots.brain_read",
      "sidebar.snapshot",
      "triage.snapshot",
    ] as const;

    const flights = activeBuckets.map((bucket) => {
      const deferred = createDeferred<string>();
      const promise = cache.getOrLoad(bucket, "k", () => deferred.promise);
      return { bucket, deferred, promise };
    });

    // @ts-expect-error "bots.tasks_list" bucket was removed in Wave 1 G1-PR4
    const removedBucket: Parameters<RpcReadCache["getOrLoad"]>[0] = "bots.tasks_list";
    expect(removedBucket).toBeDefined();

    cache.invalidateAll();
    expect(cache.inFlightSize()).toBe(0);
    for (const flight of flights) {
      flight.deferred.resolve("stale");
      expect(await flight.promise).toBe("stale");
    }
    expect(cache.size()).toBe(0);
  });
});

describe("web visibility helpers for polling throttling", () => {
  const originalDocument = (globalThis as { document?: unknown }).document;

  afterEach(() => {
    if (originalDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = originalDocument;
    }
    vi.resetModules();
  });

  it("reports hidden state and notifies on transition back to visible on web", async () => {
    vi.doMock("react-native", () => ({
      Platform: { OS: "web" },
      AppState: { currentState: "active" },
    }));
    const listeners = new Set<() => void>();
    const fakeDoc = {
      visibilityState: "hidden",
      addEventListener: (_type: string, fn: () => void) => {
        listeners.add(fn);
      },
      removeEventListener: (_type: string, fn: () => void) => {
        listeners.delete(fn);
      },
    };
    (globalThis as { document?: unknown }).document = fakeDoc;

    const web = await import("../client/web.js");
    expect(web.isWebDocumentHidden()).toBe(true);

    const onVisible = vi.fn();
    const unsub = web.subscribeWebVisibilityChange(onVisible);

    // Still hidden -> no notification.
    listeners.forEach((fn) => fn());
    expect(onVisible).toHaveBeenCalledTimes(0);

    // Back to visible -> notifies once.
    fakeDoc.visibilityState = "visible";
    expect(web.isWebDocumentHidden()).toBe(false);
    listeners.forEach((fn) => fn());
    expect(onVisible).toHaveBeenCalledTimes(1);

    unsub();
    expect(listeners.size).toBe(0);
  });
});
