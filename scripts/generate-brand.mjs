#!/usr/bin/env node
/** Compiles all Harpia brand SVGs, favicons, desktop/mobile icons, and banners from packages/brand. */

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import {
  renderAppIconSvg,
  renderBannerSvg,
  renderFaviconSvg,
  renderLockupSvg,
  renderMarkSvg,
  renderOgCardSvg,
  renderTerminalMark,
  renderWordmarkSvg,
} from "../packages/brand/src/index.ts";

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const ROOT = NodePath.resolve(__dirname, "..");

const args = new Set(process.argv.slice(2));
const CHECK_MODE = args.has("--check");
const SVG_ONLY = args.has("--svg-only");
const ASCII_MODE = args.has("--ascii");

if (ASCII_MODE) {
  console.log(renderTerminalMark({ width: 38, color: true }));
  process.exit(0);
}

const SVG_OUTPUTS = [
  ["assets/brand/harpia-mark-dark.svg", renderMarkSvg({ theme: "dark", title: "Harpia Studio" })],
  ["assets/brand/harpia-mark-light.svg", renderMarkSvg({ theme: "light", title: "Harpia Studio" })],
  [
    "assets/brand/harpia-mark-transparent.svg",
    renderMarkSvg({ theme: "transparent", title: "Harpia Studio" }),
  ],
  [
    "assets/brand/harpia-mark-mono-light.svg",
    renderMarkSvg({ theme: "mono-light", title: "Harpia Studio" }),
  ],
  [
    "assets/brand/harpia-mark-mono-dark.svg",
    renderMarkSvg({ theme: "mono-dark", title: "Harpia Studio" }),
  ],
  [
    "assets/brand/harpia-mark-accent.svg",
    renderMarkSvg({ theme: "accent", title: "Harpia Studio" }),
  ],
  [
    "assets/brand/harpia-mark-blueprint.svg",
    renderMarkSvg({ theme: "dark", blueprint: true, title: "Harpia Studio Blueprint" }),
  ],
  ["assets/brand/harpia-wordmark-dark.svg", renderWordmarkSvg({ theme: "dark" })],
  ["assets/brand/harpia-wordmark-light.svg", renderWordmarkSvg({ theme: "light" })],
  ["assets/brand/harpia-lockup-dark.svg", renderLockupSvg({ theme: "dark" })],
  ["assets/brand/harpia-lockup-light.svg", renderLockupSvg({ theme: "light" })],
  ["assets/brand/harpia-banner.svg", renderBannerSvg({ theme: "dark" })],
  ["assets/brand/harpia-og.svg", renderOgCardSvg()],
  ["assets/brand/harpia-icon-prod.svg", renderAppIconSvg({ channel: "prod" })],
  ["assets/brand/harpia-icon-preview.svg", renderAppIconSvg({ channel: "preview" })],
  ["assets/brand/harpia-icon-dev.svg", renderAppIconSvg({ channel: "dev" })],
  [
    "assets/brand/harpia-icon-light.svg",
    renderMarkSvg({ theme: "light", cornerRadius: 210, title: "Harpia Light" }),
  ],
  [
    "assets/brand/harpia-icon-blueprint.svg",
    renderMarkSvg({ theme: "dark", blueprint: true, cornerRadius: 210, title: "Harpia Blueprint" }),
  ],
  ["assets/prod/logo.svg", renderMarkSvg({ theme: "transparent", title: "Harpia Studio" })],
  ["apps/web/public/favicon.svg", renderFaviconSvg("prod")],
  ["apps/web/public/favicon-preview.svg", renderFaviconSvg("preview")],
  ["apps/web/public/favicon-dev.svg", renderFaviconSvg("dev")],
];

let staleCount = 0;

for (const [relPath, content] of SVG_OUTPUTS) {
  const absPath = NodePath.resolve(ROOT, relPath);
  if (CHECK_MODE) {
    let existing = "";
    try {
      existing = NodeFS.readFileSync(absPath, "utf8");
    } catch {
      console.error(`MISSING: ${relPath}`);
      staleCount += 1;
      continue;
    }
    if (existing !== content) {
      console.error(`STALE:   ${relPath}`);
      staleCount += 1;
    }
  } else {
    NodeFS.mkdirSync(NodePath.dirname(absPath), { recursive: true });
    NodeFS.writeFileSync(absPath, content, "utf8");
    console.log(`svg  ${relPath} (${Buffer.byteLength(content, "utf8")} B)`);
  }
}

