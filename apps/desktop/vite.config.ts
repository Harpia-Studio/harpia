import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const rawPort = process.env.HARPIA_DEV_PORT?.trim();
const parsedPort = rawPort ? Number(rawPort) : 1420;
const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 1420;
const rawChannel = (process.env.HARPIA_CHANNEL ?? process.env.HARPIA_BUILD_CHANNEL ?? "prod").trim().toLowerCase();
const buildChannel = rawChannel === "dev" || rawChannel === "preview" ? rawChannel : "prod";

const studioRendererSrc = resolve(__dirname, "../../packages/studio-ui/src/renderer/src");
const nodeCryptoShim = resolve(__dirname, "../../packages/studio-ui/src/bridge/node-crypto-shim.ts");
const xtermLigaturesUmd = resolve(
  __dirname,
  "../../packages/studio-ui/node_modules/@xterm/addon-ligatures/lib/addon-ligatures.js"
);

export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  define: {
    __HARPIA_CHANNEL__: JSON.stringify(buildChannel),
    ORCA_BUILD_COMMIT: JSON.stringify(`harpia-${buildChannel}`),
    ORCA_LAYOUT_OWNER: JSON.stringify("window"),
    ORCA_LAYOUT_OWNER_IS_MAIN: "false",
    ORCA_SIDEBAR_INPUTS: JSON.stringify("window"),
  },
  resolve: {
    alias: {
      "node:crypto": nodeCryptoShim,
      "@xterm/addon-ligatures": xtermLigaturesUmd,
      "@renderer": studioRendererSrc,
      "@": studioRendererSrc,
    },
  },
  server: {
    host: "127.0.0.1",
    port,
    strictPort: true,
    fs: {
      allow: ["../.."],
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    chunkSizeWarningLimit: 4000,
    target: "es2020",
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        popout: resolve(__dirname, "popout.html"),
        space: resolve(__dirname, "space.html"),
      },
    },
  },
  worker: {
    format: "es",
  },
});
