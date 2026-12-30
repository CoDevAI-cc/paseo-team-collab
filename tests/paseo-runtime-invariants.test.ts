// @vitest-environment node
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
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

const FORBIDDEN_HUB_PRIVACY_LITERAL_RE =
  /(?:\bmemory\.md\b|\buser\.md\b|memory\/daily|daily\/|profiles\/)/i;
const FORBIDDEN_HUB_STORE_MEMBERS = new Set([
  "readCoreMemory",
  "readUserOverride",
  "readUserOverrideWithMeta",
  "readProfile",
  "readMemberProfile",
  "readTeamProfile",
  "listArchiveMemories",
  "profilesRootDir",
  "searchMemory",
  "readRecentDailyMemories",
  "readExpiredDailyMemories",
  "readArchiveMemory",
  "resolveBotMemoryDir",
  "writeCoreMemory",
  "writeArchiveMemory",
  "writeProfile",
  "writeMemberProfile",
  "writeTeamProfile",
  "writeUserOverride",
]);
const FORBIDDEN_HUB_PATH_SEGMENTS = new Set(["profiles", "daily", "memory"]);
const FORBIDDEN_HUB_IO_CALL_NAMES = new Set([
  "readFile",
  "readFileSync",
  "writeFile",
  "writeFileSync",
  "createReadStream",
  "createWriteStream",
  "open",
  "openSync",
  "stat",
  "statSync",
  "lstat",
  "lstatSync",
  "access",
  "accessSync",
  "readdir",
  "readdirSync",
  "appendFile",
  "appendFileSync",
  "unlink",
  "unlinkSync",
  "copyFile",
  "copyFileSync",
  "fetch",
]);

function isSafeEarlyExitStatement(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) {
    return !containsIoCall(stmt);
  }
  if (ts.isBlock(stmt)) {
    return (
      stmt.statements.length > 0 &&
      stmt.statements.every((inner) => isSafeEarlyExitStatement(inner))
    );
  }
  return false;
}

function isSafeDenylistComparisonNode(literalNode: ts.StringLiteral): boolean {
  const parent = literalNode.parent;
  if (!parent) return false;

  let cmpNode: ts.Node | null = null;
  // Allow `<ident> === "<forbidden>"` (and symmetric `"<forbidden>" === <ident>`).
  if (
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
  ) {
    const other = parent.left === literalNode ? parent.right : parent.left;
    if (ts.isIdentifier(other)) {
      cmpNode = parent;
    }
  }
  // Allow `<ident>.startsWith("<forbidden>")`.
  if (
    ts.isCallExpression(parent) &&
    parent.arguments.length === 1 &&
    parent.arguments[0] === literalNode &&
    ts.isPropertyAccessExpression(parent.expression) &&
    parent.expression.name.text === "startsWith" &&
    ts.isIdentifier(parent.expression.expression)
  ) {
    cmpNode = parent;
  }
  if (!cmpNode) {
    return false;
  }

  // Only allow inside a pure positive `||` chain directly in `IfStatement.expression`
  // (no `!`, no `&&`, no ternary/variable/function boundaries).
  let current: ts.Node = cmpNode;
  while (current.parent) {
    const p = current.parent;
    if (ts.isParenthesizedExpression(p)) {
      current = p;
      continue;
    }
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      current = p;
      continue;
    }
    if (ts.isIfStatement(p) && p.expression === current) {
      return !p.elseStatement && isSafeEarlyExitStatement(p.thenStatement);
    }
    return false;
  }
  return false;
}

