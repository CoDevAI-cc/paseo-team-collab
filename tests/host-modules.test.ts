// @vitest-environment node
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Installed Paseo plugins have no node_modules at runtime: only Paseo host-provided
// modules (and node:* built-ins on the daemon side) are allowed.
const HOST_MODULES = [
  /^react$/,
  /^react-native$/,
  /^zod$/,
  /^@tanstack\/react-query$/,
  /^@getpaseo\/plugin(\/.*)?$/,
];

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function collectTypeScriptSources(directory: string): string[] {
  const results: string[] = [];
  for (const name of readdirSync(directory)) {
    const fullPath = path.join(directory, name);
    if (statSync(fullPath).isDirectory()) {
      results.push(...collectTypeScriptSources(fullPath));
    } else if (/\.tsx?$/.test(name) && !name.endsWith(".d.ts")) {
      results.push(fullPath);
    }
  }
  return results;
}

describe("host module boundary", () => {
  it("imports only Paseo host modules (and node:* built-ins on the daemon)", () => {
    const files = [
      ...collectTypeScriptSources(path.join(pluginRoot, "client")),
      ...collectTypeScriptSources(path.join(pluginRoot, "server")),
      ...collectTypeScriptSources(path.join(pluginRoot, "shared")),
      path.join(pluginRoot, "index.client.tsx"),
      path.join(pluginRoot, "index.server.ts"),
    ];

    const pattern =
      /^\s*(?:import|export)\b[^;"]*?\sfrom\s*"([^"]+)"|^\s*import\s*"([^"]+)"|\bimport\(\s*"([^"]+)"\s*\)/gm;

    const offenders: string[] = [];
    for (const file of files) {
      const rel = path.relative(pluginRoot, file).replace(/\\/g, "/");
      const isDaemon = rel.startsWith("server/") || rel === "index.server.ts";
      const content = readFileSync(file, "utf8");
      for (const match of content.matchAll(pattern)) {
        const specifier = match[1] ?? match[2] ?? match[3];
        if (!specifier || specifier.startsWith(".")) {
          continue;
        }
        if (isDaemon && specifier.startsWith("node:")) {
          continue;
        }
        if (!HOST_MODULES.some((re) => re.test(specifier))) {
          offenders.push(`${rel}: ${specifier}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });
});
