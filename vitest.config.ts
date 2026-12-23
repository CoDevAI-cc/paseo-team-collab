import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

// React's test APIs require its development build, even in a production shell.
process.env.NODE_ENV = "test";

const pluginRoot = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const reactNativeWebEntry = require.resolve("react-native-web");

// Export a plain config object instead of importing `vitest/config` so Vite's
// transitive DOM lib reference does not pollute `tsconfig.json` (ES2023 + node).
export default {
  root: pluginRoot,
  resolve: {
    extensions: [
      ".web.mjs",
      ".web.js",
      ".web.mts",
      ".web.ts",
      ".web.jsx",
      ".web.tsx",
      ".mjs",
      ".js",
      ".mts",
      ".ts",
      ".jsx",
      ".tsx",
      ".json",
    ],
    alias: [
      {
        find: /^react-native$/,
        replacement: reactNativeWebEntry,
      },
    ],
  },
  test: {
    include: ["tests/**/*.test.{ts,tsx}"],
    setupFiles: ["tests/setup/host-env-isolation.ts"],
  },
};
