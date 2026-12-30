#!/usr/bin/env node
/**
 * Read-only live topology replay verifier for BotGraphService (`mode: "live"`).
 *
 * Always copies the target SQLite DB (plus `-wal`/`-shm` and optional `bots-registry.json`)
 * into an isolated `fs.mkdtempSync` directory, verifies read-only access, executes
 * `BotGraphService.getTopology({ mode: "live", includeHidden: false })`, validates
 * machine-verifiable PR-A redlines, and removes the temporary directory in `finally`.
 *
 * Never writes to the live database and never prints private bot/member/task names.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const BARE_ID_REGEX = /^sch [0-9a-f]{6,}|^task_reconcile|^guardrail:/;
const BARE_WORKSPACE_REGEX = /^wks_[0-9a-zA-Z]+$/;

function parseArgs(argv) {
  let dbPath =
    process.env.BOT_GRAPH_REPLAY_DB?.trim() ||
    path.join(os.homedir(), ".paseo/plugin-data/team-collab/bots/bots.sqlite");
  let registryPath = process.env.BOT_GRAPH_REPLAY_REGISTRY?.trim() || null;
  let actorMemberId = process.env.BOT_GRAPH_REPLAY_ACTOR?.trim() || null;
  let outputJson = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--db" && argv[i + 1]) {
      dbPath = argv[i + 1];
      i += 1;
    } else if (arg === "--registry" && argv[i + 1]) {
      registryPath = argv[i + 1];
      i += 1;
    } else if (arg === "--actor" && argv[i + 1]) {
      actorMemberId = argv[i + 1];
      i += 1;
    } else if (arg === "--json") {
      outputJson = true;
    }
  }

  return {
    dbPath: path.resolve(dbPath),
    registryPath: registryPath
      ? path.resolve(registryPath)
      : path.join(path.dirname(path.resolve(dbPath)), "bots-registry.json"),
    actorMemberId,
    outputJson,
  };
}

function collectBareIdHits(payload) {
  const hitsByPath = {};
  const scan = (val, loc) => {
    if (typeof val === "string" && BARE_ID_REGEX.test(val.trim())) {
      hitsByPath[loc] = (hitsByPath[loc] ?? 0) + 1;
    }
  };
  for (const t of payload.triggers ?? []) {
    scan(t.label, "trigger.label");
    scan(t.name, "trigger.name");
    scan(t.triggerId, "trigger.triggerId");
    scan(t.sourceKind, "trigger.sourceKind");
  }
  for (const b of payload.bots ?? []) {
    scan(b.name, "bot.name");
    scan(b.shortName, "bot.shortName");
    scan(b.outgoingSummary?.label, "bot.outgoingSummary.label");
    for (const s of b.upcomingSchedules ?? []) {
      scan(s.id, "upcomingSchedule.id");
      scan(s.label, "upcomingSchedule.label");
      scan(s.scheduleSummary, "upcomingSchedule.scheduleSummary");
    }
  }
  for (const w of payload.workspaceGroups ?? []) {
    scan(w.name, "workspace.name");
    scan(w.displayLabel, "workspace.displayLabel");
    scan(w.outgoingSummary?.label, "workspace.outgoingSummary.label");
  }
  for (const m of payload.members ?? []) {
    scan(m.name, "member.name");
  }
  for (const rt of payload.rootTaskChoices ?? []) {
    scan(rt.title, "rootTask.title");
  }
  for (const thr of payload.threads ?? []) {
    scan(thr.title, "thread.title");
  }
  for (const task of payload.tasks ?? []) {
    scan(task.title, "task.title");
  }
  const total = Object.values(hitsByPath).reduce((sum, n) => sum + n, 0);
  return { total, hitsByPath };
}

async function main() {
  const {
    dbPath,
    registryPath,
    actorMemberId: explicitActor,
    outputJson,
  } = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(dbPath)) {
    console.error(`Replay DB not found: ${dbPath}`);
    process.exit(2);
  }

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "..");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-graph-live-replay-"));
  let server = null;
  let memoryStore = null;

  try {
    const tmpBotsDir = path.join(tmpDir, "bots");
    fs.mkdirSync(tmpBotsDir, { recursive: true, mode: 0o700 });
    for (const suffix of ["", "-wal", "-shm"]) {
      const src = `${dbPath}${suffix}`;
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(tmpBotsDir, `bots.sqlite${suffix}`));
      }
    }

    let actorMemberId = explicitActor;
    let teamSlugs = [];
    if (fs.existsSync(registryPath)) {
      fs.copyFileSync(registryPath, path.join(tmpBotsDir, "bots-registry.json"));
      const reg = JSON.parse(fs.readFileSync(registryPath, "utf8"));
      const bots = Array.isArray(reg) ? reg : (reg.bots ?? []);
      if (!actorMemberId) {
        actorMemberId = bots.find((b) => b.ownerMemberId)?.ownerMemberId ?? null;
      }
      teamSlugs = Array.from(new Set(bots.map((b) => b.teamSlug).filter(Boolean)));
    }

    // Verify read-only SQLite openability against the isolated temporary copy
    const copiedDbPath = path.join(tmpBotsDir, "bots.sqlite");
    const roDb = new DatabaseSync(copiedDbPath, {
      readOnly: true,
      fileMustExist: true,
    });
    roDb.prepare("SELECT 1").get();
    roDb.close();

    server = await createServer({
      root: repoRoot,
      configFile: false,
      logLevel: "silent",
      server: { middlewareMode: true },
      appType: "custom",
    });

    const { BotStore } = await server.ssrLoadModule("/server/bot-store.ts");
    const { BotMemoryStore } = await server.ssrLoadModule("/server/bot-memory.ts");
    const { BotTaskService } = await server.ssrLoadModule("/server/bot-task-service.ts");
    const { BotGraphService } = await server.ssrLoadModule("/server/bot-graph-service.ts");

    const botStore = new BotStore({ dataDir: tmpDir });
    const expectedRealBotsDir = fs.realpathSync(tmpBotsDir);
    if (botStore.botsRootDir !== expectedRealBotsDir) {
      throw new Error(
        `Safety abort: BotStore resolved to '${botStore.botsRootDir}' instead of isolated temp dir '${expectedRealBotsDir}'`,
      );
    }
    memoryStore = new BotMemoryStore(botStore);
    const roster = actorMemberId
      ? [
          {
            id: actorMemberId,
            name: "replay-owner",
            email: "replay@example.com",
            teams: teamSlugs,
            enabled: true,
          },
        ]
      : [];
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "replay-host",
      getRosterMembers: () => roster,
    });
    let timing = null;
    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "replay-host",
      getRosterMembers: () => roster,
      onTiming: (t) => {
        timing = t;
      },
    });

    const payload = await graphService.getTopology({
      actorMemberId,
      mode: "live",
      includeHidden: false,
    });

    const wsNodeKeys = new Set(payload.workspaceGroups.map((w) => w.nodeKey));
    const agentNodeKeys = new Set(
      payload.workspaceGroups.flatMap((w) =>
        [...w.activeAgents, ...w.archivedAgents].map((a) => a.nodeKey),
      ),
    );
    const emptyWorkspaces = payload.workspaceGroups.filter(
      (w) => w.activeAgents.length === 0 && w.archivedAgents.length === 0,
    ).length;
    const bareWksWorkspaces = payload.workspaceGroups.filter((w) => {
      if (w.workspaceId === null) return false;
      const hasMeta = Boolean(w.projectName?.trim() || w.branch?.trim());
      const label = (w.displayLabel ?? w.name).trim();
      if (
        !hasMeta &&
        (BARE_WORKSPACE_REGEX.test(w.name.trim()) || BARE_WORKSPACE_REGEX.test(label))
      ) {
        return true;
      }
      return BARE_WORKSPACE_REGEX.test(label);
    }).length;
    const danglingWorkspaceEdges = payload.edges.filter(
      (e) =>
        (e.kind === "workspace_link" || e.kind === "bot_workspace") &&
        ((e.toNodeKey.startsWith("ws:") && !wsNodeKeys.has(e.toNodeKey)) ||
          (e.fromNodeKey.startsWith("ws:") && !wsNodeKeys.has(e.fromNodeKey))),
    ).length;
    const danglingAgentEdges = payload.edges.filter(
      (e) =>
        (e.kind === "agent_dispatch" || e.kind === "bot_agent") &&
        ((e.toNodeKey.startsWith("agent:") && !agentNodeKeys.has(e.toNodeKey)) ||
          (e.fromNodeKey.startsWith("agent:") && !agentNodeKeys.has(e.fromNodeKey))),
    ).length;
    const bareIds = collectBareIdHits(payload);
    const idleBots = payload.bots.filter((b) => b.status === "idle").length;
    const upcomingScheduleCount = payload.bots.reduce(
      (sum, b) => sum + (b.upcomingSchedules?.length ?? 0),
      0,
    );

    const redlines = {
      triggersEmpty: payload.triggers.length === 0,
      noEmptyWorkspaces: emptyWorkspaces === 0,
      noBareWksWorkspaces: bareWksWorkspaces === 0,
      noDanglingWorkspaceEdges: danglingWorkspaceEdges === 0,
      noDanglingAgentEdges: danglingAgentEdges === 0,
      noBareIdHits: bareIds.total === 0,
    };
    const passed = Object.values(redlines).every(Boolean);

    const report = {
      mode: payload.mode,
      passed,
      botsTotal: payload.bots.length,
      idleBots,
      triggersLength: payload.triggers.length,
      workspaceGroupsTotal: payload.workspaceGroups.length,
      emptyWorkspaces,
      bareWksWorkspaces,
      danglingWorkspaceEdges,
      danglingAgentEdges,
      bareIdHits: bareIds.total,
      bareIdLocations: bareIds.hitsByPath,
      edgesTotal: payload.edges.length,
      upcomingScheduleCount,
      hiddenSummary: payload.hiddenSummary ?? null,
      timing,
      redlines,
    };

    if (outputJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`| Metric | Value | Status |`);
      console.log(`| :--- | ---: | :--- |`);
      console.log(
        `| triggers.length | ${report.triggersLength} | ${redlines.triggersEmpty ? "PASS" : "FAIL"} |`,
      );
      console.log(`| workspaceGroups.length | ${report.workspaceGroupsTotal} | INFO |`);
      console.log(
        `| emptyWorkspaces | ${report.emptyWorkspaces} | ${redlines.noEmptyWorkspaces ? "PASS" : "FAIL"} |`,
      );
      console.log(
        `| bareWksWorkspaces | ${report.bareWksWorkspaces} | ${redlines.noBareWksWorkspaces ? "PASS" : "FAIL"} |`,
      );
      console.log(
        `| danglingWorkspaceEdges | ${report.danglingWorkspaceEdges} | ${redlines.noDanglingWorkspaceEdges ? "PASS" : "FAIL"} |`,
      );
      console.log(
        `| danglingAgentEdges | ${report.danglingAgentEdges} | ${redlines.noDanglingAgentEdges ? "PASS" : "FAIL"} |`,
      );
      console.log(
        `| bareIdHits | ${report.bareIdHits} | ${redlines.noBareIdHits ? "PASS" : "FAIL"} |`,
      );
      console.log(`| botsTotal / idleBots | ${report.botsTotal} / ${report.idleBots} | INFO |`);
      console.log(`| upcomingSchedules | ${report.upcomingScheduleCount} | INFO |`);
      console.log(`| edgesTotal | ${report.edgesTotal} | INFO |`);
      console.log(`| hiddenSummary | ${JSON.stringify(report.hiddenSummary)} | INFO |`);
      console.log(
        `| timing (ms) | sql=${timing?.sqlMs ?? "-"} hydrate=${timing?.hydrateMs ?? "-"} layout=${timing?.layoutMs ?? "-"} | INFO |`,
      );
      console.log(`| overall | ${passed ? "PASS" : "FAIL"} | ${passed ? "exit 0" : "exit 1"} |`);
    }

    if (!passed) {
      process.exitCode = 1;
    }
  } finally {
    try {
      memoryStore?.close();
    } catch {
      // ignore close errors on exit
    }
    try {
      await server?.close();
    } catch {
      // ignore server close errors on exit
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
