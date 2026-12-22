import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseCanonicalPrUrl, type CanonicalPrUrl } from "../shared/forge-links.js";
import { redactSecrets } from "../shared/turn-classifier.js";
import { resolveHostRealCliBinary } from "./host-discovery.js";

const execFileAsync = promisify(execFile);

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_PROBE_MAX_BUFFER = 256 * 1024;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
// oxlint-disable-next-line no-control-regex -- reject whitespace and ASCII control chars in CLI repo args
const UNSAFE_CLI_ARG_RE = /[\s\x00-\x1f\x7f]/;

export type PrMergeProbeResult =
  | { state: "merged"; mergedAt: string | null; canonicalWebUrl: string }
  | { state: "open" | "closed" | "unknown"; canonicalWebUrl: string; error?: string };

export type PrStateProbeFn = (pr: CanonicalPrUrl) => Promise<PrMergeProbeResult>;

export type PrProbeExecFileFn = (
  file: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    timeout: number;
    maxBuffer: number;
  },
) => Promise<{ stdout: string; stderr?: string }>;

export interface PrStateProberOptions {
  excludeDataDir?: string;
  ghBin?: string;
  gtBin?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  execFileFn?: PrProbeExecFileFn;
  resolveCliBinary?: (binaryName: "gh" | "gt") => string | null;
}

function sanitizeProbeError(err: unknown): string {
  let raw: string;
  if (err instanceof Error) {
    raw = err.message;
  } else if (typeof err === "string") {
    raw = err;
  } else {
    raw = String(err ?? "unknown error");
  }
  const singleLine = raw.replace(/\s+/g, " ").trim();
  const redacted = redactSecrets(singleLine);
  return redacted.slice(0, 200) || "unknown error";
}

function isSafeCliSegment(value: string): boolean {
  if (!value || value.startsWith("-")) {
    return false;
  }
  return !UNSAFE_CLI_ARG_RE.test(value);
}

function validatePrCliTarget(pr: CanonicalPrUrl): string | null {
  const numStr = String(pr.number);
  if (!Number.isSafeInteger(pr.number) || pr.number <= 0 || !POSITIVE_INT_RE.test(numStr)) {
    return "Invalid PR number";
  }
  if (!isSafeCliSegment(pr.host) || !isSafeCliSegment(pr.repoPath)) {
    return "Unsafe PR host or repository path";
  }
  return null;
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
): Promise<{ stdout: string; stderr?: string }> {
  return execFileAsync(file, [...args], {
    env: options.env,
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
  });
}

function parseJsonObject(stdout: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function normalizeOptionalIso(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function createPrStateProber(options?: PrStateProberOptions): PrStateProbeFn {
  const execFn = options?.execFileFn ?? defaultExecFile;
  const timeoutMs = Math.max(100, Math.min(30_000, options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS));
  const maxBuffer = Math.max(1024, options?.maxBuffer ?? DEFAULT_PROBE_MAX_BUFFER);
  const resolveBin = (binaryName: "gh" | "gt"): string | null => {
    if (options?.resolveCliBinary) {
      return options.resolveCliBinary(binaryName);
    }
    return resolveHostRealCliBinary(binaryName, {
      explicitBin: binaryName === "gh" ? options?.ghBin : options?.gtBin,
      excludeDataDir: options?.excludeDataDir,
    });
  };

  return async (pr: CanonicalPrUrl): Promise<PrMergeProbeResult> => {
    if (pr.forgeKind !== "github" && pr.forgeKind !== "gitea") {
      return {
        state: "unknown",
        canonicalWebUrl: pr.canonicalWebUrl,
        error: `Unsupported forge: ${pr.forgeKind}`,
      };
    }

    const validationError = validatePrCliTarget(pr);
    if (validationError) {
      return {
        state: "unknown",
        canonicalWebUrl: pr.canonicalWebUrl,
        error: validationError,
      };
    }

    const binaryName: "gh" | "gt" = pr.forgeKind === "github" ? "gh" : "gt";
    const binPath = resolveBin(binaryName);
    if (!binPath) {
      return {
        state: "unknown",
        canonicalWebUrl: pr.canonicalWebUrl,
        error: `CLI binary '${binaryName}' not found`,
      };
    }

    const repoArg =
      pr.forgeKind === "github" && pr.host.toLowerCase() === "github.com"
        ? pr.repoPath
        : `${pr.host}/${pr.repoPath}`;
    if (!isSafeCliSegment(repoArg)) {
      return {
        state: "unknown",
        canonicalWebUrl: pr.canonicalWebUrl,
        error: "Unsafe repository argument",
      };
    }

    const args =
      pr.forgeKind === "github"
        ? ["pr", "view", String(pr.number), "--repo", repoArg, "--json", "state,mergedAt,url"]
        : [
            "pr",
            "view",
            String(pr.number),
            "--repo",
            repoArg,
            "--json",
            "state,merged,merged_at,url",
            "--no-input",
          ];

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GH_PROMPT_DISABLED: "1",
    };

    try {
      const { stdout } = await execFn(binPath, args, { env, timeout: timeoutMs, maxBuffer });
      const data = parseJsonObject(stdout);
      if (!data) {
        return {
          state: "unknown",
          canonicalWebUrl: pr.canonicalWebUrl,
          error: "Invalid JSON output",
        };
      }

      if (pr.forgeKind === "github") {
        const state = typeof data.state === "string" ? data.state.trim().toUpperCase() : "";
        if (state === "MERGED") {
          return {
            state: "merged",
            mergedAt: normalizeOptionalIso(data.mergedAt),
            canonicalWebUrl: pr.canonicalWebUrl,
          };
        }
        if (state === "OPEN") {
          return { state: "open", canonicalWebUrl: pr.canonicalWebUrl };
        }
        if (state === "CLOSED") {
          return { state: "closed", canonicalWebUrl: pr.canonicalWebUrl };
        }
        return {
          state: "unknown",
          canonicalWebUrl: pr.canonicalWebUrl,
          error: `Unexpected GitHub PR state: ${state || "missing"}`,
        };
      }

      const state = typeof data.state === "string" ? data.state.trim().toLowerCase() : "";
      if (data.merged === true) {
        return {
          state: "merged",
          mergedAt: normalizeOptionalIso(data.merged_at),
          canonicalWebUrl: pr.canonicalWebUrl,
        };
      }
      if (state === "open" && data.merged !== true) {
        return { state: "open", canonicalWebUrl: pr.canonicalWebUrl };
      }
      if (state === "closed" && data.merged === false) {
        return { state: "closed", canonicalWebUrl: pr.canonicalWebUrl };
      }
      return {
        state: "unknown",
        canonicalWebUrl: pr.canonicalWebUrl,
        error: `Unexpected Gitea PR state: ${state || "missing"} (merged=${String(data.merged)})`,
      };
    } catch (err) {
      return {
        state: "unknown",
        canonicalWebUrl: pr.canonicalWebUrl,
        error: sanitizeProbeError(err),
      };
    }
  };
}

export async function probePrMergeState(
  pr: CanonicalPrUrl | string,
  options?: PrStateProberOptions,
): Promise<PrMergeProbeResult> {
  const parsed = typeof pr === "string" ? parseCanonicalPrUrl(pr) : pr;
  if (!parsed) {
    return {
      state: "unknown",
      canonicalWebUrl: typeof pr === "string" ? pr : "",
      error: "Invalid or unsupported PR URL",
    };
  }
  return createPrStateProber(options)(parsed);
}
