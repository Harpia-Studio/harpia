import { execFileSync } from "node:child_process";
import { basename, resolve } from "node:path";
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

const rawPort = process.env.HARPIA_DEV_PORT?.trim();
const parsedPort = rawPort ? Number(rawPort) : 1420;
const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 1420;
const rawChannel = (process.env.HARPIA_CHANNEL ?? process.env.HARPIA_BUILD_CHANNEL ?? "prod").trim().toLowerCase();
const buildChannel = rawChannel === "dev" || rawChannel === "preview" ? rawChannel : "prod";

function readGitInfo(args: string[]): string | null {
  try {
    const out = execFileSync("git", args, {
      cwd: resolve(__dirname, "../.."),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

const repoRootDir = resolve(__dirname, "../..");
const devMeta = {
  channel: buildChannel,
  branch: process.env.HARPIA_DEV_BRANCH?.trim() || readGitInfo(["rev-parse", "--abbrev-ref", "HEAD"]),
  commit: process.env.HARPIA_DEV_COMMIT?.trim() || readGitInfo(["rev-parse", "--short", "HEAD"]),
  worktree: process.env.HARPIA_DEV_WORKTREE?.trim() || basename(repoRootDir),
  slot: Number(process.env.HARPIA_DEV_SLOT?.trim() || "1") || 1,
  port,
};

const studioRendererSrc = resolve(__dirname, "../../packages/studio-ui/src/renderer/src");
const nodeCryptoShim = resolve(__dirname, "../../packages/studio-ui/src/bridge/node-crypto-shim.ts");
const xtermLigaturesUmd = resolve(
  __dirname,
  "../../packages/studio-ui/node_modules/@xterm/addon-ligatures/lib/addon-ligatures.js"
);

function studioManualChunks(id: string): string | undefined {
  const normalized = id.replace(/\\/g, "/");
  // Keep Rollup/Vite runtime helpers out of lazy-only vendor chunks (otherwise main.js
  // statically imports 11MB vendor-diffs / vendor-tiptap just to read __vitePreload).
  if (
    normalized.includes("vite/preload-helper") ||
    normalized.includes("commonjsHelpers") ||
    normalized.includes("commonjs-dynamic-modules") ||
    normalized.includes("/node_modules/use-sync-external-store/")
  ) {
    return "vendor-react";
  }
  if (!normalized.includes("/node_modules/")) return undefined;
  if (normalized.includes("monaco-editor")) return "vendor-monaco";
  if (normalized.includes("@xterm/")) return "vendor-xterm";
  if (normalized.includes("@tiptap/") || normalized.includes("prosemirror-")) return "vendor-tiptap";
  if (
    normalized.includes("/shiki/") ||
    normalized.includes("@shikijs/") ||
    normalized.includes("@pierre/diffs") ||
    normalized.includes("@pierre/highlights")
  ) {
    return "vendor-diffs";
  }
  if (normalized.includes("pdfjs-dist")) return "vendor-pdfjs";
  if (normalized.includes("lucide-react")) return "vendor-icons";
  if (
    normalized.includes("/node_modules/react/") ||
    normalized.includes("/node_modules/react-dom/") ||
    normalized.includes("/node_modules/scheduler/")
  ) {
    return "vendor-react";
  }
  return undefined;
}

export default defineConfig({
  plugins: [harpiaBootSplashPlugin(), react(), tailwindcss()],
  clearScreen: false,
  define: {
    __HARPIA_CHANNEL__: JSON.stringify(buildChannel),
    __HARPIA_DEV_META__: JSON.stringify(devMeta),
    ORCA_BUILD_COMMIT: JSON.stringify(
      devMeta.branch && devMeta.commit ? `${devMeta.branch}@${devMeta.commit}` : `harpia-${buildChannel}`
    ),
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
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 4000,
    target: "es2020",
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        popout: resolve(__dirname, "popout.html"),
        space: resolve(__dirname, "space.html"),
      },
      output: {
        manualChunks: studioManualChunks,
      },
    },
  },
  worker: {
    format: "es",
  },
});
