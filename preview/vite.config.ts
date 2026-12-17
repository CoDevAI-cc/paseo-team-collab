import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  root: fileURLToPath(new URL(".", import.meta.url)),
  resolve: {
    alias: [
      { find: /^react-native$/, replacement: "react-native-web" },
      {
        find: /^@getpaseo\/plugin\/client\/ui$/,
        replacement: fileURLToPath(new URL("./ui.tsx", import.meta.url)),
      },
      {
        find: /^@getpaseo\/plugin\/client$/,
        replacement: fileURLToPath(new URL("./host.tsx", import.meta.url)),
      },
    ],
  },
  build: {
    rolldownOptions: {
      onwarn(warning, defaultHandler) {
        if (warning.code === "MODULE_LEVEL_DIRECTIVE" && warning.id?.includes("react-native-web")) {
          return;
        }
        defaultHandler(warning);
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5179,
    strictPort: false,
  },
});
