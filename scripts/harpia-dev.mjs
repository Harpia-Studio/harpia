#!/usr/bin/env node
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");

function nonEmptyEnv(name) {
  const val = process.env[name];
  return val && val.trim() !== "" ? val.trim() : null;
}

function resolveWorktreeSlugAndHash(rootDir) {
  const slug =
    path
      .basename(rootDir)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "worktree";
  const hash = createHash("sha256").update(rootDir).digest("hex").slice(0, 8);
  return { slug, hash };
}

function resolveDynamicDevInstanceDir(rootDir, slug, hash) {
  const explicit = nonEmptyEnv("HARPIA_DEV_INSTANCE_DIR") ?? nonEmptyEnv("HARPIA_INSTANCE_DIR");
  if (explicit) return explicit;
  const baseDataDir =
    process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Application Support")
      : process.platform === "win32"
        ? (nonEmptyEnv("LOCALAPPDATA") ?? path.join(os.homedir(), "AppData", "Local"))
        : (nonEmptyEnv("XDG_DATA_HOME") ?? path.join(os.homedir(), ".local", "share"));
  return path.join(baseDataDir, "harpia-dev", `${slug}-${hash}`);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("failed to allocate ephemeral port")));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

function waitForHttp(url, viteProc, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const onError = (err) => finish(new Error(`Vite failed to spawn: ${err.message}`));
    const onExit = (code) =>
      finish(new Error(`Vite exited early with code ${code ?? "unknown"} before ${url} was ready`));

    const finish = (err) => {
      if (settled) return;
      settled = true;
      viteProc.off("error", onError);
      viteProc.off("exit", onExit);
      if (err) reject(err);
      else resolve();
    };

    viteProc.once("error", onError);
    viteProc.once("exit", onExit);

    const deadline = Date.now() + timeoutMs;
    const poll = async () => {
      while (!settled && Date.now() < deadline) {
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
          if (res.ok) {
            finish(null);
            return;
          }
        } catch {
          // retry until Vite is listening
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      finish(new Error(`Timed out waiting for dev server at ${url}`));
    };
    void poll();
  });
}

function killProcessTree(proc) {
  if (!proc || proc.killed || proc.pid === undefined) return;
  try {
    if (process.platform !== "win32") {
      process.kill(-proc.pid, "SIGTERM");
    } else {
      proc.kill("SIGTERM");
    }
  } catch {
    try {
      proc.kill("SIGTERM");
    } catch {
      // process already exited
    }
  }
}

async function main() {
  const { slug, hash } = resolveWorktreeSlugAndHash(repoRoot);
  const instanceDir = resolveDynamicDevInstanceDir(repoRoot, slug, hash);
  const dynamicIdentifier = `dev.getharpia.dev.${slug}.${hash}`;
  const devPort = await getFreePort();
  const devUrl = `http://127.0.0.1:${devPort}`;

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "harpia-dev-cfg-"));
  const dynamicOverlayPath = path.join(tempDir, "overlay.json");
  writeFileSync(
    dynamicOverlayPath,
    JSON.stringify({ identifier: dynamicIdentifier, build: { devUrl } }, null, 2)
  );

  console.log(`[harpia-dev] channel=dev`);
  console.log(`[harpia-dev] identifier=${dynamicIdentifier}`);
  console.log(`[harpia-dev] instanceDir=${instanceDir}`);
  console.log(`[harpia-dev] devUrl=${devUrl}`);

  const sharedEnv = {
    ...process.env,
    HARPIA_CHANNEL: "dev",
    HARPIA_BUILD_CHANNEL: "dev",
    HARPIA_DEV_INSTANCE_DIR: instanceDir,
    HARPIA_DEV_PORT: String(devPort),
  };

  const isWin = process.platform === "win32";
  const pnpmCmd = isWin ? "pnpm.cmd" : "pnpm";
  const viteProc = spawn(pnpmCmd, ["--filter", "@harpia/desktop", "dev"], {
    cwd: repoRoot,
    env: sharedEnv,
    stdio: "inherit",
    shell: isWin,
    detached: !isWin,
  });

  let tauriProc = null;
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    killProcessTree(tauriProc);
    killProcessTree(viteProc);
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // best-effort temp config cleanup
    }
  };

  const onSignal = (sig) => {
    cleanup();
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));

  try {
    await waitForHttp(devUrl, viteProc);
  } catch (err) {
    cleanup();
    throw err;
  }

  const tauriDir = path.join(repoRoot, "apps", "desktop", "src-tauri");
  const devOverlay = path.join(tauriDir, "tauri.dev.conf.json");

  tauriProc = spawn(
    pnpmCmd,
    [
      "exec",
      "tauri",
      "dev",
      "--no-dev-server-wait",
      "--config",
      devOverlay,
      "--config",
      dynamicOverlayPath,
    ],
    {
      cwd: tauriDir,
      env: sharedEnv,
      stdio: "inherit",
      shell: isWin,
      detached: !isWin,
    }
  );

  tauriProc.on("error", (err) => {
    console.error("[harpia-dev] failed to spawn tauri dev:", err.message);
    cleanup();
    process.exit(1);
  });

  tauriProc.on("exit", (code, signal) => {
    cleanup();
    if (signal) {
      process.exit(1);
    }
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error("[harpia-dev] failed:", err);
  process.exit(1);
});
