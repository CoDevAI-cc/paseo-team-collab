import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Strip host-injected Git forge / CLI credential env vars at worker startup so
// host login state does not leak into tests that inspect default discovery paths.
const HOST_CREDENTIAL_ENV_KEYS = [
  "GITEA_CLI_CONFIG_DIR",
  "GITEA_CLI_HOST",
  "GITEA_CLI_USER",
  "GITEA_INSTANCE_URL",
  "GITEA_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "GITLAB_HOST",
] as const;

for (const key of HOST_CREDENTIAL_ENV_KEYS) {
  delete process.env[key];
}

// Isolate HOME / USERPROFILE / PASEO_HOME to a per-worker temp directory so any
// test calling server modules without an explicit dataDir never touches live plugin-data.
const ISOLATED_HOME_SYM = Symbol.for("team-collab.vitest.isolatedHome");
type IsolatedHomeState = { realHome: string; isolatedHome: string };
const g = globalThis as Record<symbol, IsolatedHomeState | undefined>;

if (!g[ISOLATED_HOME_SYM]) {
  const realHome = os.userInfo().homedir || process.env.HOME || "";
  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-vitest-home-"));
  g[ISOLATED_HOME_SYM] = { realHome, isolatedHome };
  process.once("exit", () => {
    try {
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on worker shutdown
    }
  });
}

const { isolatedHome } = g[ISOLATED_HOME_SYM]!;
process.env.HOME = isolatedHome;
process.env.USERPROFILE = isolatedHome;
process.env.PASEO_HOME = path.join(isolatedHome, ".paseo");
