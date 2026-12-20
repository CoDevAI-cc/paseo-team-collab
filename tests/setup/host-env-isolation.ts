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
