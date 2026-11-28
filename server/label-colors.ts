import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  WorkspaceLabelColorEntrySchema,
  type WorkspaceLabelColorEntry,
} from "../shared/identity-palette.js";

export interface LabelColorsReaderOptions {
  paseoHome?: string;
  dataDir?: string;
}

interface CachedLabelColors {
  mtimeMs: number;
  size: number;
  entries: WorkspaceLabelColorEntry[];
}

function resolveDefaultPaseoHome(options?: LabelColorsReaderOptions): string {
  if (options?.paseoHome) {
    return options.paseoHome;
  }
  if (options?.dataDir) {
    return path.resolve(options.dataDir, "../..");
  }
  return process.env.PASEO_HOME ?? path.join(os.homedir(), ".paseo");
}

function extractRawLabelColorArray(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (parsed && typeof parsed === "object") {
    const candidate = (parsed as { labels?: unknown }).labels;
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }
  return null;
}

export class LabelColorsReader {
  readonly paseoHome: string;
  readonly filePath: string;
  private cache: CachedLabelColors | null = null;

  constructor(options?: LabelColorsReaderOptions) {
    this.paseoHome = resolveDefaultPaseoHome(options);
    this.filePath = path.join(this.paseoHome, "projects", "workspace-labels.json");
  }

  read(): WorkspaceLabelColorEntry[] {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.filePath);
    } catch {
      this.cache = null;
      return [];
    }

    if (this.cache && this.cache.mtimeMs === stat.mtimeMs && this.cache.size === stat.size) {
      return this.cache.entries.map((entry) => ({ ...entry }));
    }

    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      const rawList = extractRawLabelColorArray(parsed);

      if (!rawList) {
        this.cache = { mtimeMs: stat.mtimeMs, size: stat.size, entries: [] };
        return [];
      }

      const entries: WorkspaceLabelColorEntry[] = [];
      for (const candidate of rawList) {
        const res = WorkspaceLabelColorEntrySchema.safeParse(candidate);
        if (res.success) {
          entries.push(res.data);
        }
      }

      this.cache = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        entries,
      };
      return entries.map((entry) => ({ ...entry }));
    } catch {
      this.cache = null;
      return [];
    }
  }
}
