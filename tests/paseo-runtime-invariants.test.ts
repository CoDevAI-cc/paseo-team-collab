// @vitest-environment node
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PREVIEW_LUCIDE_ICONS } from "../preview/lucide-icons.js";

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

function collectRuntimePluginFiles(): Array<{ rel: string; content: string }> {
  const files = [
    ...collectTypeScriptSources(path.join(pluginRoot, "client")),
    ...collectTypeScriptSources(path.join(pluginRoot, "server")),
    ...collectTypeScriptSources(path.join(pluginRoot, "shared")),
    path.join(pluginRoot, "index.client.tsx"),
    path.join(pluginRoot, "index.server.ts"),
  ];
  return files.map((file) => ({
    rel: path.relative(pluginRoot, file).replace(/\\/g, "/"),
    content: readFileSync(file, "utf8"),
  }));
}

function collectClientFiles(): Array<{ rel: string; content: string }> {
  const files = [
    ...collectTypeScriptSources(path.join(pluginRoot, "client")),
    path.join(pluginRoot, "index.client.tsx"),
  ];
  return files.map((file) => ({
    rel: path.relative(pluginRoot, file).replace(/\\/g, "/"),
    content: readFileSync(file, "utf8"),
  }));
}

function toKebabIconName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([a-zA-Z])([0-9]+)/g, "$1-$2")
    .toLowerCase();
}

function extractStaticAndBracedIconNames(source: string): string[] {
  const names: string[] = [];
  let idx = 0;
  while (idx < source.length) {
    const pos = source.indexOf("<Icon", idx);
    if (pos === -1) break;
    const after = source[pos + 5];
    if (after && !/[\s/>]/.test(after)) {
      idx = pos + 5;
      continue;
    }
    let cursor = pos + 5;
    let braceDepth = 0;
    let quote: string | null = null;
    while (cursor < source.length) {
      const ch = source[cursor];
      if (quote) {
        if (ch === "\\") {
          cursor += 2;
        } else if (ch === quote) {
          quote = null;
          cursor += 1;
        } else {
          cursor += 1;
        }
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        cursor += 1;
        continue;
      }
      if (ch === "{") {
        braceDepth += 1;
      } else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
      } else if (ch === ">" && braceDepth === 0) {
        break;
      }
      cursor += 1;
    }
    const tag = source.slice(pos, cursor + 1);
    for (const m of tag.matchAll(/\b(?:name|icon)="([A-Za-z0-9-]+)"/g)) {
      if (m[1]) names.push(m[1]);
    }
    for (const m of tag.matchAll(/\b(?:name|icon)=\{([^}]+)\}/g)) {
      const expr = m[1] ?? "";
      for (const lit of expr.matchAll(/["']([A-Za-z0-9-]+)["']/g)) {
        const val = lit[1];
        if (val && (/^[A-Z]/.test(val) || val in PREVIEW_LUCIDE_ICONS)) {
          names.push(val);
        }
      }
    }
    idx = cursor + 1;
  }
  return names;
}

function stripCommentsPreservingStringsAndLines(source: string): string {
  let out = "";
  let i = 0;
  let quote: '"' | "'" | "`" | null = null;
  while (i < source.length) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") {
          out += "\n";
        }
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const FORBIDDEN_HUB_PRIVACY_LITERAL_RE =
  /(?:\bmemory\.md\b|\buser\.md\b|memory\/daily|daily\/|profiles\/)/gi;
