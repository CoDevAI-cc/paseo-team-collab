export type RpcReadCacheBucket =
  | "bots.list"
  | "bots.get"
  | "bots.brain_read"
  | "bots.tasks_list"
  | "sidebar.snapshot"
  | "triage.snapshot";

const ALL_RPC_READ_CACHE_BUCKETS: readonly RpcReadCacheBucket[] = [
  "bots.list",
  "bots.get",
  "bots.brain_read",
  "bots.tasks_list",
  "sidebar.snapshot",
  "triage.snapshot",
];

export const DEFAULT_RPC_READ_CACHE_TTL_MS = 2_000;
export const DEFAULT_RPC_READ_CACHE_MAX_ENTRIES = 256;

export interface RpcReadCacheOptions {
  defaultTtlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

interface CacheEntry {
  bucket: RpcReadCacheBucket;
  value: unknown;
  expiresAt: number;
}

interface InFlightEntry {
  bucket: RpcReadCacheBucket;
  promise: Promise<unknown>;
}

const KEY_SEPARATOR = "\0";

function makeFullKey(bucket: RpcReadCacheBucket, key: string): string {
  return `${bucket}${KEY_SEPARATOR}${key}`;
}

function stableNormalizeValue(value: unknown): unknown {
  if (value === undefined) {
    return undefined;
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      const normalized = stableNormalizeValue(item);
      return normalized === undefined ? null : normalized;
    });
  }
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  const keys = Object.keys(record).sort();
  for (const key of keys) {
    const normalized = stableNormalizeValue(record[key]);
    if (normalized !== undefined) {
      sorted[key] = normalized;
    }
  }
  return sorted;
}

export function normalizeSortedUniqueStrings(
  values: readonly string[] | null | undefined,
): string[] | null {
  if (values === undefined || values === null) {
    return null;
  }
  const unique = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      unique.add(trimmed);
    }
  }
  return Array.from(unique).sort();
}

export function buildCanonicalRpcCacheKey(parts: Record<string, unknown>): string {
  return JSON.stringify(stableNormalizeValue(parts));
}

export class RpcReadCache {
  private readonly defaultTtlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private readonly bucketGenerations = new Map<RpcReadCacheBucket, number>();
  private disposed = false;

  constructor(options?: RpcReadCacheOptions) {
    this.defaultTtlMs = Math.max(0, options?.defaultTtlMs ?? DEFAULT_RPC_READ_CACHE_TTL_MS);
    this.maxEntries = Math.max(
      1,
      Math.floor(options?.maxEntries ?? DEFAULT_RPC_READ_CACHE_MAX_ENTRIES),
    );
    this.now = options?.now ?? (() => Date.now());
  }

  private getBucketGeneration(bucket: RpcReadCacheBucket): number {
    return this.bucketGenerations.get(bucket) ?? 0;
  }

  private bumpBucketGeneration(bucket: RpcReadCacheBucket): void {
    this.bucketGenerations.set(bucket, this.getBucketGeneration(bucket) + 1);
  }

  private pruneExpired(nowMs: number): void {
    for (const [fullKey, entry] of this.entries) {
      if (entry.expiresAt <= nowMs) {
        this.entries.delete(fullKey);
      }
    }
  }

  private setEntry(
    fullKey: string,
    bucket: RpcReadCacheBucket,
    value: unknown,
    ttlMs: number,
  ): void {
    if (this.disposed || ttlMs <= 0) {
      return;
    }
    const nowMs = this.now();
    if (this.entries.has(fullKey)) {
      this.entries.delete(fullKey);
    } else if (this.entries.size >= this.maxEntries) {
      this.pruneExpired(nowMs);
      while (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(fullKey, {
      bucket,
      value,
      expiresAt: nowMs + ttlMs,
    });
  }

  getOrLoad<T>(
    bucket: RpcReadCacheBucket,
    key: string,
    loader: () => Promise<T>,
    options?: { ttlMs?: number },
  ): Promise<T> {
    if (this.disposed) {
      return loader();
    }

    const fullKey = makeFullKey(bucket, key);
    const nowMs = this.now();
    const cached = this.entries.get(fullKey);
    if (cached) {
      if (cached.expiresAt > nowMs) {
        // Refresh insertion order for LRU eviction.
        this.entries.delete(fullKey);
        this.entries.set(fullKey, cached);
        return Promise.resolve(cached.value as T);
      }
      this.entries.delete(fullKey);
    }

    const activeFlight = this.inFlight.get(fullKey);
    if (activeFlight) {
      return activeFlight.promise as Promise<T>;
    }

    const ttlMs = options?.ttlMs ?? this.defaultTtlMs;
    const genAtStart = this.getBucketGeneration(bucket);

    let rawPromise: Promise<T>;
    try {
      rawPromise = Promise.resolve(loader());
    } catch (error) {
      return Promise.reject(error);
    }

    let tracked!: InFlightEntry;
    const promise = rawPromise.then(
      (value) => {
        if (this.inFlight.get(fullKey) === tracked) {
          this.inFlight.delete(fullKey);
        }
        // Skip populating cache if invalidated or disposed while in flight.
        if (!this.disposed && this.getBucketGeneration(bucket) === genAtStart) {
          this.setEntry(fullKey, bucket, value, ttlMs);
        }
        return value;
      },
      (error) => {
        if (this.inFlight.get(fullKey) === tracked) {
          this.inFlight.delete(fullKey);
        }
        throw error;
      },
    );

    tracked = { bucket, promise };
    this.inFlight.set(fullKey, tracked);
    return promise;
  }

  invalidateBuckets(buckets: readonly RpcReadCacheBucket[]): void {
    if (buckets.length === 0) {
      return;
    }
    const targetSet = new Set<RpcReadCacheBucket>(buckets);
    for (const bucket of targetSet) {
      this.bumpBucketGeneration(bucket);
    }
    for (const [fullKey, entry] of this.entries) {
      if (targetSet.has(entry.bucket)) {
        this.entries.delete(fullKey);
      }
    }
    for (const [fullKey, flight] of this.inFlight) {
      if (targetSet.has(flight.bucket)) {
        this.inFlight.delete(fullKey);
      }
    }
  }

  invalidateAll(): void {
    for (const bucket of ALL_RPC_READ_CACHE_BUCKETS) {
      this.bumpBucketGeneration(bucket);
    }
    this.entries.clear();
    this.inFlight.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.invalidateAll();
  }

  size(): number {
    return this.entries.size;
  }

  inFlightSize(): number {
    return this.inFlight.size;
  }
}
