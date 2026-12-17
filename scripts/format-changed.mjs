#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FORMATTED_EXT_RE = /\.(ts|tsx|js|mjs|json|md|css|html)$/;

const raw = execFileSync("git", ["status", "--porcelain", "-z"], {
  cwd: rootDir,
  encoding: "utf8",
});

const tokens = raw.split("\0").filter(Boolean);
const candidates = new Set();

for (let i = 0; i < tokens.length; i += 1) {
  const entry = tokens[i];
  const status = entry.slice(0, 2);
  let filePath = entry.slice(3);
  if (status.includes("R") || status.includes("C")) {
    const nextPath = tokens[i + 1];
    if (nextPath) {
      filePath = nextPath;
      i += 1;
    }
  }
  if (!filePath || status.includes("D")) continue;
  if (filePath.startsWith("dist/") || filePath.startsWith("node_modules/")) continue;
  if (!FORMATTED_EXT_RE.test(filePath)) continue;
  if (existsSync(path.join(rootDir, filePath))) {
    candidates.add(filePath);
  }
}

const files = Array.from(candidates).sort();
if (files.length === 0) {
  console.log("No changed formattable files.");
  process.exit(0);
}

execFileSync("npx", ["oxfmt", ...files], {
  cwd: rootDir,
  stdio: "inherit",
});
