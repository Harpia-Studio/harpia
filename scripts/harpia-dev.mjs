#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function readGitValue(args) {
  try {
    const out = execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

function allocateDevInstanceSlot(baseDir, forceNewInstance) {
  for (let slot = 1; slot <= 99; slot += 1) {
    const dir = slot === 1 ? baseDir : `${baseDir}-${slot}`;
    const pidFile = path.join(dir, "dev-instance.pid");
    if (forceNewInstance && slot === 1 && existsSync(dir)) {
      continue;
    }
    if (existsSync(pidFile)) {
      const existingPid = Number(readFileSync(pidFile, "utf8").trim());
      if (isPidAlive(existingPid)) {
        continue;
      }
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(pidFile, `${process.pid}\n`, "utf8");
    return { slot, instanceDir: dir, pidFile };
  }
  throw new Error("Unable to allocate a free Harpia Dev instance slot (slots 1..99 busy)");
}

async function main() {
  const { slug, hash } = resolveWorktreeSlugAndHash(repoRoot);
  const baseInstanceDir = resolveDynamicDevInstanceDir(repoRoot, slug, hash);
  const forceNew =
    process.argv.includes("--new") ||
    process.argv.includes("--new-instance") ||
    nonEmptyEnv("HARPIA_DEV_NEW_INSTANCE") === "1";
  const { slot, instanceDir, pidFile } = allocateDevInstanceSlot(baseInstanceDir, forceNew);

  const gitBranch =
    nonEmptyEnv("HARPIA_DEV_BRANCH") ??
    readGitValue(["rev-parse", "--abbrev-ref", "HEAD"]) ??
    slug;
  const gitCommit =
    nonEmptyEnv("HARPIA_DEV_COMMIT") ??
    readGitValue(["rev-parse", "--short", "HEAD"]) ??
    "dev";

  const slotSuffix = slot > 1 ? `.i${slot}` : "";
  const dynamicIdentifier = `dev.getharpia.dev.${slug}.${hash}${slotSuffix}`;
  const devPort = await getFreePort();
  const devUrl = `http://127.0.0.1:${devPort}`;
  const windowTitle =
    slot > 1
      ? `Harpia Dev - ${gitBranch} @ ${gitCommit} (#${slot})`
      : `Harpia Dev - ${gitBranch} @ ${gitCommit}`;

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "harpia-dev-cfg-"));
  const dynamicOverlayPath = path.join(tempDir, "overlay.json");
  writeFileSync(
    dynamicOverlayPath,
    JSON.stringify(
      {
        identifier: dynamicIdentifier,
        build: { devUrl },
        app: {
          windows: [
            {
              label: "main",
              title: windowTitle,
            },
          ],
        },
      },
      null,
      2
    )
  );

  console.log(`[harpia-dev] channel=dev`);
  console.log(`[harpia-dev] branch=${gitBranch} commit=${gitCommit} worktree=${slug} slot=#${slot}`);
  console.log(`[harpia-dev] identifier=${dynamicIdentifier}`);
  console.log(`[harpia-dev] instanceDir=${instanceDir}`);
  console.log(`[harpia-dev] devUrl=${devUrl}`);

  const sharedEnv = {
    ...process.env,
    HARPIA_CHANNEL: "dev",
    HARPIA_BUILD_CHANNEL: "dev",
    HARPIA_DEV_INSTANCE_DIR: instanceDir,
    HARPIA_DEV_PORT: String(devPort),
    HARPIA_DEV_BRANCH: gitBranch,
    HARPIA_DEV_COMMIT: gitCommit,
    HARPIA_DEV_WORKTREE: slug,
    HARPIA_DEV_SLOT: String(slot),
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
    try {
      rmSync(pidFile, { force: true });
    } catch {
      // best-effort pid file cleanup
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