if (CHECK_MODE) {
  if (staleCount > 0) {
    console.error(
      `\nBrand check failed: ${staleCount} SVG asset(s) out of date. Run: vp run brand:build`,
    );
    process.exit(1);
  }
  console.log(`Brand check passed: all ${SVG_OUTPUTS.length} generated SVG assets match code.`);
  process.exit(0);
}

if (SVG_ONLY) {
  process.exit(0);
}

function hasMagick() {
  const res = NodeChildProcess.spawnSync("magick", ["-version"], { stdio: "ignore" });
  return res.status === 0;
}

function hasPyRsvg() {
  const res = NodeChildProcess.spawnSync(
    "python3",
    [
      "-c",
      "import gi; gi.require_version('Rsvg','2.0'); from gi.repository import Rsvg; import cairo",
    ],
    { stdio: "ignore" },
  );
  return res.status === 0;
}

const USE_RSVG = hasPyRsvg();
const HAS_MAGICK = hasMagick();

if (!USE_RSVG && !HAS_MAGICK) {
  console.warn(
    "WARN: Neither librsvg (python3 gi Rsvg+cairo) nor ImageMagick (`magick`) found; skipped PNG/ICO rasterization. SVGs are up to date.",
  );
  process.exit(0);
}

const PY_RSVG_SCRIPT = `
import sys, gi, cairo
gi.require_version('Rsvg', '2.0')
from gi.repository import Rsvg

src, dst, w, h = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
handle = Rsvg.Handle.new_from_file(src)
surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, w, h)
ctx = cairo.Context(surface)
viewport = Rsvg.Rectangle()
viewport.x = 0.0
viewport.y = 0.0
viewport.width = float(w)
viewport.height = float(h)
handle.render_document(ctx, viewport)
surface.write_to_png(dst)
`;

function rasterizePng(svgRelPath, outRelPath, width, height = width) {
  const src = NodePath.resolve(ROOT, svgRelPath);
  const dst = NodePath.resolve(ROOT, outRelPath);
  NodeFS.mkdirSync(NodePath.dirname(dst), { recursive: true });
  if (USE_RSVG) {
    NodeChildProcess.execFileSync("python3", [
      "-c",
      PY_RSVG_SCRIPT,
      src,
      dst,
      String(width),
      String(height),
    ]);
  } else {
    NodeChildProcess.execFileSync("magick", [
      "-background",
      "none",
      "-density",
      "288",
      src,
      "-resize",
      `${width}x${height}!`,
      "-strip",
      `PNG32:${dst}`,
    ]);
  }
  console.log(`png  ${outRelPath} (${width}x${height})`);
}

function rasterizeCenteredPng(svgRelPath, outRelPath, innerSize, canvasSize) {
  if (!HAS_MAGICK) return;
  const src = NodePath.resolve(ROOT, svgRelPath);
  const dst = NodePath.resolve(ROOT, outRelPath);
  NodeFS.mkdirSync(NodePath.dirname(dst), { recursive: true });
  NodeChildProcess.execFileSync("magick", [
    "-background",
    "none",
    "-density",
    "384",
    src,
    "-resize",
    `${innerSize}x${innerSize}`,
    "-gravity",
    "center",
    "-extent",
    `${canvasSize}x${canvasSize}`,
    "-strip",
    `PNG32:${dst}`,
  ]);
  console.log(`png  ${outRelPath} (${innerSize} in ${canvasSize}x${canvasSize})`);
}

function rasterizeIco(pngRelPath, outRelPath, sizes = "256,128,64,48,32,24,16") {
  if (!HAS_MAGICK) return;
  const src = NodePath.resolve(ROOT, pngRelPath);
  const dst = NodePath.resolve(ROOT, outRelPath);
  NodeFS.mkdirSync(NodePath.dirname(dst), { recursive: true });
  NodeChildProcess.execFileSync("magick", [src, "-define", `icon:auto-resize=${sizes}`, dst]);
  console.log(`ico  ${outRelPath}`);
}

