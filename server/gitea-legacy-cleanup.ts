import fs from "node:fs";
import path from "node:path";
import type { TeamMemberProfile } from "../shared/contracts.js";
import type {
  GitConfigurator,
  LegacyDataDirCleanupResult,
  LegacyWorktreeCleanupResult,
} from "./git-configurator.js";
import type { GiteaSecretsMigrationResult, SecretStore } from "./secret-store.js";

export interface LegacyCleanupLogger {
  info: (message: string) => void;
  warn: (message: string) => void;
}

const DEFAULT_CLEANUP_LOGGER: LegacyCleanupLogger = {
  info: (message) => console.info(message),
  warn: (message) => console.warn(message),
};

export interface LegacyGiteaLocalCleanupSummary {
  secretsMigration: GiteaSecretsMigrationResult;
  dataDirCleanup: LegacyDataDirCleanupResult;
  detectedGiteaHosts: string[];
}

/**
 * Runs idempotent local legacy Gitea migration and disk artifact cleanup:
 * 1. Strips legacy long-lived Gitea PATs from `secrets.json` (guarded by `giteaMigrationCompletedAt`),
 *    preserving GitHub/GitLab/SSH/botSecrets.
 * 2. Removes legacy plaintext files inside plugin `dataDir` (`bin/cred-*.sh`, `bin/cred-helper.mjs`,
 *    `xdg/<memberId>/gitea-cli/credentials/*.json`, `xdg/<memberId>/gitea-cli/{config,hosts}.yml`,
 *    `xdg/<memberId>/tea/config.yml`).
 *
 * Emits sanitized summary logs only when changes occur; never prints plaintext tokens or keys.
 */
export function runLegacyGiteaLocalCleanup(params: {
  secretStore: SecretStore;
  gitConfigurator: GitConfigurator;
  settingsMembers?: readonly TeamMemberProfile[];
  logger?: LegacyCleanupLogger;
}): LegacyGiteaLocalCleanupSummary {
  const logger = params.logger ?? DEFAULT_CLEANUP_LOGGER;
  const secretsMigration = params.secretStore.migrateStripLegacyGiteaSecrets({
    settingsMembers: params.settingsMembers,
  });
  const dataDirCleanup = params.gitConfigurator.cleanupLegacyDataDirArtifacts();

  if (
    !secretsMigration.alreadyCompleted &&
    (secretsMigration.migratedMemberIds.length > 0 ||
      secretsMigration.strippedGiteaTokenCount > 0 ||
      secretsMigration.strippedPlatformEntryCount > 0)
  ) {
    const memberList = secretsMigration.migratedMemberIds.join(", ");
    const preservedNote =
      secretsMigration.preservedGithubMembers.length > 0
        ? ` GitHub/other credentials preserved for ${secretsMigration.preservedGithubMembers.length} member(s).`
        : "";
    logger.warn(
      `[TeamCollab] Migrated legacy Gitea PATs from secrets.json (members: ${memberList}; stripped ${secretsMigration.strippedGiteaTokenCount} legacy token slot(s), ${secretsMigration.strippedPlatformEntryCount} platform token entry/entries; marked giteaMigrationCompletedAt=${secretsMigration.completedAt}).${preservedNote} Action required: each affected member should add a personal kind='git' PAT in Hub (#/account?tab=git-pats) and bind hubUserId in Team Collab Settings to use 4h ephemeral Gitea UDS leases.`,
    );
  }

  if (dataDirCleanup.totalRemoved > 0) {
    logger.info(
      `[TeamCollab] Cleaned ${dataDirCleanup.totalRemoved} legacy plaintext Gitea artifact(s) from dataDir (credScripts=${dataDirCleanup.removedCredScripts.length}, gtCredFiles=${dataDirCleanup.removedGtCredentialFiles.length}, gtConfigFiles=${dataDirCleanup.removedGtConfigFiles.length}, teaConfigFiles=${dataDirCleanup.removedTeaConfigFiles.length}). Note: bin/cred-*.sh was exclusively used for non-GitHub helpers; GitHub native SSH/gh channels remain untouched.`,
    );
  }

  return {
    secretsMigration,
    dataDirCleanup,
    detectedGiteaHosts: secretsMigration.detectedGiteaHosts,
  };
}

