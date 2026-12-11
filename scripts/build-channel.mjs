#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VALID_CHANNELS = new Set(["prod", "preview", "dev"]);
const channel = (process.argv[2] ?? "").trim().toLowerCase();
const extraTauriArgs = process.argv.slice(3);

if (!VALID_CHANNELS.has(channel)) {
  console.error("Usage: node scripts/build-channel.mjs <prod|preview|dev> [extra tauri build args...]");
  process.exit(1);
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const tauriDir = path.join(repoRoot, "apps", "desktop", "src-tauri");
const overlayConfigName = `tauri.${channel}.conf.json`;
const overlayConfigPath = path.join(tauriDir, overlayConfigName);
const isWin = process.platform === "win32";

function quoteWindowsCmdArg(arg) {
  const str = String(arg);
  if (str.length === 0) return '""';
  if (!/[\s"&|<>^()%!]/.test(str)) return str;
  return `"${str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

function runPnpm(args, options) {
  if (!isWin) {
    return spawnSync("pnpm", args, { ...options, shell: false });
  }
  const comspec = process.env.ComSpec || "cmd.exe";
  const commandLine = ["pnpm.cmd", ...args].map(quoteWindowsCmdArg).join(" ");
  return spawnSync(comspec, ["/d", "/s", "/c", `"${commandLine}"`], {
    ...options,
    shell: false,
    windowsVerbatimArguments: true,
  });
}

function extractTargetArg(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--target" && i + 1 < args.length) {
      return args[i + 1].trim();
    }
    if (arg.startsWith("--target=")) {
      return arg.slice("--target=".length).trim();
    }
  }
  return null;
}

function resolveHostTriple() {
  const res = spawnSync("rustc", ["-vV"], {
    cwd: repoRoot,
    encoding: "utf8",
    shell: false,
  });
  if (res.error || res.status !== 0) {
    console.error("[harpia-build] Failed to resolve Rust host triple via `rustc -vV`.");
    process.exit(1);
  }
  const match = res.stdout.match(/^host:\s*(\S+)/m);
  if (!match) {
    console.error("[harpia-build] Could not parse `host:` triple from `rustc -vV`.");
    process.exit(1);
  }
  return match[1];
}

function buildAndStageCliSidecar(env) {
  const explicitTarget = extractTargetArg(extraTauriArgs);
  const targetTriple = explicitTarget || resolveHostTriple();
  const isWindowsTarget = targetTriple.includes("windows");
  const binExt = isWindowsTarget ? ".exe" : "";

  const cargoArgs = ["build", "--release", "-p", "harpia-cli"];
  if (explicitTarget) {
    cargoArgs.push("--target", explicitTarget);
  }

  console.log(`[harpia-build] Building harpia-cli sidecar (${targetTriple})...`);
  const cliBuild = spawnSync("cargo", cargoArgs, {
    cwd: repoRoot,
    env,
    stdio: "inherit",
    shell: false,
  });
  if (cliBuild.error) {
    console.error("[harpia-build] Failed to spawn cargo build for harpia-cli:", cliBuild.error.message);
    process.exit(1);
  }
  if (cliBuild.status !== 0) {
    process.exit(cliBuild.status ?? 1);
  }

  const targetRoot = env.CARGO_TARGET_DIR
    ? path.resolve(repoRoot, env.CARGO_TARGET_DIR)
    : path.join(repoRoot, "target");
  const builtCliPath = explicitTarget
    ? path.join(targetRoot, explicitTarget, "release", `harpia${binExt}`)
    : path.join(targetRoot, "release", `harpia${binExt}`);

  if (!fs.existsSync(builtCliPath)) {
    console.error(`[harpia-build] Built harpia-cli binary not found at ${builtCliPath}`);
    process.exit(1);
  }

  const binariesDir = path.join(tauriDir, "binaries");
  fs.mkdirSync(binariesDir, { recursive: true });
  const sidecarBaseName = channel === "preview" ? "harpia-preview-cli" : "harpia";
  const stagedCliPath = path.join(binariesDir, `${sidecarBaseName}-${targetTriple}${binExt}`);
  fs.copyFileSync(builtCliPath, stagedCliPath);
  if (!isWin) {
    fs.chmodSync(stagedCliPath, 0o755);
  }
  console.log(`[harpia-build] Staged ${sidecarBaseName} sidecar -> ${stagedCliPath}`);
}

const env = {
  ...process.env,
  HARPIA_CHANNEL: channel,
  HARPIA_BUILD_CHANNEL: channel,
  HARPIA_REQUIRE_SIDECAR: "1",
};

if (!fs.existsSync(overlayConfigPath)) {
  console.error(`[harpia-build] Channel config not found: ${overlayConfigPath}`);
  process.exit(1);
}

console.log(`[harpia-build] Building frontend for channel=${channel}...`);
const fe = runPnpm(["run", "build:desktop:frontend"], {
  cwd: repoRoot,
  env,
  stdio: "inherit",
});
if (fe.error) {
  console.error("[harpia-build] Failed to spawn frontend build:", fe.error.message);
  process.exit(1);
}
if (fe.status !== 0) {
  process.exit(fe.status ?? 1);
}

buildAndStageCliSidecar(env);

const stagedLegalFiles = [
  ["LICENSE", "LICENSE.txt"],
  ["NOTICE", "NOTICE.txt"],
  ["THIRD_PARTY_LICENSES.md", "THIRD_PARTY_LICENSES.txt"],
];
const createdLegalPaths = [];

try {
  for (const [srcRel, dstName] of stagedLegalFiles) {
    const src = path.join(repoRoot, srcRel);
    const dst = path.join(tauriDir, dstName);
    if (fs.existsSync(src)) {
      const existedBefore = fs.existsSync(dst);
      fs.copyFileSync(src, dst);
      if (!existedBefore) {
        createdLegalPaths.push(dst);
      }
    }
  }

  console.log(`[harpia-build] Building Tauri desktop bundle (${overlayConfigName})...`);
  const tauri = runPnpm(
    ["exec", "tauri", "build", "--config", overlayConfigName, ...extraTauriArgs],
    {
      cwd: tauriDir,
      env,
      stdio: "inherit",
    }
  );
  if (tauri.error) {
    console.error("[harpia-build] Failed to spawn tauri build:", tauri.error.message);
    process.exitCode = 1;
  } else {
    process.exitCode = tauri.status ?? 1;
  }
} finally {
  for (const dst of createdLegalPaths) {
    try {
      fs.rmSync(dst, { force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}
