#!/usr/bin/env node
/**
 * Capture sanitized screenshots from the fictional `npm run preview` sandbox
 * into assets/screenshots/*.png (default) or dist/preview-verify/*.png (--verify).
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const verifyMode = process.argv.includes("--verify");
const outDir = verifyMode
  ? path.join(rootDir, "dist", "preview-verify")
  : path.join(rootDir, "assets", "screenshots");
const port = verifyMode ? 5191 : 5189;
const baseUrl = `http://127.0.0.1:${port}`;

const onlyArg = process.argv.find((arg) => arg.startsWith("--only="));
const onlyFile = onlyArg ? onlyArg.slice("--only=".length).trim() : null;

async function prepareScheduleTriggersShot() {
  const clickChip = (selector) => {
    const el = document.querySelector(selector);
    if (el && typeof el.click === "function") {
      el.click();
    }
  };
  clickChip('[role="button"][aria-label^="Alice Chen"]');
  clickChip('[role="button"][aria-label^="Carol Wu"]');
  const buttons = Array.from(document.querySelectorAll('[role="button"], button'));
  const warningBtn = buttons.find((el) => {
    const text = (el.textContent || "").trim();
    return text === "Warning" || text === "警告";
  });
  if (warningBtn && typeof warningBtn.click === "function") {
    warningBtn.click();
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
  const allEls = Array.from(document.querySelectorAll("div, span"));
  const recentHeading = allEls.find((el) => {
    const text = (el.textContent || "").trim();
    return (
      (text === "Recent Trigger Runs" || text === "最近触发与熔断记录") && el.children.length === 0
    );
  });
  if (recentHeading && recentHeading.nextElementSibling) {
    const lastCard =
      recentHeading.nextElementSibling.lastElementChild || recentHeading.nextElementSibling;
    lastCard.scrollIntoView({ block: "end", behavior: "instant" });
    let node = lastCard.parentElement;
    while (node && node !== document.body) {
      if (node.scrollHeight > node.clientHeight + 2) {
        node.scrollTop = node.scrollHeight;
      }
      node = node.parentElement;
    }
  }
}

async function prepareOneLineBotCreateShot() {
  const input = document.querySelector('[data-testid="bot-editor-one-line-input"]');
  if (input) {
    const prompt =
      "Review Acme TypeScript PRs for async race conditions, auth guards, and concise rollback notes.";
    const inputSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )?.set;
    const textareaSetter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    if (input instanceof window.HTMLTextAreaElement && textareaSetter) {
      textareaSetter.call(input, prompt);
    } else if (inputSetter) {
      inputSetter.call(input, prompt);
    } else {
      input.value = prompt;
    }
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
  const btn = document.querySelector('[data-testid="bot-editor-one-line-generate"]');
  if (btn && typeof btn.click === "function") {
    btn.click();
  }
  await new Promise((resolve) => setTimeout(resolve, 350));
  if (input) {
    const card = input.closest("div")?.parentElement ?? input;
    card.scrollIntoView({ block: "start", behavior: "instant" });
  }
}

async function prepareBotLearningTabShot() {
  await new Promise((resolve) => setTimeout(resolve, 250));
  const openAgents = document.querySelector('[data-testid="bot-learning-open-prop-acme-agents-1"]');
  if (openAgents && typeof openAgents.click === "function") {
    openAgents.click();
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
}

async function prepareBotLearningConflictShot() {
  await new Promise((resolve) => setTimeout(resolve, 250));
  const openAgents = document.querySelector('[data-testid="bot-learning-open-prop-acme-agents-1"]');
  if (openAgents && typeof openAgents.click === "function") {
    openAgents.click();
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const viewBaseline = document.querySelector('[data-testid="bot-learning-view-baseline-btn"]');
  if (viewBaseline && typeof viewBaseline.click === "function") {
    viewBaseline.click();
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
}

async function prepareBotLearningRollbackConflictShot() {
  await new Promise((resolve) => setTimeout(resolve, 250));
  const openSkill = document.querySelector(
    '[data-testid="bot-learning-history-open-hist-acme-skill-1"]',
  );
  if (openSkill && typeof openSkill.click === "function") {
    openSkill.click();
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const rollbackBtn = document.querySelector('[data-testid="bot-learning-rollback-btn"]');
  if (rollbackBtn && typeof rollbackBtn.click === "function") {
    rollbackBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const confirmBtn = document.querySelector('[data-testid="bot-learning-rollback-confirm-btn"]');
  if (confirmBtn && typeof confirmBtn.click === "function") {
    confirmBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function prepareModelRoutingSettingsShot() {
  await new Promise((resolve) => setTimeout(resolve, 250));
  const toggle = document.querySelector('[data-testid="settings-model-routing-toggle"]');
  if (toggle) {
    const alreadyExpanded = Boolean(
      document.querySelector('[data-testid="model-routing-expanded-body"]'),
    );
    if (!alreadyExpanded && typeof toggle.click === "function") {
      toggle.click();
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    toggle.scrollIntoView({ block: "start", behavior: "instant" });
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

async function prepareBotEditorRoutingShot() {
  await new Promise((resolve) => setTimeout(resolve, 250));
  const section = document.querySelector('[data-testid="bot-editor-routing-section"]');
  if (section && typeof section.scrollIntoView === "function") {
    section.scrollIntoView({ block: "center", behavior: "instant" });
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

const SHOTS = [
  { query: "view=sidebar", file: "sidebar.png", width: 390, height: 860 },
  {
    query: "view=bots&inspectorTab=tasks",
    file: "bots-workbench.png",
    width: 1280,
    height: 820,
  },
  {
    query: "view=bot-editor",
    file: "bot-create-one-line.png",
    width: 720,
    height: 860,
    beforeCapture: prepareOneLineBotCreateShot,
  },
  {
    query: "view=bot-learning",
    file: "bot-learning-tab.png",
    width: 1080,
    height: 860,
    beforeCapture: prepareBotLearningTabShot,
  },
  {
    query: "view=bots&inspectorTab=runtime",
    file: "bots-schedule-triggers.png",
    width: 1280,
    height: 1620,
    beforeCapture: prepareScheduleTriggersShot,
  },
  {
    query: "view=bot-graph&tab=topology",
    file: "bot-graph-topology.png",
    width: 1280,
    height: 820,
  },
  {
    query: "view=bot-graph&tab=task_flow",
    file: "bot-graph-flow.png",
    width: 1280,
    height: 820,
  },
  { query: "view=board", file: "flow-board.png", width: 1280, height: 820 },
  { query: "view=handoff", file: "handoff-panel.png", width: 1280, height: 820 },
  { query: "view=triage", file: "triage.png", width: 1280, height: 820 },
  { query: "view=ledger", file: "usage-ledger.png", width: 1280, height: 820 },
  { query: "view=audit", file: "audit-log.png", width: 1280, height: 820 },
  {
    query: "view=settings&expandRouting=1",
    file: "model-routing-settings.png",
    width: 1080,
    height: 1920,
    beforeCapture: prepareModelRoutingSettingsShot,
  },
];

const VERIFY_SHOTS = [
  {
    query: "view=sidebar&width=280&activeBot=release-conductor",
    file: "sidebar-280-dark.png",
    width: 340,
    height: 520,
  },
  {
    query: "view=sidebar&width=280&theme=light&activeBot=release-conductor",
    file: "sidebar-280-light.png",
    width: 340,
    height: 520,
  },
  {
    query: "view=sidebar&width=280&groupBy=bot",
    file: "sidebar-280-bot-dark.png",
    width: 340,
    height: 620,
  },
  {
    query: "view=sidebar&width=280&theme=light&groupBy=bot",
    file: "sidebar-280-bot-light.png",
    width: 340,
    height: 620,
  },
  {
    query: "view=sidebar&width=280&showHiddenBots=1",
    file: "sidebar-280-hidden-dark.png",
    width: 340,
    height: 560,
  },
  {
    query: "view=sidebar&width=280&theme=light&showHiddenBots=1",
    file: "sidebar-280-hidden-light.png",
    width: 340,
    height: 560,
  },
  { query: "view=bots", file: "bots-dark.png", width: 1280, height: 820 },
  {
    query: "view=bot-editor",
    file: "bot-create-one-line-dark.png",
    width: 720,
    height: 860,
    beforeCapture: prepareOneLineBotCreateShot,
  },
  {
    query: "view=bot-learning",
    file: "bot-learning-tab-dark.png",
    width: 1080,
    height: 860,
    beforeCapture: prepareBotLearningTabShot,
  },
  {
    query: "view=bot-learning&theme=light",
    file: "bot-learning-tab-light.png",
    width: 1080,
    height: 860,
    beforeCapture: prepareBotLearningTabShot,
  },
  {
    query: "view=bot-learning&proposalId=prop-acme-agents-1",
    file: "bot-learning-conflict-dark.png",
    width: 1080,
    height: 860,
    beforeCapture: prepareBotLearningConflictShot,
  },
  {
    query: "view=bot-learning&compact=1&lang=zh-CN",
    file: "bot-learning-compact-zh.png",
    width: 390,
    height: 844,
  },
  {
    query: "view=bot-learning&mode=history",
    file: "bot-learning-history-dark.png",
    width: 1080,
    height: 860,
  },
  {
    query: "view=bot-learning&mode=history&theme=light",
    file: "bot-learning-history-light.png",
    width: 1080,
    height: 860,
  },
  {
    query: "view=bot-learning&mode=history&proposalId=hist-acme-skill-1",
    file: "bot-learning-rollback-conflict-dark.png",
    width: 1080,
    height: 860,
    beforeCapture: prepareBotLearningRollbackConflictShot,
  },
  {
    query: "view=bot-learning&mode=history&compact=1&lang=zh-CN",
    file: "bot-learning-history-compact-zh.png",
    width: 390,
    height: 844,
  },
  {
    query: "view=bots&botId=nightly-curator",
    file: "bots-hidden-dark.png",
    width: 1280,
    height: 820,
  },
  { query: "view=bots&inspectorTab=tasks", file: "bots-tasks-dark.png", width: 1280, height: 820 },
  {
    query: "view=bots&inspectorTab=runtime",
    file: "bots-runtime-dark.png",
    width: 1280,
    height: 1180,
  },
  {
    query: "view=bot-graph&tab=topology",
    file: "bot-graph-topology-dark.png",
    width: 1280,
    height: 820,
  },
  {
    query: "view=bot-graph&tab=task_flow",
    file: "bot-graph-flow-dark.png",
    width: 1280,
    height: 820,
  },
  {
    query: "view=bot-graph&tab=topology&compact=1&lang=en",
    file: "bot-graph-topology-compact-en.png",
    width: 390,
    height: 844,
  },
  {
    query: "view=bot-graph&tab=task_flow&compact=1&lang=zh-CN",
    file: "bot-graph-task-flow-compact-zh.png",
    width: 390,
    height: 844,
  },
  {
    query: "view=bot-tasks",
    file: "bot-tasks-dark.png",
    width: 1280,
    height: 820,
  },
  {
    query: "view=bot-tasks&theme=light",
    file: "bot-tasks-light.png",
    width: 1280,
    height: 820,
  },
  {
    query: "view=bot-tasks&compact=1&lang=zh-CN",
    file: "bot-tasks-compact-zh.png",
    width: 390,
    height: 844,
  },
  {
    query: "view=bots&compact=1",
    file: "bots-compact.png",
    width: 390,
    height: 844,
  },
  {
    query: "view=settings&expandRouting=1",
    file: "settings-routing-dark.png",
    width: 1080,
    height: 1280,
    beforeCapture: prepareModelRoutingSettingsShot,
  },
  {
    query: "view=settings&theme=light&expandRouting=1",
    file: "settings-routing-light.png",
    width: 1080,
    height: 1280,
    beforeCapture: prepareModelRoutingSettingsShot,
  },
  {
    query: "view=bots&botId=qa-triage&inspectorTab=general",
    file: "bot-editor-routing-dark.png",
    width: 1280,
    height: 860,
    beforeCapture: prepareBotEditorRoutingShot,
  },
  {
    query: "view=bots&inspectorTab=general&compact=1",
    file: "bots-settings-compact.png",
    width: 390,
    height: 844,
  },
  {
    query: "view=audit",
    file: "audit-log-dark.png",
    width: 1280,
    height: 820,
  },
  {
    query: "view=sidebar&width=280&groupBy=status&lang=zh-CN",
    file: "sidebar-280-status-zh.png",
    width: 340,
    height: 680,
  },
  {
    query: "view=bots&lang=zh-CN",
    file: "bots-zh.png",
    width: 1280,
    height: 820,
  },
  {
    query: "view=bot-graph&tab=task_flow&lang=zh-CN",
    file: "bot-graph-topology-zh.png",
    width: 1280,
    height: 820,
  },
  {
    query: "view=bot-graph&tab=topology&viewMode=indicator&lang=zh-CN",
    file: "bot-graph-live-zh.png",
    width: 1280,
    height: 820,
  },
  {
    query:
      "view=bot-tasks&botId=release-conductor&tasksDirection=outbound&focusTaskId=tsk_legacy_stripe_audit&lang=zh-CN",
    file: "bot-tasks-zh.png",
    width: 1280,
    height: 820,
  },
  {
    query: "view=office&lang=zh-CN",
    file: "office-zh.png",
    width: 1280,
    height: 820,
  },
];

async function waitForServer(url, serverState, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (serverState.exitError) {
      throw serverState.exitError;
    }
    try {
      const res = await fetch(url);
      if (res.ok) {
        const html = await res.text();
        if (html.includes('<div id="root">')) return;
      }
    } catch {
      // keep polling until ready
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Preview server did not start at ${url} within ${timeoutMs}ms`);
}

async function tryLoadPlaywright() {
  try {
    return await import("playwright");
  } catch {
    return null;
  }
}

async function resolvePlaywrightCliBin() {
  const candidates = [
    process.env.PLAYWRIGHT_CLI_PATH,
    "playwright-cli",
    process.env.VOLTA_HOME ? path.join(process.env.VOLTA_HOME, "bin", "playwright-cli") : null,
    path.join(os.homedir(), ".volta", "bin", "playwright-cli"),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate !== "playwright-cli" && !existsSync(candidate)) {
      continue;
    }
    try {
      await execFileAsync(candidate, ["--version"], { cwd: rootDir });
      return candidate;
    } catch {
      // try next candidate
    }
  }
  return null;
}

async function runPlaywrightCli(cliBin, session, args, workDir) {
  const { stdout, stderr } = await execFileAsync(cliBin, [`-s=${session}`, ...args], {
    cwd: workDir,
    maxBuffer: 1024 * 1024,
  });
  return `${stdout}\n${stderr}`.trim();
}

function extractCliEvalResult(rawOutput) {
  const match = rawOutput.match(/### Result\s*\n([\s\S]*?)(?:\n### |\n*$)/);
  const body = (match ? match[1] : rawOutput).trim();
  if (body.startsWith('"') && body.endsWith('"')) {
    try {
      return String(JSON.parse(body));
    } catch {
      return body.slice(1, -1);
    }
  }
  return body;
}

function extractCliConsoleErrors(rawOutput) {
  const lines = rawOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("### ") && !line.startsWith("```"));
  return lines.filter(
    (line) =>
      !/^no\s+console\s+(messages|errors)/i.test(line) &&
      !/^\(no\s+/i.test(line) &&
      !/^total\s+messages:\s*0\b/i.test(line) &&
      (/\bERROR\b/i.test(line) || /\[error\]/i.test(line) || /^-\s+error/i.test(line)),
  );
}

async function captureWithPlaywrightPkg(playwrightPkg, shots) {
  const { chromium } = playwrightPkg;
  const browser = await chromium.launch();
  try {
    for (const shot of shots) {
      const page = await browser.newPage({
        viewport: { width: shot.width, height: shot.height },
        deviceScaleFactor: 2,
      });
      const pageErrors = [];
      const consoleErrors = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          consoleErrors.push(msg.text());
        }
      });

      await page.goto(`${baseUrl}/?${shot.query}`, { waitUntil: "networkidle" });
      await page.waitForTimeout(300);
      if (typeof shot.beforeCapture === "function") {
        await page.evaluate(shot.beforeCapture);
        await page.waitForTimeout(250);
      }

      const errOverlay = await page.evaluate(() => {
        const errEl = document.getElementById("err");
        return errEl && errEl.textContent ? errEl.textContent.trim() : "";
      });
      if (errOverlay || pageErrors.length > 0 || consoleErrors.length > 0) {
        throw new Error(
          `Preview render error on ${shot.query}: ${
            errOverlay || [...pageErrors, ...consoleErrors].join("; ")
          }`,
        );
      }

      const outPath = path.join(outDir, shot.file);
      await page.screenshot({ path: outPath });
      await page.close();
      console.log(`Captured ${path.relative(rootDir, outPath)} (${shot.width}x${shot.height}@2x)`);
    }
  } finally {
    await browser.close();
  }
}

async function captureWithPlaywrightCli(cliBin, shots) {
  const session = "team-collab-verify";
  let opened = false;
  try {
    for (let i = 0; i < shots.length; i += 1) {
      const shot = shots[i];
      const url = `${baseUrl}/?${shot.query}`;
      if (!opened) {
        await runPlaywrightCli(cliBin, session, ["open", url], outDir);
        opened = true;
      } else {
        await runPlaywrightCli(cliBin, session, ["goto", url], outDir);
      }
      await runPlaywrightCli(
        cliBin,
        session,
        ["resize", String(shot.width), String(shot.height)],
        outDir,
      );
      await runPlaywrightCli(cliBin, session, ["reload"], outDir);
      await new Promise((r) => setTimeout(r, 350));
      if (typeof shot.beforeCapture === "function") {
        await runPlaywrightCli(
          cliBin,
          session,
          ["eval", `async () => { await (${shot.beforeCapture.toString()})(); return 'ok'; }`],
          outDir,
        );
        await new Promise((r) => setTimeout(r, 250));
      }

      const evalRaw = await runPlaywrightCli(
        cliBin,
        session,
        ["eval", "() => document.getElementById('err')?.textContent?.trim() || ''"],
        outDir,
      );
      const errOverlay = extractCliEvalResult(evalRaw).trim();
      const consoleRaw = await runPlaywrightCli(
        cliBin,
        session,
        ["console", "error", "--clear"],
        outDir,
      );
      const consoleErrors = extractCliConsoleErrors(consoleRaw);
      if (errOverlay || consoleErrors.length > 0) {
        throw new Error(
          `Preview render error on ${shot.query}: ${errOverlay || consoleErrors.join("; ")}`,
        );
      }

      const outPath = path.join(outDir, shot.file);
      await runPlaywrightCli(cliBin, session, ["screenshot", `--filename=${outPath}`], outDir);
      console.log(`Captured ${path.relative(rootDir, outPath)} (${shot.width}x${shot.height})`);
    }
  } finally {
    if (opened) {
      await runPlaywrightCli(cliBin, session, ["close"], outDir).catch(() => {});
    }
    rmSync(path.join(outDir, ".playwright-cli"), { recursive: true, force: true });
  }
}

async function stopServer(server) {
  if (server.exitCode !== null || server.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      server.kill("SIGKILL");
      resolve();
    }, 3000);
    server.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    server.kill("SIGTERM");
  });
}

async function main() {
  const viteEntry = path.join(rootDir, "node_modules", "vite", "bin", "vite.js");
  if (!existsSync(viteEntry)) {
    throw new Error(`Vite CLI entry not found at ${viteEntry}. Run npm ci first.`);
  }

  const allShots = verifyMode ? VERIFY_SHOTS : SHOTS;
  const shots = onlyFile ? allShots.filter((s) => s.file === onlyFile) : allShots;
  if (shots.length === 0) {
    throw new Error(`No shot matched --only=${onlyFile}`);
  }
  const playwrightPkg = await tryLoadPlaywright();
  const playwrightCliBin = !playwrightPkg ? await resolvePlaywrightCliBin() : null;
  if (!playwrightPkg && !playwrightCliBin) {
    throw new Error(
      "Playwright is not installed. Run `npx playwright install chromium` or `npm i -D playwright` before capturing screenshots.",
    );
  }

  mkdirSync(outDir, { recursive: true });

  const server = spawn(
    process.execPath,
    [
      viteEntry,
      "--config",
      "preview/vite.config.ts",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--strictPort",
    ],
    { cwd: rootDir, stdio: ["ignore", "ignore", "pipe"] },
  );

  const stderrChunks = [];
  server.stderr?.on("data", (chunk) => stderrChunks.push(String(chunk)));

  const serverState = { exitError: null };
  server.once("error", (err) => {
    serverState.exitError = new Error(`Failed to spawn preview server: ${err.message}`);
  });
  server.once("exit", (code, signal) => {
    if (code !== 0 && !serverState.stopping) {
      const detail = stderrChunks.join("").trim();
      serverState.exitError = new Error(
        `Preview server exited early (code=${code}, signal=${signal})${detail ? `: ${detail}` : ""}`,
      );
    }
  });

  try {
    await waitForServer(baseUrl, serverState);
    if (playwrightPkg) {
      await captureWithPlaywrightPkg(playwrightPkg, shots);
    } else {
      await captureWithPlaywrightCli(playwrightCliBin, shots);
    }
    if (verifyMode) {
      console.log(`Verified ${shots.length} preview views (0 console/page errors)`);
    }
  } finally {
    serverState.stopping = true;
    await stopServer(server);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