export interface LegacyWorktreeSweepEntry {
  id?: unknown;
  cwd?: unknown;
  workspaceDirectory?: unknown;
  projectRootPath?: unknown;
  status?: unknown;
  archived?: unknown;
  archivingAt?: unknown;
}

export interface LegacyGiteaWorktreeSweepSummary {
  scannedCount: number;
  processedCount: number;
  cleanedCount: number;
  failedCount: number;
  failedCwds: string[];
  results: LegacyWorktreeCleanupResult[];
}

function resolveSweepEntryDir(entry: LegacyWorktreeSweepEntry): string | null {
  for (const candidate of [entry.workspaceDirectory, entry.cwd, entry.projectRootPath]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

/**
 * Scans active Paseo worktrees once on startup and removes legacy Gitea-only worktree
 * `--worktree credential.*.helper` (`cred-*.sh`), `url.<gitea>.*.(pushInsteadOf|insteadOf)`,
 * and residual Gitea `core.sshCommand` entries. Never touches GitHub or unrelated repos,
 * and preserves already-migrated PR-4 UDS worktree configs.
 */
export async function cleanupLegacyGiteaWorktrees(params: {
  gitConfigurator: GitConfigurator;
  listWorkspaces: () => Promise<readonly LegacyWorktreeSweepEntry[]>;
  configuredGiteaHosts?: readonly string[];
  logger?: LegacyCleanupLogger;
  isDisposed?: () => boolean;
}): Promise<LegacyGiteaWorktreeSweepSummary> {
  const logger = params.logger ?? DEFAULT_CLEANUP_LOGGER;
  const entries = await params.listWorkspaces();
  const seenCwds = new Set<string>();
  const targetCwds: string[] = [];

  for (const entry of entries) {
    if (!entry) continue;
    if (entry.archived === true || entry.status === "archived" || Boolean(entry.archivingAt)) {
      continue;
    }
    const trimmed = resolveSweepEntryDir(entry);
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (seenCwds.has(resolved)) continue;
    seenCwds.add(resolved);
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        targetCwds.push(resolved);
      }
    } catch {
      // Ignore inaccessible workspace path
    }
  }

  const results: LegacyWorktreeCleanupResult[] = [];
  const failedCwds: string[] = [];
  let cleanedCount = 0;
  let failedCount = 0;

  for (const cwd of targetCwds) {
    if (params.isDisposed?.()) {
      break;
    }
    try {
      const res = await params.gitConfigurator.cleanupLegacyGiteaWorktree(cwd, {
        configuredGiteaHosts: params.configuredGiteaHosts,
      });
      results.push(res);
      if (res.cleaned) {
        cleanedCount += 1;
      }
    } catch {
      failedCount += 1;
      failedCwds.push(cwd);
    }
  }

  if (failedCount > 0) {
    logger.warn(
      `[TeamCollab] Startup Gitea worktree cleanup encountered ${failedCount} failure(s) (processed=${results.length}/${targetCwds.length}, failedCwds=${failedCwds.join(", ")}).`,
    );
  }

  if (cleanedCount > 0) {
    const helperCount = results.reduce((acc, r) => acc + r.removedHelperKeys.length, 0);
    const insteadOfCount = results.reduce((acc, r) => acc + r.removedInsteadOfKeys.length, 0);
    const sshCount = results.filter((r) => r.clearedSshCommand).length;
    logger.info(
      `[TeamCollab] Startup Gitea worktree cleanup completed: scanned=${results.length}/${targetCwds.length}, cleaned=${cleanedCount}, removedHelperKeys=${helperCount}, removedInsteadOfKeys=${insteadOfCount}, clearedGiteaSshCommands=${sshCount}, failed=${failedCount}.`,
    );
  }

  return {
    scannedCount: targetCwds.length,
    processedCount: results.length,
    cleanedCount,
    failedCount,
    failedCwds,
    results,
  };
}
