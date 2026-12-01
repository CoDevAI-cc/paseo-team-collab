#!/usr/bin/env node
/**
 * Generate multi-platform release promotion drafts and webhook payloads
 * from package.json, paseo-plugin.json, and release notes / git log.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROTECTED_TOP_DIRS = new Set([
  ".git",
  ".github",
  "assets",
  "client",
  "docs",
  "preview",
  "scripts",
  "server",
  "shared",
  "tests",
]);
const TAG_PATTERN = /^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;

function requireValue(argv, index, flag) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function parseArgs(argv) {
  const args = {
    tag: "",
    notesFile: "",
    outDir: path.join(rootDir, "dist", "promo"),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tag") {
      args.tag = requireValue(argv, i, "--tag");
      i++;
    } else if (arg === "--notes-file") {
      args.notesFile = requireValue(argv, i, "--notes-file");
      i++;
    } else if (arg === "--out-dir") {
      args.outDir = path.resolve(requireValue(argv, i, "--out-dir"));
      i++;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (args.tag && !TAG_PATTERN.test(args.tag)) {
    throw new Error(`Invalid SemVer tag '${args.tag}'. Expected vX.Y.Z`);
  }

  const relOut = path.relative(rootDir, args.outDir);
  if (relOut.startsWith("..") || path.isAbsolute(relOut)) {
    throw new Error(`--out-dir must stay inside the repository: ${args.outDir}`);
  }
  const topSegment = relOut.split(path.sep)[0];
  if (!topSegment || topSegment === "." || PROTECTED_TOP_DIRS.has(topSegment)) {
    throw new Error(`--out-dir cannot target protected directory: ${args.outDir}`);
  }

  return args;
}

function readJson(relPath) {
  return JSON.parse(readFileSync(path.join(rootDir, relPath), "utf8"));
}

function getRecentCommits(targetTag) {
  try {
    const tags = execFileSync("git", ["tag", "--list", "v*", "--sort=-v:refname"], {
      cwd: rootDir,
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .filter((t) => TAG_PATTERN.test(t));

    let logArgs = ["log", "-n", "8", "--pretty=format:- %s"];
    if (tags.length > 0) {
      const targetIndex = tags.indexOf(targetTag);
      if (targetIndex >= 0 && tags[targetIndex + 1]) {
        logArgs = ["log", `${tags[targetIndex + 1]}..${targetTag}`, "--pretty=format:- %s"];
      } else if (targetIndex === -1) {
        logArgs = ["log", `${tags[0]}..HEAD`, "--pretty=format:- %s"];
      }
    }

    const out = execFileSync("git", logArgs, { cwd: rootDir, encoding: "utf8" }).trim();
    if (out) return out;
  } catch {
    // fallback below
  }
  return "- Multi-developer worktree identity isolation, federated usage ledger, and team handoff boards.";
}

function truncateToGraphemes(text, maxGraphemes) {
  const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
  const graphemes = Array.from(segmenter.segment(text), (s) => s.segment);
  if (graphemes.length <= maxGraphemes) return text;
  if (maxGraphemes <= 1) return "";
  return `${graphemes.slice(0, maxGraphemes - 1).join("")}…`;
}

function buildSocialPost({ name, tag, highlight, demoUrl, installCmd }) {
  const header = `${name} ${tag} for Paseo is out!`;
  const footer = [
    `Try the interactive demo: ${demoUrl}`,
    `Install: ${installCmd}`,
    `#Paseo #AIAgents #GitWorktree`,
  ].join("\n");

  const fixedOverhead = `${header}\n\n\n\n${footer}`;
  const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
  const fixedLen = Array.from(segmenter.segment(fixedOverhead)).length;
  const maxHighlightLen = Math.max(0, 280 - fixedLen);
  const fittedHighlight = truncateToGraphemes(highlight, maxHighlightLen);

  return [header, "", fittedHighlight, "", footer]
    .filter((line, idx) => idx !== 2 || line)
    .join("\n");
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const pkg = readJson("package.json");
  const manifest = readJson("paseo-plugin.json");

  const version = pkg.version;
  const tag = args.tag || `v${version}`;
  const paseoReq = manifest.requirements?.paseo ?? ">=0.17.3";
  const repoUrl = "https://github.com/CoDevAI-cc/paseo-team-collab";
  const demoUrl = "https://codevai-cc.github.io/paseo-team-collab/";
  const installCmd = "paseo plugin install git:CoDevAI-cc/paseo-team-collab";

  let releaseNotes = "";
  if (args.notesFile) {
    if (!existsSync(args.notesFile)) {
      throw new Error(`--notes-file does not exist: ${args.notesFile}`);
    }
    releaseNotes = readFileSync(args.notesFile, "utf8").trim();
  }
  if (!releaseNotes) {
    releaseNotes = getRecentCommits(tag);
  }

  const shortHighlight =
    releaseNotes
      .split("\n")
      .map((line) => line.replace(/^[-*#>\s]+/, "").trim())
      .find((line) => line.length > 0 && line.length <= 120) ?? manifest.description;

  const socialEn = buildSocialPost({
    name: manifest.name,
    tag,
    highlight: shortHighlight,
    demoUrl,
    installCmd,
  });

  const communityEn = [
    `# Show HN / Reddit: ${manifest.name} ${tag} — Multi-developer isolation & handoff for Paseo`,
    "",
    `When multiple developers or autonomous coding agents share a Paseo daemon, three things break fast:`,
    `1. Git commits/pushes leak the host user's author identity or credentials.`,
    `2. Token/cost usage across members mixes into a single blind bill.`,
    `3. Handing off an in-flight agent workspace across hosts loses context.`,
    "",
    `**${manifest.name} (${tag})** solves this inside Paseo:`,
    `- **Worktree identity & credential isolation**: Scopes \`extensions.worktreeConfig\`, \`GIT_AUTHOR_*\`, \`GH_TOKEN\` / \`GITEA_TOKEN\` per member.`,
    `- **Unclaimed commit/push guard**: Blocks accidental commits in unclaimed or shared checkouts.`,
    `- **Federated SQLite usage ledger**: Tracks per-member daily spend, cache warmth, and audit logs across hosts.`,
    `- **Multi-team Flow Board & Cross-Host Handoff**: Transfers Git workspaces + anchored annotations with split-brain locking.`,
    "",
    `## What's New in ${tag}`,
    releaseNotes,
    "",
    `- Live Interactive Demo (fictional Acme Corp data): ${demoUrl}`,
    `- GitHub & Docs: ${repoUrl}`,
    `- Install: \`${installCmd}\``,
  ].join("\n");

  const communityZh = [
    `# ${manifest.name} ${tag} 发布：面向多人研发团队的 Paseo Worktree 隔离、用量台账与交接看板`,
    "",
    `在多人或跨主机共享 Paseo Daemon 进行 AI Agent 协同开发时，最常见的工程痛点是：`,
    `1. **Git 身份与凭据串号**：不同成员或 Agent 误用宿主机默认 Git 作者与 Token 提交代码；`,
    `2. **用量黑盒**：多成员、多节点的 Token 消耗无法按人/按天分账与预算告警；`,
    `3. **交接上下文丢失**：跨成员或跨节点接手任务时，缺少结构化的交接记录与防脑裂锁。`,
    "",
    `**${manifest.name} (${tag})** 为 Paseo 提供完整的团队协作治理层：`,
    `- **Worktree 级身份与凭据路由**：自动隔离 \`GIT_AUTHOR_*\` 与 \`GH_TOKEN\` / \`GITEA_TOKEN\` / \`GITLAB_TOKEN\`；`,
    `- **未认领工作区写保护**：拦截未认领工作区中的 \`git commit\` / \`git push\` / PR 创建；`,
    `- **联邦 SQLite 用量台账**：基于内置 \`node:sqlite\` 聚合多宿主机成员用量、Cache 倒计时与审计日志；`,
    `- **多团队 Flow Board 与跨宿主机迁移**：支持 \`@team:<slug>\` 池化交接、文件锚点批注及防脑裂锁定。`,
    "",
    `## ${tag} 更新摘要`,
    releaseNotes,
    "",
    `- 在线交互沙盒（免安装，纯虚构脱敏数据）：${demoUrl}`,
    `- 开源仓库：${repoUrl}`,
    `- 安装命令：\`${installCmd}\``,
  ].join("\n");

  const discordPayload = {
    username: "Team Collab Release Bot",
    embeds: [
      {
        title: `${manifest.name} ${tag} Released`,
        url: `${repoUrl}/releases/tag/${tag}`,
        description: manifest.description,
        color: 0x10b981,
        fields: [
          {
            name: "Highlights",
            value: releaseNotes.slice(0, 1000) || manifest.description,
          },
          {
            name: "Install",
            value: `\`${installCmd}\``,
            inline: true,
          },
          {
            name: "Live Preview",
            value: `[Open Interactive Sandbox](${demoUrl})`,
            inline: true,
          },
        ],
        footer: {
          text: `${pkg.name} • Paseo ${paseoReq}`,
        },
      },
    ],
  };

  mkdirSync(args.outDir, { recursive: true });
  writeFileSync(path.join(args.outDir, "social-en.md"), `${socialEn}\n`, "utf8");
  writeFileSync(path.join(args.outDir, "community-en.md"), `${communityEn}\n`, "utf8");
  writeFileSync(path.join(args.outDir, "community-zh.md"), `${communityZh}\n`, "utf8");
  writeFileSync(
    path.join(args.outDir, "discord-payload.json"),
    `${JSON.stringify(discordPayload, null, 2)}\n`,
    "utf8",
  );

  console.log(`Generated promotion assets for ${tag} in ${args.outDir}`);
}

main();
