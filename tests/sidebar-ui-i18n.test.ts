import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
import {
  getTeamCollabHostEntry,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
} from "../client/host-registry.js";
import {
  assignCrossHostWorkspace,
  setOptimisticCrossHostOwner,
} from "../client/remote-workspaces.js";
import { DEFAULT_TEAM_COLLAB_SETTINGS } from "../shared/contracts.js";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function collectFlatLeafEntries(obj: Record<string, unknown>, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, val] of Object.entries(obj)) {
    const nextPath = prefix ? `${prefix}.${key}` : key;
    if (val && typeof val === "object" && !Array.isArray(val)) {
      for (const [subK, subV] of collectFlatLeafEntries(val as Record<string, unknown>, nextPath)) {
        out.set(subK, subV);
      }
    } else {
      out.set(nextPath, String(val));
    }
  }
  return out;
}

function findMaxNestedPressableDepth(source: string): number {
  let idx = 0;
  let depth = 0;
  let maxDepth = 0;

  while (idx < source.length) {
    const nextClose = source.indexOf("</Pressable>", idx);
    const nextOpen = source.indexOf("<Pressable", idx);
    if (nextOpen === -1 && nextClose === -1) {
      break;
    }

    if (nextClose !== -1 && (nextOpen === -1 || nextClose < nextOpen)) {
      depth = Math.max(0, depth - 1);
      idx = nextClose + "</Pressable>".length;
      continue;
    }

    // Check word boundary after "<Pressable"
    const afterName = source[nextOpen + "<Pressable".length];
    if (afterName && /[A-Za-z0-9_]/.test(afterName)) {
      idx = nextOpen + "<Pressable".length;
      continue;
    }

    // Scan to closing '>' while respecting '{...}' JSX attribute expressions
    let cursor = nextOpen + "<Pressable".length;
    let braceDepth = 0;
    while (cursor < source.length) {
      const ch = source[cursor];
      if (ch === "{") {
        braceDepth += 1;
      } else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
      } else if (ch === ">" && braceDepth === 0) {
        break;
      }
      cursor += 1;
    }

    const selfClosing = source[cursor - 1] === "/";
    if (!selfClosing) {
      depth += 1;
      if (depth > maxDepth) {
        maxDepth = depth;
      }
    }
    idx = cursor + 1;
  }

  return maxDepth;
}
function extractPlaceholders(template: string): string[] {
  const matches = template.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g);
  return Array.from(new Set(Array.from(matches, (m) => m[1]))).sort();
}

