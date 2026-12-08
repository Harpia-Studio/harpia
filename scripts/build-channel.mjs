#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VALID_CHANNELS = new Set(["prod", "preview", "dev"]);
const channel = (process.argv[2] ?? "").trim().toLowerCase();

if (!VALID_CHANNELS.has(channel)) {
  console.error("Usage: node scripts/build-channel.mjs <prod|preview|dev>");
  process.exit(1);
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const tauriDir = path.join(repoRoot, "apps", "desktop", "src-tauri");
const overlayConfig = path.join(tauriDir, `tauri.${channel}.conf.json`);
const isWin = process.platform === "win32";
const pnpmCmd = isWin ? "pnpm.cmd" : "pnpm";

const env = {
  ...process.env,
  HARPIA_CHANNEL: channel,
  HARPIA_BUILD_CHANNEL: channel,
};

console.log(`[harpia-build] Building frontend for channel=${channel}...`);
const fe = spawnSync(pnpmCmd, ["run", "build:desktop:frontend"], {
  cwd: repoRoot,
  env,
  stdio: "inherit",
  shell: isWin,
});
if (fe.error) {
  console.error("[harpia-build] Failed to spawn frontend build:", fe.error.message);
  process.exit(1);
}
if (fe.status !== 0) {
  process.exit(fe.status ?? 1);
}

console.log(`[harpia-build] Building Tauri desktop bundle (${overlayConfig})...`);
const tauri = spawnSync(
  pnpmCmd,
  ["exec", "tauri", "build", "--config", overlayConfig],
  {
    cwd: tauriDir,
    env,
    stdio: "inherit",
    shell: isWin,
  }
);
if (tauri.error) {
  console.error("[harpia-build] Failed to spawn tauri build:", tauri.error.message);
  process.exit(1);
}
process.exit(tauri.status ?? 1);
