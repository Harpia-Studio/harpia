// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Standalone non-Effect Harpia Collab Server OTA updater.
/* oxlint-disable effecttsgo/global-date -- Standalone non-Effect relay server uses native JS Date for OTA timestamps. */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const DEFAULT_OTA_MANIFEST_URL =
  "https://github.com/Harpia-Studio/harpia/releases/download/collab-server-latest/manifest.json";
const DEFAULT_OTA_INTERVAL_MS = 15 * 60 * 1000;
const MIN_OTA_INTERVAL_MS = 60 * 1000;
const MAX_TARBALL_BYTES = 32 * 1024 * 1024;
const KEEP_RELEASES = 3;

export interface OtaBuildInfo {
  readonly version: string;
  readonly sha: string;
  readonly shortSha: string;
  readonly builtAt: string | null;
}

export interface OtaManifest {
  readonly schemaVersion: 1;
  readonly version: string;
  readonly sha: string;
  readonly shortSha: string;
  readonly builtAt: string;
  readonly tarballUrl: string;
  readonly sha256: string;
}

export interface OtaStatus {
  readonly enabled: boolean;
  readonly autoApply: boolean;
  readonly installDir: string | null;
  readonly manifestUrl: string;
  readonly current: OtaBuildInfo;
  readonly latest: OtaManifest | null;
  readonly updateAvailable: boolean;
  readonly state: "idle" | "checking" | "applying" | "restarting" | "error";
  readonly lastCheckedAt: string | null;
  readonly lastError: string | null;
}

export interface OtaManagerOptions {
  readonly enabled?: boolean;
  readonly autoApply?: boolean;
  readonly installDir?: string;
  readonly manifestUrl?: string;
  readonly intervalMs?: number;
  readonly packageRoot?: string;
  readonly onRestartRequested?: () => void;
  readonly onLog?: (line: string) => void;
  readonly fetchImpl?: typeof fetch;
}

export function readCurrentBuildInfo(packageRoot: string): OtaBuildInfo {
  const buildMetaPath = NodePath.join(packageRoot, "ota-build.json");
  if (NodeFS.existsSync(buildMetaPath)) {
    try {
      const raw = JSON.parse(NodeFS.readFileSync(buildMetaPath, "utf8")) as Record<string, unknown>;
      if (typeof raw.version === "string" && typeof raw.sha === "string" && raw.sha.length > 0) {
        return {
          version: raw.version,
          sha: raw.sha,
          shortSha: typeof raw.shortSha === "string" ? raw.shortSha : raw.sha.slice(0, 7),
          builtAt: typeof raw.builtAt === "string" ? raw.builtAt : null,
        };
      }
    } catch {
      // Fall through to package.json
    }
  }

  let version = "0.1.0";
  const pkgPath = NodePath.join(packageRoot, "package.json");
  if (NodeFS.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(NodeFS.readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
      if (typeof pkg.version === "string" && pkg.version.trim()) {
        version = pkg.version.trim();
      }
    } catch {
      // keep fallback
    }
  }
  return {
    version,
    sha: "dev",
    shortSha: "dev",
    builtAt: null,
  };
}

export function parseOtaManifest(input: unknown): OtaManifest {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("Invalid OTA manifest: expected JSON object.");
  }
  const obj = input as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw new Error(`Unsupported OTA manifest schemaVersion: ${String(obj.schemaVersion)}`);
  }
  const version = typeof obj.version === "string" ? obj.version.trim() : "";
  const sha = typeof obj.sha === "string" ? obj.sha.trim() : "";
  const shortSha =
    typeof obj.shortSha === "string" && obj.shortSha.trim() ? obj.shortSha.trim() : sha.slice(0, 7);
  const builtAt = typeof obj.builtAt === "string" ? obj.builtAt.trim() : "";
  const tarballUrl = typeof obj.tarballUrl === "string" ? obj.tarballUrl.trim() : "";
  const sha256 = typeof obj.sha256 === "string" ? obj.sha256.trim().toLowerCase() : "";

  if (!version || !sha || !builtAt) {
    throw new Error("Invalid OTA manifest: missing version, sha, or builtAt.");
  }
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error("Invalid OTA manifest: sha256 must be a 64-char hex digest.");
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(tarballUrl);
  } catch {
    throw new Error("Invalid OTA manifest: malformed tarballUrl.");
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new Error("Invalid OTA manifest: tarballUrl must use http(s).");
  }
  return {
    schemaVersion: 1,
    version,
    sha,
    shortSha,
    builtAt,
    tarballUrl,
    sha256,
  };
}