describe("sidebar UI i18n parity, import boundaries & cross-host assignment routing", () => {
  beforeEach(() => {
    resetTeamCollabHostRegistry();
  });

  afterEach(() => {
    resetTeamCollabHostRegistry();
    vi.restoreAllMocks();
  });

  it("maintains 100% key parity and interpolation token parity between zh-CN.json and en.json", () => {
    const zhLeaves = collectFlatLeafEntries(zhCN as Record<string, unknown>);
    const enLeaves = collectFlatLeafEntries(en as Record<string, unknown>);

    const zhKeys = Array.from(zhLeaves.keys()).sort();
    const enKeys = Array.from(enLeaves.keys()).sort();

    expect(zhKeys).toEqual(enKeys);

    const bannedBuzzwords = [
      "赋能",
      "闭环",
      "抓手",
      "心智",
      "壁垒",
      "组合拳",
      "开箱即用",
      "一键神效",
      "秒级自愈",
    ];

    for (const key of zhKeys) {
      const zhVal = zhLeaves.get(key)!;
      const enVal = enLeaves.get(key)!;
      expect(zhVal.trim().length, `Empty zh-CN string at ${key}`).toBeGreaterThan(0);
      expect(enVal.trim().length, `Empty en string at ${key}`).toBeGreaterThan(0);
      expect(extractPlaceholders(zhVal), `Interpolation placeholder mismatch at ${key}`).toEqual(
        extractPlaceholders(enVal),
      );

      for (const buzz of bannedBuzzwords) {
        expect(zhVal.includes(buzz), `Banned buzzword "${buzz}" at ${key}`).toBe(false);
      }
    }
  });

  it("enforces strict @getpaseo/plugin import boundaries and .js relative specifiers across sidebar client modules", () => {
    const checkedFiles = [
      "index.client.tsx",
      "client/federated-observability.ts",
      "client/handoff-card.tsx",
      "client/host-registry.ts",
      "client/in-place-actions.tsx",
      "client/owner-popover.tsx",
      "client/remote-workspaces.ts",
      "client/sidebar-row.tsx",
      "client/sidebar-view.tsx",
      "client/triage-view.tsx",
      "client/usage-screen.tsx",
      "client/settings-screen.tsx",
      "client/ui-primitives.tsx",
      "client/web.ts",
    ];

    const allowedBareSpecifiers = new Set([
      "@getpaseo/plugin",
      "@getpaseo/plugin/client",
      "@getpaseo/plugin/client/ui",
      "zod",
      "react",
      "react-native",
    ]);

    const importRegex = /(?:import|export)\s+(?:[^"']*?\s+from\s+)?["']([^"']+)["']/g;

    for (const relPath of checkedFiles) {
      const source = readFileSync(path.join(pluginRoot, relPath), "utf8");
      for (const match of source.matchAll(importRegex)) {
        const spec = match[1];
        if (spec.startsWith(".")) {
          expect(
            spec.endsWith(".js") || spec.endsWith(".json"),
            `${relPath} relative import "${spec}" must use .js or .json extension`,
          ).toBe(true);
        } else {
          expect(
            allowedBareSpecifiers.has(spec),
            `${relPath} imports forbidden specifier "${spec}"`,
          ).toBe(true);
        }
      }
    }
  });

  it("enforces outer View pointer-hover tracking and sibling Pressables in sidebar-row.tsx and sidebar-view.tsx", () => {
    const rowSource = readFileSync(path.join(pluginRoot, "client/sidebar-row.tsx"), "utf8");
    const viewSource = readFileSync(path.join(pluginRoot, "client/sidebar-view.tsx"), "utf8");
    expect(rowSource).toContain("onPointerEnter={handlePointerEnter}");
    expect(rowSource).toContain("onPointerLeave={handlePointerLeave}");
    expect(findMaxNestedPressableDepth(rowSource)).toBeLessThanOrEqual(1);
    expect(findMaxNestedPressableDepth(viewSource)).toBeLessThanOrEqual(1);
  });

  it("routes assignCrossHostWorkspace through registered host and triggers immediate snapshot refresh", async () => {
    const fetchedWorkspaces: Array<string[] | undefined> = [];

    const reg = registerTeamCollabHost({
      hostId: "srv_team_node",
      assignWorkspace: async (workspaceId, memberId) => ({
        workspaceId,
        owner: memberId
          ? {
              id: memberId,
              name: "Jerry",
              email: "jerry@team.local",
              kind: "member",
              assignedAt: "2026-11-27T12:00:00.000Z",
            }
          : null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async (workspaceIds) => {
        fetchedWorkspaces.push(workspaceIds);
        return {
          hostId: "srv_team_node",
          members: [],
          policies: {
            enforceWorktreeOnCreate: true,
            blockUnclaimedGitCommitPush: true,
            allowSharedLocalCheckoutCommit: false,
            retentionDays: DEFAULT_TEAM_COLLAB_SETTINGS.retentionDays,
          },
          memberToday: [],
          workspaceUsage: [],
          workspaceGuards: [],
        };
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const assigned = await assignCrossHostWorkspace("srv_team_node", "ws_99", "jerry");
    expect(assigned.owner?.id).toBe("jerry");
    expect(fetchedWorkspaces).toEqual([["ws_99"]]);
    expect(getTeamCollabHostEntry("srv_team_node")?.latestSnapshot?.hostId).toBe("srv_team_node");

    setOptimisticCrossHostOwner("srv_team_node", "ws_99", null, true);

    await expect(assignCrossHostWorkspace("srv_unregistered", "ws_1", "jerry")).rejects.toThrow(
      "Team Collab is not active on host srv_unregistered",
    );

    reg.dispose();
  });
});
