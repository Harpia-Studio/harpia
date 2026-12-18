// oxlint-disable effecttsgo/node-builtin-import -- Electron adapter boundary for macOS unsigned self-updates.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export interface MacUpdaterInternals {
  readonly app: { quit: () => void };
  readonly _logger: {
    info: (message: string) => void;
    warn: (message: string) => void;
    error: (message: string) => void;
  };
  dispatchUpdateDownloaded: (event: unknown) => void;
  updateDownloaded: (
    zipFileInfo: unknown,
    event: { readonly downloadedFile: string },
  ) => Promise<Array<string>>;
}

/**
 * Resolves the enclosing `.app` bundle path from an Electron `process.execPath`,
 * e.g. `/Applications/Harpia.app/Contents/MacOS/Harpia` -> `/Applications/Harpia.app`.
 */
export function resolveMacAppBundlePath(execPath: string): string | null {
  const normalized = NodePath.posix.normalize(execPath);
  const marker = ".app/Contents/MacOS/";
  const idx = normalized.indexOf(marker);
  if (idx <= 0) return null;
  return normalized.slice(0, idx + ".app".length);
}

/**
 * Parses `codesign -dvv` output to detect unsigned or ad-hoc signed macOS apps,
 * which Squirrel.Mac refuses to update in place.
 */
export function isAdHocOrUnsignedCodesignOutput(output: string): boolean {
  if (/^Authority=/m.test(output)) {
    return false;
  }
  return /Signature=adhoc|code object is not signed at all/i.test(output);
}

export function isUnsupportedMacUpdateLocation(appBundlePath: string): boolean {
  return appBundlePath.startsWith("/Volumes/") || appBundlePath.includes("/AppTranslocation/");
}

export function isMacAppUnsigned(appBundlePath: string): boolean {
  const result = NodeChildProcess.spawnSync("codesign", ["-dvv", appBundlePath], {
    encoding: "utf8",
    timeout: 5_000,
  });
  const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  return isAdHocOrUnsignedCodesignOutput(combined);
}

// Paths arrive via positional args ($1..$5) so spaces/special chars are never shell-interpolated.
export const MAC_SWAP_AND_RELAUNCH_SCRIPT = `
set -eu
OLD_PID="$1"
TARGET_APP="$2"
STAGED_APP="$3"
STAGING_DIR="$4"
RELAUNCH="$5"
BACKUP_APP="\${TARGET_APP}.harpia-update-backup.$$"
trap 'rm -rf "$STAGING_DIR" || true' EXIT

# Wait up to 30s for the running app process to exit.
i=0
while [ "$i" -lt 150 ]; do
  if ! kill -0 "$OLD_PID" 2>/dev/null; then
    break
  fi
  sleep 0.2
  i=$((i + 1))
done

if kill -0 "$OLD_PID" 2>/dev/null; then
  exit 1
fi

rm -rf "$BACKUP_APP"
mv "$TARGET_APP" "$BACKUP_APP"
if ! mv "$STAGED_APP" "$TARGET_APP"; then
  rm -rf "$TARGET_APP" || true
  mv "$BACKUP_APP" "$TARGET_APP" || true
  exit 1
fi

rm -rf "$BACKUP_APP" || true

if [ "$RELAUNCH" = "1" ]; then
  open -n "$TARGET_APP" >/dev/null 2>&1 || open "$TARGET_APP" >/dev/null 2>&1 || true
fi
`.trim();

function execFileAsync(
  file: string,
  args: ReadonlyArray<string>,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(file, [...args], { encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`${file} ${args.join(" ")} failed: ${stderr || error.message}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function findExtractedAppBundle(stagingDir: string): string | null {
  const entries = NodeFS.readdirSync(stagingDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.endsWith(".app")) continue;
    const candidate = NodePath.join(stagingDir, entry.name);
    if (NodeFS.existsSync(NodePath.join(candidate, "Contents", "MacOS"))) {
      return candidate;
    }
  }
  return null;
}

export async function installUnsignedMacUpdate(options: {
  readonly updater: MacUpdaterInternals;
  readonly downloadedZipPath: string;
  readonly appBundlePath: string;
  readonly isForceRunAfter: boolean;
}): Promise<void> {
  const { updater, downloadedZipPath, appBundlePath, isForceRunAfter } = options;

  if (!NodeFS.existsSync(downloadedZipPath)) {
    throw new Error(`Downloaded update archive not found: ${downloadedZipPath}`);
  }
  if (isUnsupportedMacUpdateLocation(appBundlePath)) {
    throw new Error("Move Harpia.app to /Applications before installing updates.");
  }

  const parentDir = NodePath.dirname(appBundlePath);
  try {
    NodeFS.accessSync(parentDir, NodeFS.constants.W_OK);
  } catch {
    throw new Error(
      `Cannot write to ${parentDir}. Move Harpia.app to a writable Applications folder before updating.`,
    );
  }

  // Stage in the same filesystem as the target app when possible so `mv` is atomic.
  const stagingBase = parentDir;
  let stagingDir: string;
  try {
    stagingDir = NodeFS.mkdtempSync(NodePath.join(stagingBase, ".harpia-update-"));
  } catch {
    stagingDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "harpia-update-"));
  }

  try {
    updater._logger.info(`Extracting unsigned macOS update from ${downloadedZipPath}`);
    await execFileAsync("ditto", ["-xk", downloadedZipPath, stagingDir]);

    const stagedAppPath = findExtractedAppBundle(stagingDir);
    if (!stagedAppPath) {
      throw new Error("Update archive did not contain a valid macOS .app bundle.");
    }

    // Best-effort quarantine removal so macOS does not block relaunching the updated ad-hoc app.
    await execFileAsync("xattr", ["-dr", "com.apple.quarantine", stagedAppPath]).catch(
      () => undefined,
    );

    const child = NodeChildProcess.spawn(
      "/bin/sh",
      [
        "-c",
        MAC_SWAP_AND_RELAUNCH_SCRIPT,
        "harpia-mac-updater",
        String(process.pid),
        appBundlePath,
        stagedAppPath,
        stagingDir,
        isForceRunAfter ? "1" : "0",
      ],
      {
        detached: true,
        stdio: "ignore",
      },
    );
    child.unref();

    updater._logger.info(
      `Spawned unsigned macOS update swap helper (pid=${child.pid ?? "unknown"}); quitting app.`,
    );
    updater.app.quit();
  } catch (error) {
    NodeFS.rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }
}
