import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import {
  renderBootSplashMarkup,
  renderBootSplashStyles,
  renderBootSplashThemeScript,
} from "../../packages/brand/src/boot-splash.ts";

function harpiaBootSplashPlugin(): Plugin {
  const styles = renderBootSplashStyles();
  const themeScript = renderBootSplashThemeScript();
  const markup = renderBootSplashMarkup();
  return {
    name: "harpia-boot-splash",
    transformIndexHtml(html, ctx) {
      const target = (ctx.filename ?? ctx.path ?? "").replace(/\\/g, "/");
      if (!target.endsWith("/index.html") && target !== "index.html") {
        return html;
      }
      return html
        .replace("</head>", `  ${styles}\n  ${themeScript}\n  </head>`)
        .replace("<body>", `<body>\n    ${markup}`);
    },
  };
}

const backendUrl = process.env.VITE_HARPIA_BACKEND_URL?.trim() || "http://127.0.0.1:4173";
const rawChannel = (process.env.HARPIA_CHANNEL ?? process.env.HARPIA_BUILD_CHANNEL ?? "prod").trim().toLowerCase();
const buildChannel = rawChannel === "dev" || rawChannel === "preview" ? rawChannel : "prod";
const studioRendererSrc = resolve(__dirname, "../../packages/studio-ui/src/renderer/src");
const nodeCryptoShim = resolve(__dirname, "../../packages/studio-ui/src/bridge/node-crypto-shim.ts");
const xtermLigaturesUmd = resolve(
  __dirname,
  "../../packages/studio-ui/node_modules/@xterm/addon-ligatures/lib/addon-ligatures.js"
);

type RollupChunkMeta = {
  getModuleIds: () => IterableIterator<string>;
  getModuleInfo: (id: string) => {
    isEntry: boolean;
    importedIds: readonly string[];
  } | null;
};

let staticEntryModules: Set<string> | null = null;

/** Computes the exact set of modules reachable via static imports from any entry in O(V+E). */
function getStaticEntryModules(meta: RollupChunkMeta): Set<string> {
  if (staticEntryModules) return staticEntryModules;
  const reachable = new Set<string>();
  const queue: string[] = [];
  for (const id of meta.getModuleIds()) {
    const info = meta.getModuleInfo(id);
    if (info?.isEntry) {
      reachable.add(id);
      queue.push(id);
    }
  }
  while (queue.length > 0) {
    const current = queue.pop()!;
    const info = meta.getModuleInfo(current);
    if (!info) continue;
    for (const dep of info.importedIds) {
      if (!reachable.has(dep)) {
        reachable.add(dep);
        queue.push(dep);
      }
    }
  }
  staticEntryModules = reachable;
  return reachable;
}

function studioManualChunks(id: string, meta: RollupChunkMeta): string | undefined {
  const normalized = id.replaceAll("\\", "/");
  // Keep Rollup/Vite runtime helpers out of lazy-only vendor chunks.
  if (
    normalized.includes("vite/preload-helper") ||
    normalized.includes("commonjsHelpers") ||
    normalized.includes("commonjs-dynamic-modules") ||
    normalized.includes("/node_modules/use-sync-external-store/")
  ) {
    return "vendor-react";
  }
  // Never hoist dynamically imported lazy modules into eager chunks.
  if (!getStaticEntryModules(meta).has(id)) {
    return undefined;
  }
  if (normalized.includes("/node_modules/")) {
    if (/\/node_modules\/(react|react-dom|scheduler)\//.test(normalized)) return "vendor-react";
    if (/\/node_modules\/(radix-ui|@radix-ui|@floating-ui)\//.test(normalized)) return "vendor-radix";
    if (/\/node_modules\/lucide-react\//.test(normalized)) return "vendor-icons";
    if (/\/node_modules\/zod\//.test(normalized)) return "vendor-zod";
    if (/\/node_modules\/@dnd-kit\//.test(normalized)) return "vendor-dnd";
    if (/\/node_modules\/(i18next|react-i18next)\//.test(normalized)) return "vendor-i18n";
    if (/\/node_modules\/(zustand|sonner|clsx|tailwind-merge|class-variance-authority)\//.test(normalized)) {
      return "vendor-state";
    }
    if (/\/node_modules\/(tweetnacl|@noble\/hashes)\//.test(normalized)) return "vendor-crypto";
    if (/\/node_modules\/@tanstack\/react-virtual\//.test(normalized)) return "vendor-virtual";
    return undefined;
  }
  if (normalized.endsWith("/i18n/en-runtime-required.json") || normalized.endsWith("/protected-copy-keys.json")) {
    return "i18n-data";
  }
  if (normalized.includes("/packages/studio-ui/src/shared/")) {
    if (/\/packages\/studio-ui\/src\/shared\/(agent-|native-chat|terminal|bots)/.test(normalized)) {
      return "harpia-shared-agents";
    }
    return "harpia-shared";
  }
  if (
    normalized.includes("/packages/studio-ui/src/bridge/") ||
    normalized.includes("/packages/studio-ui/src/renderer/src/web/")
  ) {
    return "harpia-bridge";
  }
  if (normalized.includes("/packages/studio-ui/src/renderer/src/runtime/")) {
    return "harpia-runtime";
  }
  if (
    normalized.includes("/packages/studio-ui/src/renderer/src/store/slices/worktrees/") ||
    normalized.includes("/packages/studio-ui/src/renderer/src/store/repos/")
  ) {
    return "harpia-store-workspaces";
  }
  if (normalized.includes("/packages/studio-ui/src/renderer/src/store/")) {
    return "harpia-store-core";
  }
  if (normalized.includes("/packages/studio-ui/src/renderer/src/lib/")) {
    return "harpia-lib";
  }
  return undefined;
}

export default defineConfig({
  plugins: [harpiaBootSplashPlugin(), react(), tailwindcss()],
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
  optimizeDeps: {
    include: [
      "@harpia/studio-ui > lucide-react",
      "@harpia/studio-ui > @xterm/xterm",
      "@harpia/studio-ui > @xterm/addon-fit",
      "@harpia/studio-ui > @xterm/addon-webgl",
      "@harpia/studio-ui > @xterm/addon-web-links",
      "@harpia/studio-ui > react-colorful",
      "@harpia/studio-ui > html-to-image",
      "@harpia/studio-ui > diff",
      "@harpia/studio-ui > sonner",
      "@harpia/studio-ui > zustand",
      "@harpia/studio-ui > clsx",
      "@harpia/studio-ui > tailwind-merge",
    ],
  },
  server: {
    strictPort: false,
    proxy: {
      "/api": backendUrl,
      "/health": backendUrl,
      "/ws": {
        target: backendUrl,
        ws: true,
      },
    },
    fs: {
      allow: ["../.."],
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    cssCodeSplit: true,
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 4000,
    target: "es2022",
    rollupOptions: {
      output: {
        manualChunks: studioManualChunks,
      },
    },
  },
  worker: {
    format: "es",
  },
});