const CHANNEL_TARGETS = [
  {
    svg: "assets/brand/harpia-icon-prod.svg",
    dir: "assets/prod",
    prefix: "black",
    webPrefix: "t3-black-web",
    winIco: "t3-black-windows.ico",
  },
  {
    svg: "assets/brand/harpia-icon-preview.svg",
    dir: "assets/nightly",
    prefix: "nightly",
    webPrefix: "nightly-web",
    winIco: "nightly-windows.ico",
  },
  {
    svg: "assets/brand/harpia-icon-dev.svg",
    dir: "assets/dev",
    prefix: "blueprint",
    webPrefix: "blueprint-web",
    winIco: "blueprint-windows.ico",
  },
];

for (const ch of CHANNEL_TARGETS) {
  rasterizePng(ch.svg, `${ch.dir}/${ch.prefix}-universal-1024.png`, 1024);
  rasterizePng(ch.svg, `${ch.dir}/${ch.prefix}-ios-1024.png`, 1024);
  rasterizeCenteredPng(ch.svg, `${ch.dir}/${ch.prefix}-macos-1024.png`, 824, 1024);
  rasterizePng(ch.svg, `${ch.dir}/${ch.webPrefix}-icon-512x512.png`, 512);
  rasterizePng(ch.svg, `${ch.dir}/${ch.webPrefix}-icon-192x192.png`, 192);
  rasterizePng(ch.svg, `${ch.dir}/${ch.webPrefix}-apple-touch-180.png`, 180);
  rasterizePng(ch.svg, `${ch.dir}/${ch.webPrefix}-favicon-32x32.png`, 32);
  rasterizePng(ch.svg, `${ch.dir}/${ch.webPrefix}-favicon-16x16.png`, 16);
  rasterizeIco(`${ch.dir}/${ch.prefix}-universal-1024.png`, `${ch.dir}/${ch.winIco}`);
  rasterizeIco(
    `${ch.dir}/${ch.prefix}-universal-1024.png`,
    `${ch.dir}/${ch.webPrefix}-favicon.ico`,
    "48,32,16",
  );
}

// Web public icons from prod channel
NodeFS.copyFileSync(
  NodePath.resolve(ROOT, "assets/prod/t3-black-web-icon-512x512.png"),
  NodePath.resolve(ROOT, "apps/web/public/icon-512x512.png"),
);
NodeFS.copyFileSync(
  NodePath.resolve(ROOT, "assets/prod/t3-black-web-icon-192x192.png"),
  NodePath.resolve(ROOT, "apps/web/public/icon-192x192.png"),
);
NodeFS.copyFileSync(
  NodePath.resolve(ROOT, "assets/prod/t3-black-web-apple-touch-180.png"),
  NodePath.resolve(ROOT, "apps/web/public/apple-touch-icon.png"),
);
NodeFS.copyFileSync(
  NodePath.resolve(ROOT, "assets/prod/t3-black-web-favicon-32x32.png"),
  NodePath.resolve(ROOT, "apps/web/public/favicon-32x32.png"),
);
NodeFS.copyFileSync(
  NodePath.resolve(ROOT, "assets/prod/t3-black-web-favicon-16x16.png"),
  NodePath.resolve(ROOT, "apps/web/public/favicon-16x16.png"),
);
NodeFS.copyFileSync(
  NodePath.resolve(ROOT, "assets/prod/t3-black-web-favicon.ico"),
  NodePath.resolve(ROOT, "apps/web/public/favicon.ico"),
);

// Mobile adaptive & notification icons
rasterizeCenteredPng(
  "assets/brand/harpia-mark-transparent.svg",
  "apps/mobile/assets/android-icon-foreground.png",
  640,
  1024,
);
rasterizeCenteredPng(
  "assets/brand/harpia-mark-mono-light.svg",
  "apps/mobile/assets/android-icon-mark.png",
  640,
  1024,
);
rasterizePng(
  "assets/brand/harpia-mark-mono-light.svg",
  "apps/mobile/assets/android-notification-icon.png",
  96,
);

// GitHub README hero banner + social preview PNGs
rasterizePng("assets/brand/harpia-banner.svg", "assets/harpia-banner.png", 1280, 360);
rasterizePng("assets/brand/harpia-og.svg", "assets/harpia-social-preview.png", 1280, 640);

console.log("\nBrand-as-Code build complete.");