export function isUpdateAvailable(current: OtaBuildInfo, manifest: OtaManifest): boolean {
  if (current.sha !== "dev") {
    return current.sha !== manifest.sha;
  }
  return current.version !== manifest.version || manifest.sha !== "dev";
}

function sanitizeReleaseId(manifest: OtaManifest): string {
  const safeVersion = manifest.version.replace(/[^a-zA-Z0-9._-]/g, "_");
  const safeSha = manifest.shortSha.replace(/[^a-zA-Z0-9_-]/g, "");
  return `${safeVersion}-${safeSha || "build"}`;
}

function atomicSymlink(target: string, linkPath: string): void {
  const tmpLink = `${linkPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    NodeFS.unlinkSync(tmpLink);
  } catch {
    // ignore
  }
  NodeFS.symlinkSync(target, tmpLink);
  NodeFS.renameSync(tmpLink, linkPath);
}

function resolveSymlinkIfExists(linkPath: string): string | null {
  try {
    return NodeFS.readlinkSync(linkPath);
  } catch {
    return null;
  }
}

export function confirmOtaBootHealthy(installDir: string | null | undefined): boolean {
  if (!installDir) return false;
  const markerPath = NodePath.join(installDir, "pending-verification.json");
  if (!NodeFS.existsSync(markerPath)) return false;
  try {
    NodeFS.unlinkSync(markerPath);
    return true;
  } catch {
    return false;
  }
}

export function rollbackIfPendingBootFailed(installDir: string): {
  readonly rolledBack: boolean;
  readonly restoredTarget: string | null;
} {
  const markerPath = NodePath.join(installDir, "pending-verification.json");
  if (!NodeFS.existsSync(markerPath)) {
    return { rolledBack: false, restoredTarget: null };
  }
  try {
    const marker = JSON.parse(NodeFS.readFileSync(markerPath, "utf8")) as {
      readonly previousTarget?: string | null;
      readonly attempts?: number;
    };
    const attempts = typeof marker.attempts === "number" ? marker.attempts : 0;
    if (attempts === 0) {
      // First boot attempt of the new release: increment attempts and let it boot.
      NodeFS.writeFileSync(
        markerPath,
        JSON.stringify(
          { ...marker, attempts: 1, lastAttemptAt: new Date().toISOString() },
          null,
          2,
        ),
        "utf8",
      );
      return { rolledBack: false, restoredTarget: null };
    }
    // Previous boot attempt never cleared pending-verification.json -> rollback!
    const currentLink = NodePath.join(installDir, "current");
    const previousTarget =
      typeof marker.previousTarget === "string" && marker.previousTarget.length > 0
        ? marker.previousTarget
        : resolveSymlinkIfExists(NodePath.join(installDir, "previous"));
    if (previousTarget && NodeFS.existsSync(previousTarget)) {
      atomicSymlink(previousTarget, currentLink);
      NodeFS.unlinkSync(markerPath);
      return { rolledBack: true, restoredTarget: previousTarget };
    }
    NodeFS.unlinkSync(markerPath);
    return { rolledBack: false, restoredTarget: null };
  } catch {
    return { rolledBack: false, restoredTarget: null };
  }
}

export class CollabOtaManager {
  private readonly enabled: boolean;
  private readonly autoApply: boolean;
  private readonly installDir: string | null;
  private readonly manifestUrl: string;
  private readonly intervalMs: number;
  private readonly current: OtaBuildInfo;
  private readonly onRestartRequested: (() => void) | undefined;
  private readonly onLog: ((line: string) => void) | undefined;
  private readonly fetchImpl: typeof fetch;

  private latest: OtaManifest | null = null;
  private state: OtaStatus["state"] = "idle";
  private lastCheckedAt: string | null = null;
  private lastError: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<OtaStatus> | null = null;

  constructor(options: OtaManagerOptions = {}) {
    const packageRoot = options.packageRoot ?? NodePath.resolve(import.meta.dirname, "..");
    this.enabled = options.enabled ?? false;
    this.autoApply = options.autoApply ?? true;
    this.installDir = options.installDir ? NodePath.resolve(options.installDir) : null;
    this.manifestUrl = options.manifestUrl ?? DEFAULT_OTA_MANIFEST_URL;
    this.intervalMs = Math.max(MIN_OTA_INTERVAL_MS, options.intervalMs ?? DEFAULT_OTA_INTERVAL_MS);
    this.current = readCurrentBuildInfo(packageRoot);
    this.onRestartRequested = options.onRestartRequested;
    this.onLog = options.onLog;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  getBuildInfo(): OtaBuildInfo {
    return this.current;
  }

  getStatus(): OtaStatus {
    return {
      enabled: this.enabled,
      autoApply: this.autoApply,
      installDir: this.installDir,
      manifestUrl: this.manifestUrl,
      current: this.current,
      latest: this.latest,
      updateAvailable: this.latest ? isUpdateAvailable(this.current, this.latest) : false,
      state: this.state,
      lastCheckedAt: this.lastCheckedAt,
      lastError: this.lastError,
    };
  }

  start(): void {
    if (confirmOtaBootHealthy(this.installDir)) {
      this.log(`OTA boot verified healthy (${this.current.version} @ ${this.current.shortSha}).`);
    }
    if (!this.enabled) return;
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.checkAndMaybeApply();
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async checkForUpdate(): Promise<OtaStatus> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.doCheck().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  async applyLatestUpdate(options?: { readonly force?: boolean }): Promise<OtaStatus> {
    if (!this.installDir) {
      throw new Error("OTA installDir is not configured (set HARPIA_COLLAB_OTA_INSTALL_DIR).");
    }
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.doApply(options?.force ?? false).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async checkAndMaybeApply(): Promise<void> {
    const status = await this.checkForUpdate();
    if (this.autoApply && this.installDir && status.updateAvailable && status.state === "idle") {
      try {
        await this.applyLatestUpdate();
      } catch (error) {
        this.log(
          `OTA auto-apply failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  private async doCheck(): Promise<OtaStatus> {
    this.state = "checking";
    this.lastError = null;
    try {
      const response = await this.fetchImpl(this.manifestUrl, {
        headers: { accept: "application/json", "user-agent": "harpia-collab-server-ota" },
      });
      if (!response.ok) {
        throw new Error(`Manifest fetch failed with HTTP ${response.status}.`);
      }
      const json: unknown = await response.json();
      this.latest = parseOtaManifest(json);
      this.lastCheckedAt = new Date().toISOString();
      this.state = "idle";
      return this.getStatus();
    } catch (error) {
      this.lastCheckedAt = new Date().toISOString();
      this.lastError = error instanceof Error ? error.message : String(error);
      this.state = "error";
      return this.getStatus();
    }
  }

  private async doApply(force: boolean): Promise<OtaStatus> {
    const installDir = this.installDir;
    if (!installDir) {
      throw new Error("OTA installDir is not configured.");
    }
    const checked = await this.doCheck();
    if (!this.latest) {
      return checked;
    }
    if (!force && !isUpdateAvailable(this.current, this.latest)) {
      return checked;
    }

    const manifest = this.latest;
    this.state = "applying";
    this.lastError = null;

    const releaseId = sanitizeReleaseId(manifest);
    const releasesDir = NodePath.join(installDir, "releases");
    const tmpDir = NodePath.join(installDir, "tmp");
    const targetDir = NodePath.join(releasesDir, releaseId);
    const tarballPath = NodePath.join(tmpDir, `${releaseId}-${Date.now()}.tar.gz`);

    NodeFS.mkdirSync(releasesDir, { recursive: true });
    NodeFS.mkdirSync(tmpDir, { recursive: true });

    try {
      this.log(`Downloading OTA release ${releaseId} from ${manifest.tarballUrl}`);
      const res = await this.fetchImpl(manifest.tarballUrl, {
        headers: { "user-agent": "harpia-collab-server-ota" },
      });
      if (!res.ok) {
        throw new Error(`Tarball download failed with HTTP ${res.status}.`);
      }
      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.byteLength === 0 || buffer.byteLength > MAX_TARBALL_BYTES) {
        throw new Error(`Unexpected tarball size: ${buffer.byteLength} bytes.`);
      }

      const actualSha256 = NodeCrypto.createHash("sha256").update(buffer).digest("hex");
      if (actualSha256 !== manifest.sha256) {
        throw new Error(
          `SHA-256 mismatch: expected ${manifest.sha256}, got ${actualSha256}. Aborting update.`,
        );
      }

      NodeFS.writeFileSync(tarballPath, buffer);

      const stagingDir = NodePath.join(tmpDir, `stage-${releaseId}-${Date.now()}`);
      NodeFS.mkdirSync(stagingDir, { recursive: true });
      NodeChildProcess.execFileSync("tar", ["-xzf", tarballPath, "-C", stagingDir], {
        stdio: "pipe",
      });

      const stagedBin = NodePath.join(stagingDir, "src", "bin.ts");
      const stagedServer = NodePath.join(stagingDir, "src", "server.ts");
      if (!NodeFS.existsSync(stagedBin) || !NodeFS.existsSync(stagedServer)) {
        throw new Error("Extracted release is missing src/bin.ts or src/server.ts.");
      }

      // Syntax smoke check before switching symlinks.
      NodeChildProcess.execFileSync(process.execPath, ["--check", stagedBin], {
        stdio: "pipe",
      });

      if (NodeFS.existsSync(targetDir)) {
        NodeFS.rmSync(targetDir, { recursive: true, force: true });
      }
      NodeFS.renameSync(stagingDir, targetDir);

      const currentLink = NodePath.join(installDir, "current");
      const previousLink = NodePath.join(installDir, "previous");
      const previousTarget = resolveSymlinkIfExists(currentLink);

      if (previousTarget && previousTarget !== targetDir) {
        atomicSymlink(previousTarget, previousLink);
      }

      const markerPath = NodePath.join(installDir, "pending-verification.json");
      NodeFS.writeFileSync(
        markerPath,
        JSON.stringify(
          {
            targetRelease: releaseId,
            targetDir,
            previousTarget,
            attempts: 0,
            stagedAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        "utf8",
      );

      atomicSymlink(targetDir, currentLink);
      this.pruneOldReleases(
        releasesDir,
        new Set([targetDir, previousTarget].filter(Boolean) as string[]),
      );

      this.state = "restarting";
      this.log(`OTA release ${releaseId} staged and linked. Requesting graceful restart.`);
      if (this.onRestartRequested) {
        const restart = this.onRestartRequested;
        setTimeout(restart, 250).unref();
      }
      return this.getStatus();
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.state = "error";
      throw error;
    } finally {
      try {
        NodeFS.rmSync(tarballPath, { force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  }

  private pruneOldReleases(releasesDir: string, keepPaths: ReadonlySet<string>): void {
    try {
      const entries = NodeFS.readdirSync(releasesDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => {
          const full = NodePath.join(releasesDir, d.name);
          const stat = NodeFS.statSync(full);
          return { full, mtimeMs: stat.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      for (const entry of entries.slice(KEEP_RELEASES)) {
        if (!keepPaths.has(entry.full)) {
          NodeFS.rmSync(entry.full, { recursive: true, force: true });
        }
      }
    } catch {
      // ignore pruning errors
    }
  }

  private log(line: string): void {
    if (this.onLog) {
      this.onLog(`[OTA] ${line}`);
    }
  }
}
