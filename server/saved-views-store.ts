import fs from "node:fs";
import path from "node:path";
import { SavedSidebarViewSchema, type SavedSidebarView } from "../shared/contracts.js";
import { mergeSavedViewsAcrossHosts, pruneSavedViewsToLimit } from "../shared/faceted-filters.js";

const DEFAULT_MAX_SAVED_VIEWS = 50;

export interface SavedViewsStoreOptions {
  dataDir: string;
  maxEntries?: number;
}

interface CachedSavedViews {
  mtimeMs: number;
  size: number;
  views: SavedSidebarView[];
}

function extractRawSavedViewsArray(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (parsed && typeof parsed === "object") {
    const candidate = (parsed as { views?: unknown }).views;
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }
  return null;
}

export class SavedViewsStore {
  readonly dataDir: string;
  readonly filePath: string;
  private readonly maxEntries: number;
  private cache: CachedSavedViews | null = null;

  constructor(options: SavedViewsStoreOptions) {
    this.dataDir = options.dataDir;
    this.filePath = path.join(this.dataDir, "saved-views.json");
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_SAVED_VIEWS;
  }

  list(): SavedSidebarView[] {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.filePath);
    } catch {
      this.cache = null;
      return [];
    }

    if (this.cache && this.cache.mtimeMs === stat.mtimeMs && this.cache.size === stat.size) {
      return this.cache.views.map((view) => ({
        ...view,
        facets: {
          statuses: [...view.facets.statuses],
          hostIds: [...view.facets.hostIds],
          projectKeys: [...view.facets.projectKeys],
          labels: [...view.facets.labels],
          prStates: [...view.facets.prStates],
          botIds: [...(view.facets.botIds ?? [])],
        },
      }));
    }

    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      const rawViews = extractRawSavedViewsArray(parsed);

      if (!rawViews) {
        this.cache = { mtimeMs: stat.mtimeMs, size: stat.size, views: [] };
        return [];
      }

      const valid: SavedSidebarView[] = [];
      for (const candidate of rawViews) {
        const res = SavedSidebarViewSchema.safeParse(candidate);
        if (res.success) {
          valid.push(res.data);
        }
      }

      const normalized = pruneSavedViewsToLimit(
        mergeSavedViewsAcrossHosts([valid]),
        this.maxEntries,
      );
      this.cache = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        views: normalized,
      };
      return normalized.map((v) => ({ ...v }));
    } catch {
      this.cache = null;
      return [];
    }
  }

  save(incomingViews: readonly SavedSidebarView[]): SavedSidebarView[] {
    const validatedIncoming: SavedSidebarView[] = [];
    for (const raw of incomingViews) {
      const parsed = SavedSidebarViewSchema.safeParse(raw);
      if (parsed.success) {
        validatedIncoming.push(parsed.data);
      }
    }

    const current = this.list();
    const merged = mergeSavedViewsAcrossHosts([current, validatedIncoming]);
    const bounded = pruneSavedViewsToLimit(merged, this.maxEntries);

    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const serialized = JSON.stringify({ version: 1, views: bounded }, null, 2);
    const tmpName = `saved-views.json.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    const tmpPath = path.join(this.dataDir, tmpName);

    try {
      fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // Ignore chmod errors on filesystems without POSIX mode bits
      }
      fs.renameSync(tmpPath, this.filePath);
    } catch (error) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Ignore temp file cleanup errors
      }
      throw error;
    }

    try {
      const stat = fs.statSync(this.filePath);
      this.cache = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        views: bounded,
      };
    } catch {
      this.cache = null;
    }

    return bounded.map((v) => ({ ...v }));
  }
}
