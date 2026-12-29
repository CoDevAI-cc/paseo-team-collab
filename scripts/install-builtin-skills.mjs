#!/usr/bin/env node
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const builtinSkillsDir = path.join(repoRoot, "server", "builtin-skills");

function isSupportedNodeForDirectTsImport(versionString) {
  const match = /^v?(\d+)\.(\d+)/.exec(String(versionString ?? ""));
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major > 22) return true;
  if (major === 22 && minor >= 18) return true;
  return false;
}

function failUnsupportedNode(detail) {
  console.error(
    [
      `Error: scripts/install-builtin-skills.mjs requires Node >= 22.18 with module.registerHooks and native TypeScript type stripping (current: ${process.version}).`,
      detail ? `Detail: ${detail}` : null,
      "Upgrade Node to >= 22.18 (or Node 24+), or install built-in skills via the Team Collab Workbench UI / RPC.",
    ]
      .filter(Boolean)
      .join("\n"),
  );
  process.exit(1);
}

// Bridge TS ESM ".js" relative specifiers to ".ts" for Node >= 22.18 native type stripping.
if (
  !isSupportedNodeForDirectTsImport(process.version) ||
  typeof module.registerHooks !== "function"
) {
  failUnsupportedNode("module.registerHooks or native TypeScript stripping unavailable.");
}

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith(".js") &&
      context.parentURL &&
      context.parentURL.startsWith(pathToFileURL(builtinSkillsDir).href)
    ) {
      const tsCandidate = fileURLToPath(
        new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL),
      );
      if (fs.existsSync(tsCandidate)) {
        return nextResolve(pathToFileURL(tsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

function parseListArg(raw) {
  return String(raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseArgs(argv) {
  const opts = {
    status: false,
    force: false,
    targetDir: undefined,
    skipIds: [],
    skillIds: [],
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--status") {
      opts.status = true;
    } else if (arg === "--force") {
      opts.force = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--target") {
      const next = argv[i + 1];
      if (!next) throw new Error("--target requires a directory path");
      opts.targetDir = next;
      i += 1;
    } else if (arg.startsWith("--target=")) {
      opts.targetDir = arg.slice("--target=".length);
    } else if (arg === "--skip") {
      const next = argv[i + 1];
      if (!next) throw new Error("--skip requires comma-separated skill IDs");
      opts.skipIds.push(...parseListArg(next));
      i += 1;
    } else if (arg.startsWith("--skip=")) {
      opts.skipIds.push(...parseListArg(arg.slice("--skip=".length)));
    } else if (arg === "--only") {
      const next = argv[i + 1];
      if (!next) throw new Error("--only requires comma-separated skill IDs");
      opts.skillIds.push(...parseListArg(next));
      i += 1;
    } else if (arg.startsWith("--only=")) {
      opts.skillIds.push(...parseListArg(arg.slice("--only=".length)));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(
    [
      "Usage: node scripts/install-builtin-skills.mjs [options]",
      "",
      "Options:",
      "  --status             Inspect built-in skills install status without writing",
      "  --force              Overwrite user-modified (overridden) SKILL.md files",
      "  --target <dir>       Target skills root directory (default: ~/.agents/skills)",
      "  --only <id1,id2>     Install or update only the specified skill IDs",
      "  --skip <id1,id2>     Skip the specified skill IDs",
      "  --json               Print JSON output",
      "  -h, --help           Show this help message",
    ].join("\n"),
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  let installer;
  try {
    installer = await import(pathToFileURL(path.join(builtinSkillsDir, "installer.ts")).href);
  } catch (error) {
    const code = error && typeof error === "object" ? error.code : undefined;
    if (code === "ERR_UNKNOWN_FILE_EXTENSION" || code === "ERR_MODULE_NOT_FOUND") {
      failUnsupportedNode(error instanceof Error ? error.message : String(error));
    }
    throw error;
  }
  const baseOptions = {
    targetDir: opts.targetDir,
    allowCustomTarget: Boolean(opts.targetDir),
  };

  if (opts.status) {
    const res = installer.getBuiltinSkillsStatus(baseOptions);
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`Target directory: ${res.targetDir}`);
    for (const s of res.skills) {
      console.log(
        `  - ${s.id} (v${s.version}, ${s.toolGroup}): ${s.installStatus}${s.installedVersion ? ` [installed v${s.installedVersion}]` : ""}`,
      );
    }
    return;
  }

  const res = installer.installBuiltinSkills({
    ...baseOptions,
    force: opts.force,
    skillIds: opts.skillIds.length > 0 ? opts.skillIds : undefined,
    skipIds: opts.skipIds.length > 0 ? opts.skipIds : undefined,
  });

  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  console.log(`Target directory: ${res.targetDir}`);
  console.log(`Installed: ${res.installed.length > 0 ? res.installed.join(", ") : "none"}`);
  console.log(`Updated:   ${res.updated.length > 0 ? res.updated.join(", ") : "none"}`);
  console.log(`Unchanged: ${res.unchanged.length > 0 ? res.unchanged.join(", ") : "none"}`);
  if (res.skipped.length > 0) {
    console.log(`Skipped:   ${res.skipped.map((s) => `${s.id} (${s.reason})`).join(", ")}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