const SPLIT_MEMORY_DAILY_JOIN_RE = /["']memory["']\s*,\s*["']daily["']/i;
const HUB_PRIVACY_IO_OR_PATH_CALL_RE =
  /\b(?:readFile|readFileSync|writeFile|writeFileSync|createReadStream|createWriteStream|open|openSync|stat|statSync|lstat|lstatSync|access|accessSync|readdir|readdirSync|appendFile|appendFileSync|unlink|unlinkSync|copyFile|copyFileSync|fetch)\s*\(|\bpath\s*\.\s*(?:join|resolve|normalize)\s*\(/i;
const SAFE_DENYLIST_CLAUSE_RE =
  /^[a-zA-Z_$][a-zA-Z0-9_$]*\s*(?:===\s*["'](?:memory\.md|user\.md|memory\/daily|daily\/|profiles\/)["']|\.startsWith\s*\(\s*["'](?:memory\/daily|daily\/|profiles\/)["']\s*\))$/i;

function findHubPrivacyViolations(rel: string, source: string): string[] {
  const stripped = stripCommentsPreservingStringsAndLines(source);
  const lines = stripped.split("\n");
  const violations: string[] = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? "";
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (SPLIT_MEMORY_DAILY_JOIN_RE.test(line)) {
      violations.push(`${rel}:${idx + 1} forbidden split memory/daily path literal: ${trimmed}`);
      continue;
    }

    const matches = [...line.matchAll(FORBIDDEN_HUB_PRIVACY_LITERAL_RE)];
    if (matches.length === 0) continue;

    // Existing hub files only reference private paths inside negative blocklists:
    // - server/hub-skill-promoter.ts:477-480 blocks `memory.md`, `user.md`, `profiles/`
    // - server/hub-recipe-runs-reporter.ts:197,204 blocks `memory.md` as a recipe slug
    // Reject any line containing filesystem/path/network calls, and require every hit
    // to sit strictly inside a bare `<ident> === "<name>"` or `<ident>.startsWith("<prefix>")`
    // comparison clause so real reads/joins/payloads cannot slip through.
    if (HUB_PRIVACY_IO_OR_PATH_CALL_RE.test(line)) {
      violations.push(`${rel}:${idx + 1} forbidden private path access: ${trimmed}`);
      continue;
    }

    let allMatchesAreSafeDenylistClauses = true;
    for (const match of matches) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      const quoteAfter = line[end];
      if (quoteAfter !== '"' && quoteAfter !== "'") {
        allMatchesAreSafeDenylistClauses = false;
        break;
      }
      // If followed by `)` (as in `.startsWith("profiles/")`), include that closing paren.
      const prefixBeforeQuote = line.slice(0, start);
      const isStartsWithArg = /\.startsWith\s*\(\s*["']$/.test(prefixBeforeQuote);
      let scanLimit = start;
      let clauseEnd = end + 1;
      if (isStartsWithArg) {
        const openParenIdx = prefixBeforeQuote.lastIndexOf("(");
        if (openParenIdx >= 0) {
          scanLimit = Math.max(0, openParenIdx - 1);
        }
        const closeParenMatch = line.slice(clauseEnd).match(/^\s*\)/);
        if (closeParenMatch) {
          clauseEnd += closeParenMatch[0].length;
        }
      }
      const clauseStart = Math.max(
        line.lastIndexOf("||", scanLimit),
        line.lastIndexOf("&&", scanLimit),
        line.lastIndexOf("(", scanLimit),
        line.lastIndexOf(";", scanLimit),
        line.lastIndexOf("{", scanLimit),
      );
      const beforeStart =
        clauseStart >= 0
          ? clauseStart + (line[clauseStart] === "|" || line[clauseStart] === "&" ? 2 : 1)
          : 0;
      const clause = line.slice(beforeStart, clauseEnd).trim();
      if (!SAFE_DENYLIST_CLAUSE_RE.test(clause)) {
        allMatchesAreSafeDenylistClauses = false;
        break;
      }
    }

    if (!allMatchesAreSafeDenylistClauses) {
      violations.push(`${rel}:${idx + 1} forbidden private path reference: ${trimmed}`);
    }
  }

  return violations;
}

function collectHubServerFiles(): Array<{ rel: string; content: string }> {
  const serverDir = path.join(pluginRoot, "server");
  return readdirSync(serverDir)
    .filter((name) => /^hub-.*\.ts$/.test(name) && !name.endsWith(".d.ts"))
    .sort()
    .map((name) => {
      const fullPath = path.join(serverDir, name);
      return {
        rel: path.relative(pluginRoot, fullPath).replace(/\\/g, "/"),
        content: readFileSync(fullPath, "utf8"),
      };
    });
}

describe("Paseo runtime safety invariants", () => {
  it("forbids reading raw providers.snapshot().entries directly outside shared decoder modules", () => {
    const snapshotCallRe = /(?:\.\s*|\?\.\s*)providers(?:\.\s*|\?\.\s*)snapshot\s*\(/g;
    const directChainedEntriesRe =
      /(?:\.\s*|\?\.\s*)providers(?:\.\s*|\?\.\s*)snapshot\s*\([^)]*\)\s*(?:\.|\?\.)\s*entries\b/;
    const assignedSnapshotRe =
      /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*await\s+[^;\n]*providers(?:\.|\?\.)snapshot\s*\(/g;
    const allowedRawDecoders = new Set([
      "shared/bot-model-picker.ts",
      "client/remote-workspaces.ts",
    ]);

    const offenders: string[] = [];
    for (const { rel, content } of collectRuntimePluginFiles()) {
      if (allowedRawDecoders.has(rel)) {
        continue;
      }
      if (!snapshotCallRe.test(content)) {
        continue;
      }
      const usesSharedHelper =
        content.includes("extractProviderSnapshotEntries") ||
        content.includes("readProviderCatalogFromApi");
      if (!usesSharedHelper) {
        offenders.push(`${rel}: calls providers.snapshot() without shared wire-snapshot helper`);
        continue;
      }
      if (directChainedEntriesRe.test(content)) {
        offenders.push(`${rel}: accesses .entries directly on providers.snapshot() result`);
      }
      for (const match of content.matchAll(assignedSnapshotRe)) {
        const varName = match[1];
        if (!varName) continue;
        const afterSnippet = content.slice(match.index ?? 0, (match.index ?? 0) + 400);
        const rawEntriesAccessRe = new RegExp(`\\b${varName}\\s*(?:\\.|\\?\\.)\\s*entries\\b`);
        if (rawEntriesAccessRe.test(afterSnippet)) {
          offenders.push(
            `${rel}: accesses ${varName}.entries directly instead of extractProviderSnapshotEntries(${varName})`,
          );
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it("forbids calling providers.refresh() directly outside readProviderCatalogFromApi", () => {
    const refreshCallRe = /(?:\.\s*|\?\.\s*)providers(?:\.\s*|\?\.\s*)refresh\s*\(/;
    const offenders: string[] = [];

    for (const { rel, content } of collectRuntimePluginFiles()) {
      if (rel === "shared/bot-model-picker.ts") {
        continue;
      }
      if (refreshCallRe.test(content)) {
        offenders.push(
          `${rel}: calls providers.refresh() directly instead of readProviderCatalogFromApi`,
        );
      }
    }

    expect(offenders).toEqual([]);
  });

  it("covers every <Icon> name referenced in client UI inside preview/lucide-icons.ts", () => {
    const missing: string[] = [];

    for (const { rel, content } of collectClientFiles()) {
      for (const iconName of extractStaticAndBracedIconNames(content)) {
        const kebab = toKebabIconName(iconName);
        if (!(kebab in PREVIEW_LUCIDE_ICONS)) {
          missing.push(`${rel}: <Icon name="${iconName}" /> -> missing "${kebab}"`);
        }
      }
    }

    expect(missing).toEqual([]);
  });

  it("enforces client typography floor fontSize >= 10 across client UI modules", () => {
    const violations: string[] = [];
    const fontSizeRe = /\bfontSize\s*:\s*(\d+(?:\.\d+)?)\b/g;

    for (const { rel, content } of collectClientFiles()) {
      for (const match of content.matchAll(fontSizeRe)) {
        const size = Number(match[1]);
        if (Number.isFinite(size) && size < 10) {
          const line = content.slice(0, match.index ?? 0).split("\n").length;
          violations.push(`${rel}:${line} fontSize=${size} (< 10)`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("wraps every <Modal> block in client TSX files inside <Modal.Content>", () => {
    const violations: string[] = [];

    for (const { rel, content } of collectClientFiles()) {
      if (!rel.endsWith(".tsx")) {
        continue;
      }
      let idx = 0;
      while ((idx = content.indexOf("<Modal", idx)) !== -1) {
        const next = content[idx + 6];
        if (next && /[A-Za-z0-9_.]/.test(next)) {
          idx += 6;
          continue;
        }
        // Skip self-closing <Modal ... />
        let cursor = idx + 6;
        let braceDepth = 0;
        let quote: string | null = null;
        while (cursor < content.length) {
          const ch = content[cursor];
          if (quote) {
            if (ch === "\\") {
              cursor += 2;
              continue;
            }
            if (ch === quote) quote = null;
            cursor += 1;
            continue;
          }
          if (ch === '"' || ch === "'" || ch === "`") {
            quote = ch;
            cursor += 1;
            continue;
          }
          if (ch === "{") braceDepth += 1;
          else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
          else if (ch === ">" && braceDepth === 0) break;
          cursor += 1;
        }
        if (content[cursor - 1] === "/") {
          idx = cursor + 1;
          continue;
        }
        const closeIdx = content.indexOf("</Modal>", cursor + 1);
        const body = closeIdx >= 0 ? content.slice(cursor + 1, closeIdx) : "";
        if (!body.includes("<Modal.Content")) {
          const line = content.slice(0, idx).split("\n").length;
          violations.push(`${rel}:${line} <Modal> is missing <Modal.Content>`);
        }
        idx = closeIdx >= 0 ? closeIdx + "</Modal>".length : cursor + 1;
      }
    }

    expect(violations).toEqual([]);
  });

  it("forbids server/hub-*.ts from reading or referencing private memory/profile paths", () => {
    const hubFiles = collectHubServerFiles();
    expect(hubFiles.map((f) => f.rel)).toContain("server/hub-recipe-runs-reporter.ts");
    expect(hubFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const { rel, content } of hubFiles) {
      violations.push(...findHubPrivacyViolations(rel, content));
    }

    expect(violations).toEqual([]);
  });

  it("catches illegal private memory/profile path references in hub privacy guard self-test", () => {
    const illegalSamples = [
      'const text = fs.readFileSync(path.join(botDir, "MEMORY.md"), "utf8");',
      'const daily = path.resolve(root, "memory/daily", "2026-12-30.md");',
      'const joined = path.join(root, "memory", "daily", "today.md");',
      'const rel = "daily/summary.md";',
      'const payload = { source: "USER.md" };',
      "const profilePath = `${base}/profiles/alice.md`;",
      'if (lower === "memory.md") { return fs.readFileSync(lower, "utf8"); }',
      'const tricky = `https://example.com/${"profiles/"}`;',
    ];
    for (const sample of illegalSamples) {
      expect(
        findHubPrivacyViolations("server/hub-fake.ts", sample).length,
        `expected violation for: ${sample}`,
      ).toBeGreaterThan(0);
    }

    const allowedSamples = [
      "// Do not upload MEMORY.md, USER.md, memory/daily, daily/, or profiles/.",
      "/* Blocklist check for MEMORY.md and profiles/ lives below */",
      'if (lower === "memory.md" || lower === "user.md" || lower.startsWith("profiles/")) {',
      'if (!FORMAL_RECIPE_SLUG_RE.test(lower) || lower === "memory.md" || lower === "secrets.json") {',
    ];
    for (const sample of allowedSamples) {
      expect(
        findHubPrivacyViolations("server/hub-fake.ts", sample),
        `expected allowed sample: ${sample}`,
      ).toEqual([]);
    }
  });
});