function containsIoCall(node: ts.Node): boolean {
  let found = false;
  function visit(child: ts.Node): void {
    if (found) return;
    if (ts.isCallExpression(child)) {
      const expr = child.expression;
      let name: string | null = null;
      if (ts.isIdentifier(expr)) {
        name = expr.text;
      } else if (ts.isPropertyAccessExpression(expr)) {
        name = expr.name.text;
      }
      if (name && FORBIDDEN_HUB_IO_CALL_NAMES.has(name)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(child, visit);
  }
  visit(node);
  return found;
}

function findHubPrivacyViolations(rel: string, source: string): string[] {
  const sourceFile = ts.createSourceFile(
    rel,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const violations: string[] = [];

  const record = (node: ts.Node, message: string): void => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    violations.push(`${rel}:${line + 1} ${message}`);
  };

  function visit(node: ts.Node): void {
    // 1. Direct, subscript, or destructured access to BotStore/BotMemoryStore private memory/profile helpers.
    if (ts.isPropertyAccessExpression(node) && FORBIDDEN_HUB_STORE_MEMBERS.has(node.name.text)) {
      record(node, `forbidden private store member access: .${node.name.text}`);
    } else if (
      ts.isElementAccessExpression(node) &&
      node.argumentExpression &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      FORBIDDEN_HUB_STORE_MEMBERS.has(node.argumentExpression.text)
    ) {
      record(node, `forbidden private store member access: ["${node.argumentExpression.text}"]`);
    } else if (ts.isBindingElement(node)) {
      const propNameNode = node.propertyName ?? node.name;
      let propName: string | null = null;
      if (ts.isIdentifier(propNameNode) || ts.isStringLiteralLike(propNameNode)) {
        propName = propNameNode.text;
      }
      if (propName && FORBIDDEN_HUB_STORE_MEMBERS.has(propName)) {
        record(node, `forbidden destructured private store member: ${propName}`);
      }
    }

    // 2. Multi-line or single-line path.join/path.resolve targeting private segments ("profiles", "daily", "memory")
    //    or any call passing adjacent "memory", "daily" string literals.
    if (ts.isCallExpression(node)) {
      const args = node.arguments;
      const isPathJoinOrResolve =
        ts.isPropertyAccessExpression(node.expression) &&
        (node.expression.name.text === "join" || node.expression.name.text === "resolve");
      if (isPathJoinOrResolve) {
        for (const arg of args) {
          if (ts.isStringLiteralLike(arg)) {
            const normalizedSeg = arg.text
              .replace(/\\/g, "/")
              .replace(/^\/+|\/+$/g, "")
              .toLowerCase();
            if (FORBIDDEN_HUB_PATH_SEGMENTS.has(normalizedSeg)) {
              record(
                arg,
                `forbidden private path segment "${arg.text}" in ${node.expression.getText(sourceFile)}()`,
              );
              break;
            }
          }
        }
      }
      for (let i = 0; i + 1 < args.length; i += 1) {
        const a = args[i];
        const b = args[i + 1];
        if (
          a &&
          b &&
          ts.isStringLiteralLike(a) &&
          ts.isStringLiteralLike(b) &&
          a.text.toLowerCase() === "memory" &&
          b.text.toLowerCase() === "daily"
        ) {
          record(node, 'forbidden split "memory", "daily" path literal');
          break;
        }
      }
    }

    // 3. String and template literal inspection (RegExpLiteral & comments are never treated as paths).
    if (ts.isStringLiteral(node) && FORBIDDEN_HUB_PRIVACY_LITERAL_RE.test(node.text)) {
      if (!isSafeDenylistComparisonNode(node)) {
        record(node, `forbidden private path reference: "${node.text}"`);
      }
    } else if (
      (ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)) &&
      FORBIDDEN_HUB_PRIVACY_LITERAL_RE.test(node.text)
    ) {
      record(node, `forbidden private path template literal: \`${node.text}\``);
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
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
      'const multilineJoined = path.join(\n  root,\n  "memory",\n  "daily",\n  "2026-12-30.md",\n);',
      'const rel = "daily/summary.md";',
      'const payload = { source: "USER.md" };',
      "const profilePath = `${base}/profiles/alice.md`;",
      'if (lower === "memory.md") { return fs.readFileSync(lower, "utf8"); }',
      'const tricky = `https://example.com/${"profiles/"}`;',
      '/x\\//; fs.readFileSync("MEMORY.md", "utf8");',
      "botStore.readCoreMemory(botId);",
      "botStore.readProfile(botId);",
      "botStore.readMemberProfile(memberId);",
      "botStore.readTeamProfile(teamSlug);",
      "botStore.readUserOverride(botId);",
      "botStore.readUserOverrideWithMeta(botId);",
      "memoryStore.listArchiveMemories(botId);",
      'memoryStore.searchMemory(botId, "secret");',
      "const dir = botStore.profilesRootDir;",
      "const { readCoreMemory, profilesRootDir } = botStore;",
      "botStore[`readCoreMemory`](botId);",
      'const pSeg = path.join(root, "profiles");',
      'const dSeg = path.resolve(root, "daily");',
      'const mSeg = path.join(root, "memory");',
      "memoryStore.readRecentDailyMemories(botId);",
      "memoryStore.readExpiredDailyMemories(botId);",
      "memoryStore.readArchiveMemory(botId, name);",
      "memoryStore.resolveBotMemoryDir(botId);",
      'botStore.writeCoreMemory(botId, "x");',
      'memoryStore.writeArchiveMemory(botId, "x", "y");',
      'botStore.writeProfile(botId, "x");',
      'botStore.writeMemberProfile(memberId, "x");',
      'botStore.writeTeamProfile(teamSlug, "x");',
      'botStore.writeUserOverride(botId, "x");',
      'const hit = files.find((f) => f === "MEMORY.md"); fs.readFileSync(hit, "utf8");',
      'const leaked = files.filter((p) => p.startsWith("profiles/"));',
      'const content = p === "MEMORY.md" ? fs.readFileSync(p, "utf8") : "";',
      'const isMem = p === "MEMORY.md"; if (isMem) fs.readFileSync(p, "utf8");',
      'if (!(p === "MEMORY.md")) { return; } fs.readFileSync(p, "utf8");',
      'if (p === "MEMORY.md") {} else { fs.readFileSync(p, "utf8"); }',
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
      "const isAbs = /\\/Users\\//i.test(input);",
      'if (lower === "memory.md" || lower === "user.md" || lower.startsWith("profiles/")) { return null; }',
      'if (!FORMAL_RECIPE_SLUG_RE.test(lower) || lower === "memory.md" || lower === "secrets.json") { return null; }',
    ];
    for (const sample of allowedSamples) {
      expect(
        findHubPrivacyViolations("server/hub-fake.ts", sample),
        `expected allowed sample: ${sample}`,
      ).toEqual([]);
    }
  });
});
