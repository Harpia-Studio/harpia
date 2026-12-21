import {
  type CodeGraphActionResult,
  type CodeGraphBinaryStatus,
  type CodeGraphCancelQueueInput,
  type CodeGraphCancelQueueResult,
  type CodeGraphCheckStatusInput,
  CodeGraphConfig,
  CodeGraphError,
  type CodeGraphExploreMetadata,
  type CodeGraphIndexInput,
  type CodeGraphInstallBinaryInput,
  type CodeGraphProjectSummary,
  type CodeGraphRemoveIndexInput,
  type CodeGraphRemoveIndexResult,
  type CodeGraphRepoIndexEntry,
  type CodeGraphRepoIndexState,
  type CodeGraphSnapshot,
  type CodeGraphStatusEvent,
  type CodeGraphStatusPhase,
  type CodeGraphSyncInput,
  type CodeGraphUpdateConfigInput,
  type ProjectId,
  type ProjectTrackedFolder,
  type TaskFolder,
} from "@harpia/contracts";
import { writeFileStringAtomically } from "@harpia/shared/atomicWrite";
import * as HostProcess from "@harpia/shared/HostProcess";
import { expandHomePath } from "@harpia/provider-core/server/pathExpansion";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import { projectFolders, projectGitRepositories } from "../workspace/WorkspaceFolders.ts";

const DEFAULT_EXPLORE_TIMEOUT_MS = 15_000;
const DEFAULT_INDEX_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_EXPLORE_MAX_OUTPUT_BYTES = 32 * 1024;
const DEFAULT_EXPLORE_MAX_FILES = 8;
const DEFAULT_INDEX_MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_STATUS_CHECK_TIMEOUT_MS = 10_000;
const DEFAULT_DRAIN_WAIT_MS = 5_000;
const DEFAULT_INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_RELEASE_API_URL =
  "https://api.github.com/repos/colbymchenry/codegraph/releases/latest";

const DEFAULT_CONFIG: CodeGraphConfig = {
  enabled: false,
  binaryPath: null,
  parseWorkers: 2,
  noParallelResolve: true,
  maxConcurrentIndexJobs: 1,
  worktreeMode: "base_repo",
};

const PersistedCodeGraphConfig = Schema.Struct({
  version: Schema.Literal(1),
  enabled: Schema.Boolean,
  binaryPath: Schema.NullOr(Schema.String),
  parseWorkers: Schema.Number,
  noParallelResolve: Schema.Boolean,
  maxConcurrentIndexJobs: Schema.Union([Schema.Literal(1), Schema.Literal(2)]),
  worktreeMode: Schema.Literals(["base_repo", "isolated"]),
});
type PersistedCodeGraphConfig = typeof PersistedCodeGraphConfig.Type;

const decodePersistedConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedCodeGraphConfig),
);
const encodePersistedConfig = Schema.encodeEffect(Schema.fromJsonString(PersistedCodeGraphConfig));
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const GitHubReleaseAsset = Schema.Struct({
  name: Schema.String,
  browser_download_url: Schema.String,
});

const GitHubReleaseResponse = Schema.Struct({
  tag_name: Schema.optional(Schema.String),
  assets: Schema.Array(GitHubReleaseAsset),
});

const decodeGitHubRelease = Schema.decodeUnknownEffect(
  Schema.fromJsonString(GitHubReleaseResponse),
);

export interface CodeGraphExploreInput {
  readonly query: string;
  readonly repoPath?: string | undefined;
  readonly cwd?: string | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly maxFiles?: number | undefined;
}

export interface CodeGraphExploreResult {
  readonly output: string;
  readonly repoPath: string;
  readonly truncated: boolean;
  readonly metadata: CodeGraphExploreMetadata;
}

export interface CodeGraphServiceOptions {
  readonly exploreTimeoutMs?: number | undefined;
  readonly indexTimeoutMs?: number | undefined;
  readonly exploreMaxOutputBytes?: number | undefined;
  readonly indexMaxOutputBytes?: number | undefined;
  readonly releaseApiUrl?: string | undefined;
}

interface RepoRuntimeState {
  state: "error" | "ready" | null;
  nodeCount: number | null;
  edgeCount: number | null;
  lastIndexedAt: string | null;
  lastError: string | null;
}

interface QueuedJob {
  readonly canonicalPath: string;
  readonly kind: "index" | "sync";
}

interface ActiveJob {
  readonly canonicalPath: string;
  readonly kind: "index" | "sync";
  readonly fiber: Fiber.Fiber<void, never>;
}

interface WorktreeInfo {
  readonly isWorktree: boolean;
  readonly baseRepoPath: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function sanitizeBinaryPath(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  return trimmed;
}

function parseVersionOutput(stdout: string): string | null {
  const firstLine = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) return null;
  const semver = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(firstLine);
  return semver?.[1] ?? firstLine;
}

function buildSubprocessEnv(
  baseEnv: NodeJS.ProcessEnv,
  config: CodeGraphConfig,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    CODEGRAPH_NO_DOWNLOAD: "1",
    CODEGRAPH_TELEMETRY: "0",
    DO_NOT_TRACK: "1",
    CODEGRAPH_NO_UPDATE_CHECK: "1",
    CODEGRAPH_PARSE_WORKERS: String(config.parseWorkers),
  };
  if (config.noParallelResolve) {
    env.CODEGRAPH_NO_PARALLEL_RESOLVE = "1";
  } else {
    delete env.CODEGRAPH_NO_PARALLEL_RESOLVE;
  }
  return env;
}

function platformTargetKey(platform: NodeJS.Platform, arch: string): string | null {
  const normalizedArch = arch === "arm64" || arch === "x64" ? arch : null;
  if (normalizedArch === null) return null;
  if (platform === "darwin" || platform === "linux" || platform === "win32") {
    return `${platform}-${normalizedArch}`;
  }
  return null;
}

function platformAssetMatchers(targetKey: string): ReadonlyArray<string> {
  switch (targetKey) {
    case "darwin-arm64":
      return ["darwin-arm64", "aarch64-apple-darwin"];
    case "darwin-x64":
      return ["darwin-x64", "x86_64-apple-darwin"];
    case "linux-arm64":
      return ["linux-arm64", "aarch64-unknown-linux"];
    case "linux-x64":
      return ["linux-x64", "x86_64-unknown-linux"];
    case "win32-arm64":
      return ["win32-arm64", "aarch64-pc-windows"];
    case "win32-x64":
      return ["win32-x64", "x86_64-pc-windows"];
    default:
      return [];
  }
}

function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*([a-fA-F0-9]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (match === null) continue;
    const hash = match[1]!.toLowerCase();
    const rawName = match[2]!.trim();
    const baseName = rawName.split(/[\\/]/).at(-1) ?? rawName;
    map.set(rawName, hash);
    map.set(baseName, hash);
  }
  return map;
}

function truncateUtf8Bytes(
  value: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  const buf = Buffer.from(value, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text: value, truncated: false };
  }
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

function isUnsafeArchiveEntry(rawEntry: string): boolean {
  const entry = rawEntry.replace(/\r$/, "");
  if (entry.length === 0) return false;
  if (entry.startsWith("/") || entry.startsWith("\\")) return true;
  if (/^[A-Za-z]:/.test(entry)) return true;
  const segments = entry.split(/[\\/]+/);
  return segments.includes("..");
}

function sha256Hex(bytes: Uint8Array): Effect.Effect<string, CodeGraphError> {
  return Effect.tryPromise({
    try: async () => {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    },
    catch: () =>
      new CodeGraphError({
        code: "install_failed",
        detail: "Failed to compute SHA-256 checksum for downloaded archive.",
      }),
  });
}

function statusEventsEqual(left: CodeGraphStatusEvent, right: CodeGraphStatusEvent): boolean {
  return (
    left.phase === right.phase &&
    left.activeRepoPath === right.activeRepoPath &&
    left.queueLength === right.queueLength &&
    left.indexedRepoCount === right.indexedRepoCount &&
    left.lastError === right.lastError &&
    left.queuedRepoPaths.length === right.queuedRepoPaths.length &&
    left.queuedRepoPaths.every((entry, idx) => entry === right.queuedRepoPaths[idx])
  );
}

export class CodeGraphService extends Context.Service<
  CodeGraphService,
  {
    readonly getSnapshot: () => Effect.Effect<CodeGraphSnapshot, CodeGraphError>;
    readonly updateConfig: (
      input: CodeGraphUpdateConfigInput,
    ) => Effect.Effect<CodeGraphSnapshot, CodeGraphError>;
    readonly checkStatus: (
      input?: CodeGraphCheckStatusInput,
    ) => Effect.Effect<CodeGraphSnapshot, CodeGraphError>;
    readonly installBinary: (
      input?: CodeGraphInstallBinaryInput,
    ) => Effect.Effect<CodeGraphSnapshot, CodeGraphError>;
    readonly index: (
      input?: CodeGraphIndexInput,
    ) => Effect.Effect<CodeGraphActionResult, CodeGraphError>;
    readonly sync: (
      input?: CodeGraphSyncInput,
    ) => Effect.Effect<CodeGraphActionResult, CodeGraphError>;
    readonly cancelQueue: (
      input?: CodeGraphCancelQueueInput,
    ) => Effect.Effect<CodeGraphCancelQueueResult, CodeGraphError>;
    readonly removeIndex: (
      input?: CodeGraphRemoveIndexInput,
    ) => Effect.Effect<CodeGraphRemoveIndexResult, CodeGraphError>;
    readonly subscribeStatus: () => Stream.Stream<CodeGraphStatusEvent, CodeGraphError>;
    readonly explore: (
      input: CodeGraphExploreInput,
    ) => Effect.Effect<CodeGraphExploreResult, CodeGraphError>;
    readonly drainAndCancelForPath: (worktreePath: string) => Effect.Effect<void>;
    readonly isEnabled: () => Effect.Effect<boolean>;
  }
>()("harpia/codegraph/CodeGraphService") {}

const make = Effect.fn("CodeGraphService.make")(function* (options: CodeGraphServiceOptions = {}) {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serviceScope = yield* Scope.Scope;
  const existingRunner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
  const runner = Option.isSome(existingRunner) ? existingRunner.value : yield* ProcessRunner.make();
  const httpClientOption = yield* Effect.serviceOption(HttpClient.HttpClient);
  const projectStoreOption = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const taskFolderStoreOption = yield* Effect.serviceOption(TaskFolderStore.TaskFolderStore);
  const hostEnv = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const hostArch = yield* HostProcess.Architecture;
  const onWindows = yield* HostProcess.isWindows;
  const homeDir = yield* HostProcess.HomeDirectory;

  const exploreTimeoutMs = options.exploreTimeoutMs ?? DEFAULT_EXPLORE_TIMEOUT_MS;
  const indexTimeoutMs = options.indexTimeoutMs ?? DEFAULT_INDEX_TIMEOUT_MS;
  const exploreMaxOutputBytes = options.exploreMaxOutputBytes ?? DEFAULT_EXPLORE_MAX_OUTPUT_BYTES;
  const indexMaxOutputBytes = options.indexMaxOutputBytes ?? DEFAULT_INDEX_MAX_OUTPUT_BYTES;
  const releaseApiUrl = options.releaseApiUrl ?? DEFAULT_RELEASE_API_URL;

  const configPath = path.join(serverConfig.stateDir, "codegraph.json");
  const managedDir = path.join(serverConfig.baseDir, "tools", "codegraph");
  const targetPlatformKey = platformTargetKey(hostPlatform, hostArch);
  const platformSupported = targetPlatformKey !== null;
  const platformUnsupportedReason = platformSupported
    ? null
    : `CodeGraph is not supported on ${hostPlatform}-${hostArch}.`;
  const managedBinaryName = onWindows ? "codegraph.cmd" : "codegraph";
  const acceptedExtractedBinaryNames: ReadonlyArray<string> = onWindows
    ? ["codegraph.cmd", "codegraph.exe"]
    : ["codegraph"];
  const managedPath = path.join(managedDir, "bin", managedBinaryName);
  const managedFlatPath = path.join(managedDir, managedBinaryName);
  const managedCandidatePaths: ReadonlyArray<string> = onWindows
    ? [
        managedPath,
        path.join(managedDir, "bin", "codegraph.exe"),
        managedFlatPath,
        path.join(managedDir, "codegraph.exe"),
      ]
    : [managedPath, managedFlatPath];
  const pathLookupCommands: ReadonlyArray<string> = onWindows
    ? ["codegraph.exe", "codegraph.cmd"]
    : ["codegraph"];

  const configLock = Semaphore.makeUnsafe(1);
  const queueLock = Semaphore.makeUnsafe(1);
  const exploreSemaphore = Semaphore.makeUnsafe(2);
  const installLock = Semaphore.makeUnsafe(1);

  const statusPubSub = yield* PubSub.sliding<CodeGraphStatusEvent>(32);

  const activeJobs = new Map<string, ActiveJob>();
  const pendingQueue: Array<QueuedJob> = [];
  const repoStates = new Map<string, RepoRuntimeState>();

  let cachedConfig: CodeGraphConfig | null = null;
  let cachedBinaryStatus: CodeGraphBinaryStatus | null = null;
  let installingBinary = false;
  let lastGlobalError: string | null = null;
  let lastIndexedRepoCount = 0;

  const nowIso = () => DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const exists = (target: string) => fs.exists(target).pipe(Effect.orElseSucceed(() => false));

  const canonicalize = Effect.fnUntraced(function* (target: string) {
    const resolved = path.resolve(expandHomePath(target.trim(), homeDir));
    return yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
  });

  const readConfigUnlocked = Effect.fn("CodeGraphService.readConfig")(function* () {
    if (cachedConfig !== null) return cachedConfig;
    const present = yield* exists(configPath);
    if (!present) {
      cachedConfig = DEFAULT_CONFIG;
      return cachedConfig;
    }
    const raw = yield* fs.readFileString(configPath).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to read CodeGraph configuration", { configPath, cause }),
      ),
      Effect.mapError(
        () =>
          new CodeGraphError({
            code: "storage_error",
            detail: "Unable to read CodeGraph configuration.",
          }),
      ),
    );
    const persisted = yield* decodePersistedConfig(raw).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Corrupted CodeGraph configuration file", { configPath, cause }),
      ),
      Effect.mapError(
        () =>
          new CodeGraphError({
            code: "storage_error",
            detail: "Stored CodeGraph configuration is corrupted.",
          }),
      ),
    );
    const normalized: CodeGraphConfig = {
      enabled: persisted.enabled,
      binaryPath: sanitizeBinaryPath(persisted.binaryPath),
      parseWorkers:
        Number.isInteger(persisted.parseWorkers) && persisted.parseWorkers >= 1
          ? persisted.parseWorkers
          : DEFAULT_CONFIG.parseWorkers,
      noParallelResolve: persisted.noParallelResolve,
      maxConcurrentIndexJobs: persisted.maxConcurrentIndexJobs,
      worktreeMode: persisted.worktreeMode,
    };
    cachedConfig = normalized;
    return normalized;
  });

  const writeConfigUnlocked = Effect.fn("CodeGraphService.writeConfig")(function* (
    config: CodeGraphConfig,
  ) {
    const payload: PersistedCodeGraphConfig = {
      version: 1,
      ...config,
    };
    const serialized = yield* encodePersistedConfig(payload).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to serialize CodeGraph configuration", { cause }),
      ),
      Effect.mapError(
        () =>
          new CodeGraphError({
            code: "storage_error",
            detail: "Unable to serialize CodeGraph configuration.",
          }),
      ),
    );
    yield* writeFileStringAtomically({
      filePath: configPath,
      contents: `${serialized}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to persist CodeGraph configuration", { configPath, cause }),
      ),
      Effect.mapError(
        () =>
          new CodeGraphError({
            code: "storage_error",
            detail: "Unable to persist CodeGraph configuration.",
          }),
      ),
    );
    cachedConfig = config;
  });

  const getConfig = () => configLock.withPermits(1)(readConfigUnlocked());

  const computePhase = (): CodeGraphStatusPhase => {
    if (installingBinary) return "installing";
    const firstActive = activeJobs.values().next().value;
    if (firstActive !== undefined) {
      return firstActive.kind === "sync" ? "syncing" : "indexing";
    }
    if (pendingQueue.length > 0) {
      return pendingQueue[0]!.kind === "sync" ? "syncing" : "indexing";
    }
    if (lastGlobalError !== null) return "error";
    return "idle";
  };

  const buildStatusEvent = Effect.fnUntraced(function* (): Effect.fn.Return<CodeGraphStatusEvent> {
    const firstActive = activeJobs.values().next().value;
    return {
      phase: computePhase(),
      activeRepoPath: firstActive?.canonicalPath ?? null,
      queueLength: pendingQueue.length,
      queuedRepoPaths: pendingQueue.map((entry) => entry.canonicalPath),
      indexedRepoCount: lastIndexedRepoCount,
      lastError: lastGlobalError,
      updatedAt: yield* nowIso(),
    };
  });

  const emitStatus = Effect.fnUntraced(function* () {
    const event = yield* buildStatusEvent();
    yield* PubSub.publish(statusPubSub, event).pipe(Effect.asVoid);
  });

  const WINDOWS_BUNDLE_NODE_FLAGS = [
    "--liftoff-only",
    "--disable-warning=ExperimentalWarning",
    "--max-semi-space-size=16",
  ] as const;

  const resolveBinaryInvocation = Effect.fnUntraced(function* (
    binaryCommand: string,
    args: ReadonlyArray<string>,
  ): Effect.fn.Return<{
    readonly command: string;
    readonly args: ReadonlyArray<string>;
  }> {
    if (!onWindows) {
      return { command: binaryCommand, args };
    }
    const lower = binaryCommand.toLowerCase();
    const isCmdShim = lower.endsWith(".cmd") || lower.endsWith(".bat");
    if (isCmdShim && path.basename(path.dirname(binaryCommand)).toLowerCase() === "bin") {
      const bundleRoot = path.dirname(path.dirname(binaryCommand));
      const bundledNode = path.join(bundleRoot, "node.exe");
      const bundledEntry = path.join(bundleRoot, "lib", "dist", "bin", "codegraph.js");
      if ((yield* exists(bundledNode)) && (yield* exists(bundledEntry))) {
        return {
          command: bundledNode,
          args: [...WINDOWS_BUNDLE_NODE_FLAGS, bundledEntry, ...args],
        };
      }
    }
    return { command: binaryCommand, args };
  });

  const probeBinaryVersion = Effect.fnUntraced(function* (
    binaryCommand: string,
    config: CodeGraphConfig,
  ) {
    const invocation = yield* resolveBinaryInvocation(binaryCommand, ["--version"]);
    return yield* runner
      .run({
        command: invocation.command,
        args: invocation.args,
        env: buildSubprocessEnv(hostEnv, config),
        timeout: Duration.millis(DEFAULT_STATUS_CHECK_TIMEOUT_MS),
        maxOutputBytes: 16 * 1024,
        outputMode: "truncate",
      })
      .pipe(
        Effect.map((result) =>
          result.code === 0
            ? {
                ok: true as const,
                version: parseVersionOutput(result.stdout) ?? parseVersionOutput(result.stderr),
              }
            : {
                ok: false as const,
                error: `Binary exited with status ${String(result.code)}.`,
              },
        ),
        Effect.orElseSucceed(() => ({
          ok: false as const,
          error: `Unable to execute '${binaryCommand}'.`,
        })),
      );
  });

  const resolveBinaryStatus = Effect.fn("CodeGraphService.resolveBinaryStatus")(function* (
    config: CodeGraphConfig,
  ): Effect.fn.Return<CodeGraphBinaryStatus> {
    if (!platformSupported) {
      const unsupported: CodeGraphBinaryStatus = {
        installed: false,
        version: null,
        resolvedPath: null,
        managedPath,
        source: "missing",
        error: null,
        platformSupported: false,
        platformUnsupportedReason,
      };
      cachedBinaryStatus = unsupported;
      return unsupported;
    }

    const customPath = sanitizeBinaryPath(config.binaryPath);
    if (customPath !== null) {
      const expanded = path.resolve(expandHomePath(customPath, homeDir));
      if (!(yield* exists(expanded))) {
        const missing: CodeGraphBinaryStatus = {
          installed: false,
          version: null,
          resolvedPath: null,
          managedPath,
          source: "missing",
          error: `Configured CodeGraph binary not found at ${expanded}.`,
          platformSupported: true,
          platformUnsupportedReason: null,
        };
        cachedBinaryStatus = missing;
        return missing;
      }
      const probed = yield* probeBinaryVersion(expanded, config);
      const status: CodeGraphBinaryStatus = probed.ok
        ? {
            installed: true,
            version: probed.version,
            resolvedPath: expanded,
            managedPath,
            source: "custom",
            error: null,
            platformSupported: true,
            platformUnsupportedReason: null,
          }
        : {
            installed: false,
            version: null,
            resolvedPath: null,
            managedPath,
            source: "missing",
            error: probed.error,
            platformSupported: true,
            platformUnsupportedReason: null,
          };
      cachedBinaryStatus = status;
      return status;
    }

    for (const candidateManaged of managedCandidatePaths) {
      if (yield* exists(candidateManaged)) {
        const probed = yield* probeBinaryVersion(candidateManaged, config);
        if (probed.ok) {
          const status: CodeGraphBinaryStatus = {
            installed: true,
            version: probed.version,
            resolvedPath: candidateManaged,
            managedPath: candidateManaged,
            source: "managed",
            error: null,
            platformSupported: true,
            platformUnsupportedReason: null,
          };
          cachedBinaryStatus = status;
          return status;
        }
      }
    }

    for (const pathCommand of pathLookupCommands) {
      const pathProbed = yield* probeBinaryVersion(pathCommand, config);
      if (pathProbed.ok) {
        const status: CodeGraphBinaryStatus = {
          installed: true,
          version: pathProbed.version,
          resolvedPath: pathCommand,
          managedPath,
          source: "path",
          error: null,
          platformSupported: true,
          platformUnsupportedReason: null,
        };
        cachedBinaryStatus = status;
        return status;
      }
    }

    const missing: CodeGraphBinaryStatus = {
      installed: false,
      version: null,
      resolvedPath: null,
      managedPath,
      source: "missing",
      error: null,
      platformSupported: true,
      platformUnsupportedReason: null,
    };
    cachedBinaryStatus = missing;
    return missing;
  });

  const requireBinary = Effect.fn("CodeGraphService.requireBinary")(function* (
    config: CodeGraphConfig,
  ) {
    const status =
      cachedBinaryStatus !== null && cachedBinaryStatus.installed
        ? cachedBinaryStatus
        : yield* resolveBinaryStatus(config);
    if (!status.installed || status.resolvedPath === null) {
      return yield* new CodeGraphError({
        code: "binary_missing",
        detail:
          status.error ??
          "CodeGraph binary is not installed. Install it from Settings or configure a binary path.",
      });
    }
    return status.resolvedPath;
  });

  const runGit = Effect.fnUntraced(function* (cwd: string, args: ReadonlyArray<string>) {
    return yield* runner
      .run({
        command: "git",
        args,
        cwd,
        timeout: Duration.seconds(10),
        maxOutputBytes: 32 * 1024,
        outputMode: "truncate",
      })
      .pipe(
        Effect.map((result) => (result.code === 0 ? result.stdout.trim() : null)),
        Effect.orElseSucceed(() => null),
      );
  });

  const resolveHeadSha = (repoPath: string) => runGit(repoPath, ["rev-parse", "HEAD"]);

  const resolveWorktreeInfo = Effect.fnUntraced(function* (
    canonicalRepoPath: string,
  ): Effect.fn.Return<WorktreeInfo> {
    if (Option.isSome(taskFolderStoreOption)) {
      const taskFolder = yield* taskFolderStoreOption.value
        .findContaining(canonicalRepoPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (taskFolder !== null) {
        for (const repo of taskFolder.repositories) {
          const wtCanonical = yield* canonicalize(repo.worktreePath);
          if (wtCanonical === canonicalRepoPath) {
            const baseCanonical = yield* canonicalize(repo.repositoryPath);
            if (baseCanonical !== canonicalRepoPath) {
              return { isWorktree: true, baseRepoPath: baseCanonical };
            }
          }
        }
        if (taskFolder.projectIsWorktree) {
          const projectPathCanonical = yield* canonicalize(taskFolder.projectPath);
          if (projectPathCanonical === canonicalRepoPath) {
            const baseCanonical = yield* canonicalize(taskFolder.projectRoot);
            if (baseCanonical !== canonicalRepoPath) {
              return { isWorktree: true, baseRepoPath: baseCanonical };
            }
          }
        }
      }
    }

    const dotGitPath = path.join(canonicalRepoPath, ".git");
    const dotGitStat = yield* fs.stat(dotGitPath).pipe(Effect.option);
    if (Option.isNone(dotGitStat) || dotGitStat.value.type !== "File") {
      return { isWorktree: false, baseRepoPath: null };
    }

    const commonDirRaw = yield* runGit(canonicalRepoPath, ["rev-parse", "--git-common-dir"]);
    if (commonDirRaw === null || commonDirRaw.length === 0) {
      return { isWorktree: false, baseRepoPath: null };
    }
    const resolvedCommonDir = yield* canonicalize(path.resolve(canonicalRepoPath, commonDirRaw));
    if (path.basename(resolvedCommonDir) !== ".git") {
      return { isWorktree: false, baseRepoPath: null };
    }
    const baseRepoPath = yield* canonicalize(path.dirname(resolvedCommonDir));
    if (baseRepoPath === canonicalRepoPath) {
      return { isWorktree: false, baseRepoPath: null };
    }
    return { isWorktree: true, baseRepoPath };
  });

  const measureCodeGraphDirBytes = Effect.fnUntraced(function* (repoPath: string) {
    const dir = path.join(repoPath, ".codegraph");
    if (!(yield* exists(dir))) return { hasIndex: false, dbBytes: 0 };
    const entries = yield* fs
      .readDirectory(dir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    let total = 0;
    let hasDbFile = false;
    for (const name of entries) {
      const entryPath = path.join(dir, name);
      const stat = yield* fs.stat(entryPath).pipe(Effect.option);
      if (Option.isNone(stat) || stat.value.type !== "File") continue;
      const size = Number(stat.value.size);
      if (Number.isFinite(size) && size > 0) total += Math.trunc(size);
      if (name !== ".gitignore") hasDbFile = true;
    }
    return { hasIndex: hasDbFile, dbBytes: total };
  });

  const probeRepoStatusJson = Effect.fnUntraced(function* (
    binary: string,
    config: CodeGraphConfig,
    canonicalPath: string,
  ) {
    const invocation = yield* resolveBinaryInvocation(binary, ["status", "--json", canonicalPath]);
    const result = yield* runner
      .run({
        command: invocation.command,
        args: invocation.args,
        env: buildSubprocessEnv(hostEnv, config),
        timeout: Duration.millis(DEFAULT_STATUS_CHECK_TIMEOUT_MS),
        maxOutputBytes: 64 * 1024,
        outputMode: "truncate",
      })
      .pipe(Effect.option);
    if (Option.isNone(result) || result.value.code !== 0) return;
    const parsed = yield* decodeUnknownJson(result.value.stdout.trim()).pipe(Effect.option);
    if (Option.isNone(parsed)) return;
    const obj = asRecord(parsed.value);
    if (obj === null) return;
    const stats = asRecord(obj.stats) ?? obj;
    const nodeCount =
      asNonNegativeInt(stats.nodes) ??
      asNonNegativeInt(stats.nodeCount) ??
      asNonNegativeInt(stats.node_count);
    const edgeCount =
      asNonNegativeInt(stats.edges) ??
      asNonNegativeInt(stats.edgeCount) ??
      asNonNegativeInt(stats.edge_count);
    const lastIndexedAt =
      asString(obj.lastIndexedAt) ??
      asString(obj.last_indexed_at) ??
      asString(obj.updatedAt) ??
      asString(obj.updated_at);
    const prev = repoStates.get(canonicalPath);
    repoStates.set(canonicalPath, {
      state: prev?.state ?? "ready",
      nodeCount: nodeCount ?? prev?.nodeCount ?? null,
      edgeCount: edgeCount ?? prev?.edgeCount ?? null,
      lastIndexedAt: lastIndexedAt ?? prev?.lastIndexedAt ?? null,
      lastError: prev?.lastError ?? null,
    });
  });

  const listProjects = Effect.fnUntraced(function* () {
    if (Option.isNone(projectStoreOption)) return [];
    return yield* projectStoreOption.value.list().pipe(Effect.orElseSucceed(() => []));
  });

  const discoverProjectRepos = Effect.fnUntraced(function* (project: {
    readonly workspaceRoot: string;
    readonly trackedFolders: ReadonlyArray<ProjectTrackedFolder>;
  }) {
    const gitRepos = yield* projectGitRepositories(project).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    const folders = yield* projectFolders(project).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

    const seenCanonical = new Set<string>();
    const canonicalGitRepos: Array<{
      readonly canonicalPath: string;
      readonly name: string;
      readonly isWorkspaceRoot: boolean;
    }> = [];
    for (const repo of gitRepos) {
      const canonical = yield* canonicalize(repo.path);
      if (seenCanonical.has(canonical)) continue;
      seenCanonical.add(canonical);
      canonicalGitRepos.push({
        canonicalPath: canonical,
        name: repo.name,
        isWorkspaceRoot: repo.isWorkspaceRoot,
      });
    }

    const skippedNonGit: Array<{ readonly canonicalPath: string; readonly name: string }> = [];
    for (const folder of folders) {
      const canonical = yield* canonicalize(folder.path);
      if (seenCanonical.has(canonical)) continue;
      if (!(yield* exists(canonical))) continue;
      if (yield* exists(path.join(canonical, ".git"))) continue;
      seenCanonical.add(canonical);
      skippedNonGit.push({ canonicalPath: canonical, name: folder.name });
    }

    const rootCanonical = yield* canonicalize(project.workspaceRoot);
    const rootHasGit = yield* exists(path.join(rootCanonical, ".git"));
    if (
      !rootHasGit &&
      canonicalGitRepos.length === 0 &&
      skippedNonGit.length === 0 &&
      (yield* exists(rootCanonical))
    ) {
      skippedNonGit.push({
        canonicalPath: rootCanonical,
        name: path.basename(rootCanonical) || rootCanonical,
      });
    }

    return {
      rootCanonical,
      rootHasGit,
      gitRepos: canonicalGitRepos,
      skippedNonGit,
    };
  });

  const buildRepoEntry = Effect.fnUntraced(function* (
    workspaceRoot: string,
    canonicalPath: string,
    fallbackName: string,
  ): Effect.fn.Return<CodeGraphRepoIndexEntry> {
    const relative = path.relative(workspaceRoot, canonicalPath);
    const relativeLabel = relative === "" || relative.startsWith("..") ? fallbackName : relative;
    const { hasIndex, dbBytes } = yield* measureCodeGraphDirBytes(canonicalPath);
    const worktreeInfo = yield* resolveWorktreeInfo(canonicalPath);
    const runtime = repoStates.get(canonicalPath);

    let state: CodeGraphRepoIndexState;
    if (activeJobs.has(canonicalPath)) {
      state = "indexing";
    } else if (pendingQueue.some((job) => job.canonicalPath === canonicalPath)) {
      state = "queued";
    } else if (runtime?.state === "error") {
      state = "error";
    } else if (hasIndex || runtime?.state === "ready") {
      state = "ready";
    } else {
      state = "unindexed";
    }

    return {
      canonicalPath,
      relativeLabel,
      state,
      dbBytes,
      nodeCount: runtime?.nodeCount ?? null,
      edgeCount: runtime?.edgeCount ?? null,
      lastIndexedAt: runtime?.lastIndexedAt ?? null,
      lastError: runtime?.lastError ?? null,
      isWorktree: worktreeInfo.isWorktree,
      baseRepoPath: worktreeInfo.baseRepoPath,
    };
  });

  const buildProjectsSummary = Effect.fn("CodeGraphService.buildProjectsSummary")(
    function* (options?: {
      readonly probeStatus?: boolean | undefined;
      readonly filterProjectId?: string | undefined;
      readonly binary?: string | null | undefined;
      readonly config?: CodeGraphConfig | undefined;
    }): Effect.fn.Return<ReadonlyArray<CodeGraphProjectSummary>> {
      const projects = yield* listProjects();
      const summaries: Array<CodeGraphProjectSummary> = [];
      let totalIndexed = 0;

      for (const project of projects) {
        if (
          options?.filterProjectId !== undefined &&
          project.projectId !== options.filterProjectId
        ) {
          continue;
        }
        const discovered = yield* discoverProjectRepos(project);
        const repos: Array<CodeGraphRepoIndexEntry> = [];
        let indexedCount = 0;
        let totalDbBytes = 0;

        for (const gitRepo of discovered.gitRepos) {
          if (
            options?.probeStatus === true &&
            options.binary !== null &&
            options.binary !== undefined &&
            options.config !== undefined
          ) {
            const { hasIndex } = yield* measureCodeGraphDirBytes(gitRepo.canonicalPath);
            if (hasIndex) {
              yield* probeRepoStatusJson(options.binary, options.config, gitRepo.canonicalPath);
            }
          }
          const entry = yield* buildRepoEntry(
            discovered.rootCanonical,
            gitRepo.canonicalPath,
            gitRepo.name,
          );
          if (entry.state === "ready") {
            indexedCount += 1;
            totalIndexed += 1;
          }
          totalDbBytes += entry.dbBytes;
          repos.push(entry);
        }

        for (const nonGit of discovered.skippedNonGit) {
          const relative = path.relative(discovered.rootCanonical, nonGit.canonicalPath);
          const relativeLabel =
            relative === "" || relative.startsWith("..") ? nonGit.name : relative;
          repos.push({
            canonicalPath: nonGit.canonicalPath,
            relativeLabel,
            state: "skipped_non_git",
            dbBytes: 0,
            nodeCount: null,
            edgeCount: null,
            lastIndexedAt: null,
            lastError: null,
            isWorktree: false,
            baseRepoPath: null,
          });
        }

        summaries.push({
          projectId: project.projectId,
          projectName: project.title,
          workspaceRoot: project.workspaceRoot,
          isMultiRoot: !discovered.rootHasGit || discovered.gitRepos.length > 1,
          repos,
          indexedCount,
          totalGitRepoCount: discovered.gitRepos.length,
          skippedNonGitCount: discovered.skippedNonGit.length,
          totalDbBytes,
        });
      }

      if (options?.filterProjectId === undefined) {
        lastIndexedRepoCount = totalIndexed;
      }

      return summaries;
    },
  );

  const executeJob = Effect.fn("CodeGraphService.executeJob")(function* (job: QueuedJob) {
    const config = yield* getConfig().pipe(Effect.orElseSucceed(() => DEFAULT_CONFIG));
    const binaryResult = yield* requireBinary(config).pipe(Effect.option);
    if (Option.isNone(binaryResult)) {
      const detail = "CodeGraph binary is not installed.";
      repoStates.set(job.canonicalPath, {
        state: "error",
        nodeCount: null,
        edgeCount: null,
        lastIndexedAt: repoStates.get(job.canonicalPath)?.lastIndexedAt ?? null,
        lastError: detail,
      });
      lastGlobalError = detail;
      return;
    }

    const binary = binaryResult.value;
    const args =
      job.kind === "index"
        ? ["init", "--local-only", "-y", job.canonicalPath]
        : ["sync", "-q", job.canonicalPath];

    const invocation = yield* resolveBinaryInvocation(binary, args);
    const result = yield* runner
      .run({
        command: invocation.command,
        args: invocation.args,
        cwd: job.canonicalPath,
        env: buildSubprocessEnv(hostEnv, config),
        timeout: Duration.millis(indexTimeoutMs),
        maxOutputBytes: indexMaxOutputBytes,
        outputMode: "truncate",
      })
      .pipe(Effect.result);

    if (Result.isFailure(result)) {
      const err = result.failure;
      const detail =
        err._tag === "ProcessTimeoutError"
          ? `CodeGraph ${job.kind} timed out after ${Math.round(indexTimeoutMs / 1000)}s.`
          : `CodeGraph ${job.kind} failed to execute.`;
      repoStates.set(job.canonicalPath, {
        state: "error",
        nodeCount: repoStates.get(job.canonicalPath)?.nodeCount ?? null,
        edgeCount: repoStates.get(job.canonicalPath)?.edgeCount ?? null,
        lastIndexedAt: repoStates.get(job.canonicalPath)?.lastIndexedAt ?? null,
        lastError: detail,
      });
      lastGlobalError = detail;
      return;
    }

    if (result.success.code !== 0) {
      const stderrTail = result.success.stderr.trim().slice(-500);
      const detail =
        stderrTail.length > 0
          ? `CodeGraph ${job.kind} exited with code ${String(result.success.code)}: ${stderrTail}`
          : `CodeGraph ${job.kind} exited with code ${String(result.success.code)}.`;
      repoStates.set(job.canonicalPath, {
        state: "error",
        nodeCount: repoStates.get(job.canonicalPath)?.nodeCount ?? null,
        edgeCount: repoStates.get(job.canonicalPath)?.edgeCount ?? null,
        lastIndexedAt: repoStates.get(job.canonicalPath)?.lastIndexedAt ?? null,
        lastError: detail,
      });
      lastGlobalError = detail;
      return;
    }

    const timestamp = yield* nowIso();
    const prev = repoStates.get(job.canonicalPath);
    repoStates.set(job.canonicalPath, {
      state: "ready",
      nodeCount: prev?.nodeCount ?? null,
      edgeCount: prev?.edgeCount ?? null,
      lastIndexedAt: timestamp,
      lastError: null,
    });
    lastGlobalError = null;
    yield* probeRepoStatusJson(binary, config, job.canonicalPath);
  });

  const pumpQueue = Effect.fnUntraced(function* (): Effect.fn.Return<void> {
    yield* queueLock.withPermits(1)(
      Effect.gen(function* () {
        const config = yield* getConfig().pipe(Effect.orElseSucceed(() => DEFAULT_CONFIG));
        const limit = config.maxConcurrentIndexJobs;

        while (activeJobs.size < limit && pendingQueue.length > 0) {
          const nextJob = pendingQueue.shift()!;
          if (activeJobs.has(nextJob.canonicalPath)) continue;

          let workerFiber: Fiber.Fiber<void, never> | undefined;
          const worker: Effect.Effect<void> = executeJob(nextJob).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                yield* queueLock.withPermits(1)(
                  Effect.sync(() => {
                    if (activeJobs.get(nextJob.canonicalPath)?.fiber === workerFiber) {
                      activeJobs.delete(nextJob.canonicalPath);
                    }
                  }),
                );
                yield* emitStatus();
                yield* pumpQueue();
              }),
            ),
            Effect.ignoreCause({ log: true }),
          );

          const fiber = yield* Effect.forkIn(worker, serviceScope);
          workerFiber = fiber;
          activeJobs.set(nextJob.canonicalPath, {
            canonicalPath: nextJob.canonicalPath,
            kind: nextJob.kind,
            fiber,
          });
        }

        yield* emitStatus();
      }),
    );
  });

  const allowedWorkspaceRoots = Effect.fnUntraced(function* (projectId?: string) {
    const roots = new Set<string>();
    const projects = yield* listProjects();
    const scopedProjects =
      projectId !== undefined
        ? projects.filter((project) => project.projectId === projectId)
        : projects;

    for (const project of scopedProjects) {
      const discovered = yield* discoverProjectRepos(project);
      for (const repo of discovered.gitRepos) {
        roots.add(repo.canonicalPath);
      }
    }

    if (Option.isSome(taskFolderStoreOption)) {
      const taskFolders = yield* taskFolderStoreOption.value.list.pipe(
        Effect.orElseSucceed((): ReadonlyArray<TaskFolder> => []),
      );
      for (const tf of taskFolders) {
        if (projectId !== undefined && tf.projectId !== projectId) continue;
        if (tf.projectIsWorktree) {
          roots.add(yield* canonicalize(tf.projectPath));
        }
        for (const repo of tf.repositories) {
          roots.add(yield* canonicalize(repo.worktreePath));
          roots.add(yield* canonicalize(repo.repositoryPath));
        }
      }
    }

    return [...roots];
  });

  const collectTargetRepos = Effect.fnUntraced(function* (
    config: CodeGraphConfig,
    input: {
      readonly projectId?: string | undefined;
      readonly repoPath?: string | undefined;
      readonly kind: "index" | "sync";
    },
  ) {
    const targets: Array<string> = [];
    const skipped: Array<string> = [];
    const seen = new Set<string>();

    if (input.repoPath !== undefined) {
      const canonical = yield* canonicalize(input.repoPath);
      const allowedRoots = yield* allowedWorkspaceRoots(input.projectId);
      const wtInfo = yield* resolveWorktreeInfo(canonical);
      const withinAllowed =
        allowedRoots.some((root) => isWithinRoot(path, canonical, root)) ||
        (wtInfo.isWorktree &&
          wtInfo.baseRepoPath !== null &&
          allowedRoots.some((root) => isWithinRoot(path, wtInfo.baseRepoPath!, root)));
      if (!withinAllowed) {
        return yield* new CodeGraphError({
          code: "path_outside_workspace",
          detail: "Requested path is outside allowed project Git repositories.",
        });
      }
      if (!(yield* exists(path.join(canonical, ".git")))) {
        skipped.push(canonical);
        return { targets, skipped };
      }
      const effectivePath =
        wtInfo.isWorktree && config.worktreeMode === "base_repo" && wtInfo.baseRepoPath !== null
          ? wtInfo.baseRepoPath
          : canonical;
      targets.push(effectivePath);
      return { targets, skipped };
    }

    const projects = yield* listProjects();
    const filtered =
      input.projectId !== undefined
        ? projects.filter((project) => project.projectId === input.projectId)
        : projects;

    for (const project of filtered) {
      const discovered = yield* discoverProjectRepos(project);
      for (const nonGit of discovered.skippedNonGit) {
        if (!seen.has(nonGit.canonicalPath)) {
          seen.add(nonGit.canonicalPath);
          skipped.push(nonGit.canonicalPath);
        }
      }
      for (const repo of discovered.gitRepos) {
        if (seen.has(repo.canonicalPath)) continue;
        seen.add(repo.canonicalPath);
        targets.push(repo.canonicalPath);
      }
    }

    return { targets, skipped };
  });

  const buildSnapshot = Effect.fn("CodeGraphService.buildSnapshot")(function* (options?: {
    readonly refreshBinary?: boolean | undefined;
    readonly probeStatus?: boolean | undefined;
    readonly filterProjectId?: string | undefined;
  }): Effect.fn.Return<CodeGraphSnapshot, CodeGraphError> {
    const config = yield* getConfig();
    const binary =
      options?.refreshBinary === true || cachedBinaryStatus === null
        ? yield* resolveBinaryStatus(config)
        : cachedBinaryStatus;
    const projects = yield* buildProjectsSummary({
      probeStatus: options?.probeStatus,
      filterProjectId: options?.filterProjectId,
      binary: binary.resolvedPath,
      config,
    });
    const status = yield* buildStatusEvent();
    return {
      config,
      binary,
      status,
      projects,
    };
  });

  const getSnapshot: CodeGraphService["Service"]["getSnapshot"] = Effect.fn(
    "CodeGraphService.getSnapshot",
  )(function* () {
    return yield* buildSnapshot();
  });

  const updateConfig: CodeGraphService["Service"]["updateConfig"] = Effect.fn(
    "CodeGraphService.updateConfig",
  )(function* (input) {
    if (!platformSupported && input.enabled === true) {
      return yield* new CodeGraphError({
        code: "install_failed",
        detail:
          platformUnsupportedReason ??
          `Unsupported platform/architecture: ${hostPlatform}-${hostArch}.`,
      });
    }
    if (
      input.binaryPath !== undefined &&
      input.binaryPath !== null &&
      /[\r\n\0]/.test(input.binaryPath)
    ) {
      return yield* new CodeGraphError({
        code: "invalid_request",
        detail: "Binary path contains invalid control characters.",
      });
    }

    const updated = yield* configLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* readConfigUnlocked();
        const next: CodeGraphConfig = {
          enabled: input.enabled ?? current.enabled,
          binaryPath:
            input.binaryPath !== undefined
              ? sanitizeBinaryPath(input.binaryPath)
              : current.binaryPath,
          parseWorkers: input.parseWorkers ?? current.parseWorkers,
          noParallelResolve: input.noParallelResolve ?? current.noParallelResolve,
          maxConcurrentIndexJobs: input.maxConcurrentIndexJobs ?? current.maxConcurrentIndexJobs,
          worktreeMode: input.worktreeMode ?? current.worktreeMode,
        };
        yield* writeConfigUnlocked(next);
        return next;
      }),
    );

    if (input.binaryPath !== undefined) {
      cachedBinaryStatus = null;
    }
    if (input.maxConcurrentIndexJobs !== undefined) {
      yield* pumpQueue();
    }
    return yield* buildSnapshot({
      refreshBinary: input.binaryPath !== undefined || updated.enabled,
    });
  });

  const checkStatus: CodeGraphService["Service"]["checkStatus"] = Effect.fn(
    "CodeGraphService.checkStatus",
  )(function* (input) {
    return yield* buildSnapshot({
      refreshBinary: true,
      probeStatus: true,
      filterProjectId: input?.projectId,
    });
  });

  const installBinary: CodeGraphService["Service"]["installBinary"] = Effect.fn(
    "CodeGraphService.installBinary",
  )(function* (input) {
    if (!platformSupported) {
      return yield* new CodeGraphError({
        code: "install_failed",
        detail:
          platformUnsupportedReason ??
          `Unsupported platform/architecture: ${hostPlatform}-${hostArch}.`,
      });
    }
    return yield* installLock.withPermits(1)(
      Effect.gen(function* () {
        const config = yield* getConfig();
        if (input?.force !== true) {
          for (const candidateManaged of managedCandidatePaths) {
            if (yield* exists(candidateManaged)) {
              const probed = yield* probeBinaryVersion(candidateManaged, config);
              if (probed.ok) {
                if (!config.enabled) {
                  yield* configLock.withPermits(1)(
                    Effect.gen(function* () {
                      const current = yield* readConfigUnlocked();
                      yield* writeConfigUnlocked({ ...current, enabled: true });
                    }),
                  );
                }
                return yield* buildSnapshot({ refreshBinary: true });
              }
            }
          }
        }

        if (Option.isNone(httpClientOption)) {
          return yield* new CodeGraphError({
            code: "install_failed",
            detail: "HTTP client is unavailable for binary download.",
          });
        }

        const targetKey = platformTargetKey(hostPlatform, hostArch);
        if (targetKey === null) {
          return yield* new CodeGraphError({
            code: "install_failed",
            detail: `Unsupported platform/architecture: ${hostPlatform}-${hostArch}.`,
          });
        }

        installingBinary = true;
        lastGlobalError = null;
        yield* emitStatus();

        const installEffect = Effect.gen(function* () {
          const http = httpClientOption.value;
          const releaseRes = yield* http
            .execute(
              HttpClientRequest.get(releaseApiUrl).pipe(
                HttpClientRequest.setHeader("accept", "application/vnd.github+json"),
                HttpClientRequest.setHeader("user-agent", "harpia-codegraph-installer"),
              ),
            )
            .pipe(
              Effect.timeoutOption(Duration.seconds(30)),
              Effect.tapError((cause) =>
                Effect.logWarning("CodeGraph release metadata request failed", { cause }),
              ),
              Effect.mapError(
                () =>
                  new CodeGraphError({
                    code: "install_failed",
                    detail: "Failed to query CodeGraph release metadata.",
                  }),
              ),
            );
          if (Option.isNone(releaseRes) || releaseRes.value.status >= 400) {
            return yield* new CodeGraphError({
              code: "install_failed",
              detail: "CodeGraph release metadata request failed.",
            });
          }
          const releaseText = yield* releaseRes.value.text.pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Failed to read CodeGraph release metadata", { cause }),
            ),
            Effect.mapError(
              () =>
                new CodeGraphError({
                  code: "install_failed",
                  detail: "Failed to read CodeGraph release metadata.",
                }),
            ),
          );
          const release = yield* decodeGitHubRelease(releaseText).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Invalid CodeGraph release metadata", { cause }),
            ),
            Effect.mapError(
              () =>
                new CodeGraphError({
                  code: "install_failed",
                  detail: "Invalid CodeGraph release metadata response.",
                }),
            ),
          );

          const matchers = platformAssetMatchers(targetKey);
          const archiveAsset = release.assets.find((asset) => {
            const lower = asset.name.toLowerCase();
            const isArchive =
              lower.endsWith(".tar.gz") || lower.endsWith(".tgz") || lower.endsWith(".zip");
            return isArchive && matchers.some((token) => lower.includes(token));
          });
          const checksumAsset = release.assets.find((asset) => {
            const lower = asset.name.toLowerCase();
            return lower.includes("sha256") || lower.includes("checksums");
          });

          if (archiveAsset === undefined) {
            return yield* new CodeGraphError({
              code: "install_failed",
              detail: `No release archive found for ${targetKey}.`,
            });
          }
          if (
            archiveAsset.name.length === 0 ||
            archiveAsset.name === "." ||
            archiveAsset.name === ".." ||
            archiveAsset.name.includes("/") ||
            archiveAsset.name.includes("\\") ||
            path.basename(archiveAsset.name) !== archiveAsset.name
          ) {
            return yield* new CodeGraphError({
              code: "install_failed",
              detail: `Invalid release archive filename: ${archiveAsset.name}.`,
            });
          }
          if (checksumAsset === undefined) {
            return yield* new CodeGraphError({
              code: "install_failed",
              detail: "Release is missing SHA256SUMS verification file.",
            });
          }

          const [checksumRes, archiveRes] = yield* Effect.all([
            http
              .execute(
                HttpClientRequest.get(checksumAsset.browser_download_url).pipe(
                  HttpClientRequest.setHeader("user-agent", "harpia-codegraph-installer"),
                ),
              )
              .pipe(
                Effect.timeoutOption(Duration.seconds(30)),
                Effect.tapError((cause) =>
                  Effect.logWarning("Failed to download SHA256SUMS", { cause }),
                ),
                Effect.mapError(
                  () =>
                    new CodeGraphError({
                      code: "install_failed",
                      detail: "Failed to download SHA256SUMS.",
                    }),
                ),
              ),
            http
              .execute(
                HttpClientRequest.get(archiveAsset.browser_download_url).pipe(
                  HttpClientRequest.setHeader("user-agent", "harpia-codegraph-installer"),
                ),
              )
              .pipe(
                Effect.timeoutOption(Duration.millis(DEFAULT_INSTALL_TIMEOUT_MS)),
                Effect.tapError((cause) =>
                  Effect.logWarning("Failed to download CodeGraph archive", { cause }),
                ),
                Effect.mapError(
                  () =>
                    new CodeGraphError({
                      code: "install_failed",
                      detail: "Failed to download CodeGraph release archive.",
                    }),
                ),
              ),
          ]);

          if (
            Option.isNone(checksumRes) ||
            checksumRes.value.status >= 400 ||
            Option.isNone(archiveRes) ||
            archiveRes.value.status >= 400
          ) {
            return yield* new CodeGraphError({
              code: "install_failed",
              detail: "Download of CodeGraph archive or checksums failed.",
            });
          }

          const checksumText = yield* checksumRes.value.text.pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Failed to read SHA256SUMS content", { cause }),
            ),
            Effect.mapError(
              () =>
                new CodeGraphError({
                  code: "install_failed",
                  detail: "Failed to read SHA256SUMS content.",
                }),
            ),
          );
          const expectedHash = parseSha256Sums(checksumText).get(archiveAsset.name);
          if (expectedHash === undefined) {
            return yield* new CodeGraphError({
              code: "install_failed",
              detail: `SHA256SUMS does not contain an entry for ${archiveAsset.name}.`,
            });
          }

          const archiveBuffer = yield* archiveRes.value.arrayBuffer.pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Failed to buffer CodeGraph archive", { cause }),
            ),
            Effect.mapError(
              () =>
                new CodeGraphError({
                  code: "install_failed",
                  detail: "Failed to buffer downloaded CodeGraph archive.",
                }),
            ),
          );
          const archiveBytes = new Uint8Array(archiveBuffer);
          const actualHash = yield* sha256Hex(archiveBytes);
          if (actualHash !== expectedHash) {
            return yield* new CodeGraphError({
              code: "install_failed",
              detail: "Downloaded archive SHA-256 checksum mismatch.",
            });
          }

          yield* fs.makeDirectory(managedDir, { recursive: true }).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Failed to create managed CodeGraph directory", { cause }),
            ),
            Effect.mapError(
              () =>
                new CodeGraphError({
                  code: "install_failed",
                  detail: "Failed to create managed CodeGraph directory.",
                }),
            ),
          );
          const installStamp = yield* Clock.currentTimeMillis;
          const stagingDir = path.join(managedDir, `.install-${installStamp}`);
          yield* fs.makeDirectory(stagingDir, { recursive: true }).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Failed to create CodeGraph staging directory", { cause }),
            ),
            Effect.mapError(
              () =>
                new CodeGraphError({
                  code: "install_failed",
                  detail: "Failed to create staging directory.",
                }),
            ),
          );

          const archivePath = path.join(stagingDir, archiveAsset.name);
          yield* Effect.ensuring(
            Effect.gen(function* () {
              yield* fs.writeFile(archivePath, archiveBytes).pipe(
                Effect.tapError((cause) =>
                  Effect.logWarning("Failed to write CodeGraph archive to staging", { cause }),
                ),
                Effect.mapError(
                  () =>
                    new CodeGraphError({
                      code: "install_failed",
                      detail: "Failed to write downloaded archive to staging directory.",
                    }),
                ),
              );

              const isZip = archiveAsset.name.toLowerCase().endsWith(".zip");
              const extractEnv =
                isZip && onWindows
                  ? {
                      ...hostEnv,
                      CODEGRAPH_ARCHIVE: archivePath,
                      CODEGRAPH_DEST: stagingDir,
                    }
                  : undefined;

              const listCmd = isZip
                ? onWindows
                  ? {
                      command: "powershell",
                      args: [
                        "-NoProfile",
                        "-Command",
                        "Add-Type -AssemblyName System.IO.Compression.FileSystem; $z = [System.IO.Compression.ZipFile]::OpenRead($env:CODEGRAPH_ARCHIVE); try { $z.Entries | ForEach-Object { $_.FullName } } finally { $z.Dispose() }",
                      ],
                    }
                  : { command: "unzip", args: ["-Z1", archivePath] }
                : { command: "tar", args: ["-tzf", archivePath] };

              const listResult = yield* runner
                .run({
                  command: listCmd.command,
                  args: listCmd.args,
                  cwd: stagingDir,
                  ...(extractEnv !== undefined ? { env: extractEnv } : {}),
                  timeout: Duration.seconds(30),
                  maxOutputBytes: 512 * 1024,
                  outputMode: "error",
                })
                .pipe(
                  Effect.tapError((cause) =>
                    Effect.logWarning("Failed to inspect CodeGraph archive entries", { cause }),
                  ),
                  Effect.mapError(
                    () =>
                      new CodeGraphError({
                        code: "install_failed",
                        detail: "Failed to inspect CodeGraph archive entries before extraction.",
                      }),
                  ),
                );
              if (listResult.code !== 0) {
                return yield* new CodeGraphError({
                  code: "install_failed",
                  detail: `Archive inspection exited with status ${String(listResult.code)}.`,
                });
              }
              const unsafeEntry = listResult.stdout
                .split("\n")
                .find((entry) => isUnsafeArchiveEntry(entry));
              if (unsafeEntry !== undefined) {
                return yield* new CodeGraphError({
                  code: "install_failed",
                  detail: `Archive contains unsafe entry path: ${unsafeEntry.trim()}.`,
                });
              }

              const extractCmd = isZip
                ? onWindows
                  ? {
                      command: "powershell",
                      args: [
                        "-NoProfile",
                        "-Command",
                        "Expand-Archive -LiteralPath $env:CODEGRAPH_ARCHIVE -DestinationPath $env:CODEGRAPH_DEST -Force",
                      ],
                    }
                  : { command: "unzip", args: ["-o", archivePath, "-d", stagingDir] }
                : { command: "tar", args: ["-xzf", archivePath, "-C", stagingDir] };

              const extractResult = yield* runner
                .run({
                  command: extractCmd.command,
                  args: extractCmd.args,
                  cwd: stagingDir,
                  ...(extractEnv !== undefined ? { env: extractEnv } : {}),
                  timeout: Duration.seconds(60),
                  maxOutputBytes: 64 * 1024,
                  outputMode: "truncate",
                })
                .pipe(
                  Effect.tapError((cause) =>
                    Effect.logWarning("Failed to extract CodeGraph archive", { cause }),
                  ),
                  Effect.mapError(
                    () =>
                      new CodeGraphError({
                        code: "install_failed",
                        detail: "Failed to extract CodeGraph archive.",
                      }),
                  ),
                );
              if (extractResult.code !== 0) {
                return yield* new CodeGraphError({
                  code: "install_failed",
                  detail: `Archive extraction exited with status ${String(extractResult.code)}.`,
                });
              }

              const stagingCanonical = yield* canonicalize(stagingDir);

              // Locate extracted binary inside stagingDir (flat or nested) without following symlinks.
              const findExtractedBinary = Effect.fnUntraced(function* (
                dir: string,
                depth: number,
              ): Effect.fn.Return<string | null> {
                const entries = yield* fs
                  .readDirectory(dir)
                  .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
                for (const name of entries) {
                  const candidate = path.join(dir, name);
                  if (acceptedExtractedBinaryNames.includes(name)) {
                    const stat = yield* fs.lstat(candidate).pipe(Effect.option);
                    if (Option.isSome(stat) && stat.value.type === "File") {
                      const real = yield* fs.realPath(candidate).pipe(Effect.option);
                      if (Option.isSome(real) && isWithinRoot(path, real.value, stagingCanonical)) {
                        return real.value;
                      }
                    }
                  }
                }
                if (depth <= 0) return null;
                for (const name of entries) {
                  const candidate = path.join(dir, name);
                  const stat = yield* fs.lstat(candidate).pipe(Effect.option);
                  if (Option.isSome(stat) && stat.value.type === "Directory") {
                    const real = yield* fs.realPath(candidate).pipe(Effect.option);
                    if (Option.isSome(real) && isWithinRoot(path, real.value, stagingCanonical)) {
                      const nested = yield* findExtractedBinary(real.value, depth - 1);
                      if (nested !== null) return nested;
                    }
                  }
                }
                return null;
              });

              const extractedBinary = yield* findExtractedBinary(stagingCanonical, 2);
              if (extractedBinary === null) {
                return yield* new CodeGraphError({
                  code: "install_failed",
                  detail: `Extracted archive did not contain ${managedBinaryName}.`,
                });
              }

              const toolsParentDir = path.dirname(managedDir);
              yield* fs.makeDirectory(toolsParentDir, { recursive: true }).pipe(
                Effect.tapError((cause) =>
                  Effect.logWarning("Failed to create tools directory for CodeGraph", { cause }),
                ),
                Effect.mapError(
                  () =>
                    new CodeGraphError({
                      code: "install_failed",
                      detail: "Failed to create tools directory for CodeGraph.",
                    }),
                ),
              );

              const renameStamp = yield* Clock.currentTimeMillis;
              const isBundleLayout = path.basename(path.dirname(extractedBinary)) === "bin";
              let installedBinaryPath: string;

              if (isBundleLayout) {
                const bundleRoot = path.dirname(path.dirname(extractedBinary));
                const bundleRootReal = yield* fs.realPath(bundleRoot).pipe(Effect.option);
                if (
                  Option.isNone(bundleRootReal) ||
                  !isWithinRoot(path, bundleRootReal.value, stagingCanonical)
                ) {
                  return yield* new CodeGraphError({
                    code: "install_failed",
                    detail: "Extracted bundle root escapes staging directory.",
                  });
                }

                if (!onWindows) {
                  yield* fs.chmod(extractedBinary, 0o755).pipe(Effect.ignore);
                  const bundledNode = path.join(bundleRootReal.value, "node");
                  if (yield* exists(bundledNode)) {
                    yield* fs.chmod(bundledNode, 0o755).pipe(Effect.ignore);
                  }
                }

                const stagedBundleDir = path.join(
                  toolsParentDir,
                  `.codegraph-stage-${renameStamp}`,
                );
                const backupDir = path.join(toolsParentDir, `.codegraph-prev-${renameStamp}`);
                yield* fs.rename(bundleRootReal.value, stagedBundleDir).pipe(
                  Effect.catch(() => fs.copy(bundleRootReal.value, stagedBundleDir)),
                  Effect.tapError((cause) =>
                    Effect.logWarning("Failed to stage CodeGraph bundle", { cause }),
                  ),
                  Effect.mapError(
                    () =>
                      new CodeGraphError({
                        code: "install_failed",
                        detail: "Failed to stage CodeGraph bundle directory.",
                      }),
                  ),
                );

                const hadExisting = yield* exists(managedDir);
                if (hadExisting) {
                  yield* fs.rename(managedDir, backupDir).pipe(
                    Effect.catch(() => fs.remove(managedDir, { recursive: true, force: true })),
                    Effect.tapError((cause) =>
                      Effect.logWarning("Failed to replace previous CodeGraph installation", {
                        cause,
                      }),
                    ),
                    Effect.mapError(
                      () =>
                        new CodeGraphError({
                          code: "install_failed",
                          detail: "Failed to replace previous CodeGraph installation.",
                        }),
                    ),
                  );
                }

                yield* fs.rename(stagedBundleDir, managedDir).pipe(
                  Effect.tapError(() =>
                    Effect.gen(function* () {
                      if (yield* exists(backupDir)) {
                        yield* fs.rename(backupDir, managedDir).pipe(Effect.ignore);
                      }
                      yield* fs
                        .remove(stagedBundleDir, { recursive: true, force: true })
                        .pipe(Effect.ignore);
                    }),
                  ),
                  Effect.mapError(
                    () =>
                      new CodeGraphError({
                        code: "install_failed",
                        detail: "Failed to move CodeGraph bundle into managed path.",
                      }),
                  ),
                );
                yield* fs.remove(backupDir, { recursive: true, force: true }).pipe(Effect.ignore);
                installedBinaryPath = path.join(managedDir, "bin", path.basename(extractedBinary));
              } else {
                const extractedName = path.basename(extractedBinary);
                const flatTarget = path.join(managedDir, extractedName);
                if (!onWindows) {
                  yield* fs.chmod(extractedBinary, 0o755).pipe(Effect.ignore);
                }
                yield* fs.makeDirectory(managedDir, { recursive: true }).pipe(Effect.ignore);
                const tmpTarget = path.join(managedDir, `.${extractedName}.tmp-${renameStamp}`);
                yield* fs.copyFile(extractedBinary, tmpTarget).pipe(
                  Effect.tapError((cause) =>
                    Effect.logWarning("Failed to stage CodeGraph binary", { cause }),
                  ),
                  Effect.mapError(
                    () =>
                      new CodeGraphError({
                        code: "install_failed",
                        detail: "Failed to stage CodeGraph binary.",
                      }),
                  ),
                );
                if (!onWindows) {
                  yield* fs.chmod(tmpTarget, 0o755).pipe(Effect.ignore);
                }
                yield* fs.rename(tmpTarget, flatTarget).pipe(
                  Effect.tapError((cause) =>
                    Effect.logWarning("Failed to move CodeGraph binary into managed path", {
                      cause,
                    }),
                  ),
                  Effect.mapError(
                    () =>
                      new CodeGraphError({
                        code: "install_failed",
                        detail: "Failed to move CodeGraph binary into managed path.",
                      }),
                  ),
                );
                installedBinaryPath = flatTarget;
              }

              const verified = yield* probeBinaryVersion(installedBinaryPath, config);
              if (!verified.ok) {
                return yield* new CodeGraphError({
                  code: "install_failed",
                  detail: `Installed CodeGraph binary failed verification: ${verified.error}`,
                });
              }

              // Auto-enable CodeGraph after a verified managed install so the user does not have
              // to perform a second manual toggle step.
              yield* configLock.withPermits(1)(
                Effect.gen(function* () {
                  const current = yield* readConfigUnlocked();
                  yield* writeConfigUnlocked({
                    ...current,
                    enabled: true,
                    ...(current.binaryPath !== null && !(yield* exists(current.binaryPath))
                      ? { binaryPath: null }
                      : {}),
                  });
                }),
              );
            }),
            fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore),
          );
        });

        yield* installEffect.pipe(
          Effect.tapError((err) =>
            Effect.sync(() => {
              lastGlobalError = err.detail;
            }),
          ),
          Effect.ensuring(
            Effect.gen(function* () {
              installingBinary = false;
              yield* emitStatus();
            }),
          ),
        );

        cachedBinaryStatus = null;
        return yield* buildSnapshot({ refreshBinary: true });
      }),
    );
  });

  const enqueueOperation = Effect.fnUntraced(function* (
    kind: "index" | "sync",
    input?: {
      readonly projectId?: string | undefined;
      readonly repoPath?: string | undefined;
    },
  ): Effect.fn.Return<CodeGraphActionResult, CodeGraphError> {
    const config = yield* getConfig();
    yield* requireBinary(config);

    const { targets, skipped } = yield* collectTargetRepos(config, {
      projectId: input?.projectId,
      repoPath: input?.repoPath,
      kind,
    });

    const queuedRepoPaths: Array<string> = [];
    const skippedRepoPaths: Array<string> = [...skipped];

    const eligibleTargets: Array<string> = [];
    for (const canonicalPath of targets) {
      if (kind === "sync") {
        const { hasIndex } = yield* measureCodeGraphDirBytes(canonicalPath);
        if (!hasIndex) {
          skippedRepoPaths.push(canonicalPath);
          continue;
        }
      }
      eligibleTargets.push(canonicalPath);
    }

    yield* queueLock.withPermits(1)(
      Effect.sync(() => {
        for (const canonicalPath of eligibleTargets) {
          if (
            activeJobs.has(canonicalPath) ||
            pendingQueue.some((entry) => entry.canonicalPath === canonicalPath)
          ) {
            skippedRepoPaths.push(canonicalPath);
            continue;
          }
          pendingQueue.push({ canonicalPath, kind });
          queuedRepoPaths.push(canonicalPath);
        }

        if (queuedRepoPaths.length > 0) {
          lastGlobalError = null;
        }
      }),
    );
    yield* pumpQueue();
    const snapshot = yield* buildSnapshot();
    return {
      queuedRepoPaths,
      skippedRepoPaths,
      snapshot,
    };
  });

  const index: CodeGraphService["Service"]["index"] = Effect.fn("CodeGraphService.index")(
    function* (input) {
      return yield* enqueueOperation("index", input);
    },
  );

  const sync: CodeGraphService["Service"]["sync"] = Effect.fn("CodeGraphService.sync")(
    function* (input) {
      return yield* enqueueOperation("sync", input);
    },
  );

  const cancelMatching = Effect.fnUntraced(function* (
    predicate: (canonicalPath: string) => boolean,
  ) {
    const { cancelledPending, toInterrupt } = yield* queueLock.withPermits(1)(
      Effect.sync(() => {
        let removedPending = 0;
        for (let idx = pendingQueue.length - 1; idx >= 0; idx--) {
          if (predicate(pendingQueue[idx]!.canonicalPath)) {
            pendingQueue.splice(idx, 1);
            removedPending += 1;
          }
        }

        const matchingActive: Array<ActiveJob> = [];
        for (const job of activeJobs.values()) {
          if (predicate(job.canonicalPath)) {
            matchingActive.push(job);
          }
        }

        return { cancelledPending: removedPending, toInterrupt: matchingActive };
      }),
    );

    let cancelledCount = cancelledPending;

    for (const job of toInterrupt) {
      cancelledCount += 1;
      yield* Fiber.interrupt(job.fiber).pipe(
        Effect.timeoutOption(Duration.millis(DEFAULT_DRAIN_WAIT_MS)),
        Effect.ignoreCause({ log: true }),
      );
      yield* queueLock.withPermits(1)(
        Effect.sync(() => {
          if (activeJobs.get(job.canonicalPath)?.fiber === job.fiber) {
            activeJobs.delete(job.canonicalPath);
          }
        }),
      );
    }

    yield* emitStatus();
    return cancelledCount;
  });

  const cancelQueue: CodeGraphService["Service"]["cancelQueue"] = Effect.fn(
    "CodeGraphService.cancelQueue",
  )(function* (input) {
    const targetCanonical =
      input?.repoPath !== undefined ? yield* canonicalize(input.repoPath) : null;
    const cancelledCount = yield* cancelMatching((candidate) =>
      targetCanonical === null ? true : candidate === targetCanonical,
    );
    yield* pumpQueue();
    const snapshot = yield* buildSnapshot();
    return {
      cancelledCount,
      snapshot,
    };
  });

  const removeIndex: CodeGraphService["Service"]["removeIndex"] = Effect.fn(
    "CodeGraphService.removeIndex",
  )(function* (input) {
    const config = yield* getConfig();
    const binaryOption = yield* requireBinary(config).pipe(Effect.option);
    const { targets } = yield* collectTargetRepos(config, {
      projectId: input?.projectId,
      repoPath: input?.repoPath,
      kind: "index",
    });

    const removedRepoPaths: Array<string> = [];
    for (const canonicalPath of targets) {
      yield* cancelMatching((candidate) => candidate === canonicalPath);
      const dir = path.join(canonicalPath, ".codegraph");
      const existed = yield* exists(dir);

      if (Option.isSome(binaryOption) && existed) {
        const invocation = yield* resolveBinaryInvocation(binaryOption.value, [
          "uninit",
          "-f",
          canonicalPath,
        ]);
        yield* runner
          .run({
            command: invocation.command,
            args: invocation.args,
            cwd: canonicalPath,
            env: buildSubprocessEnv(hostEnv, config),
            timeout: Duration.seconds(30),
            maxOutputBytes: 32 * 1024,
            outputMode: "truncate",
          })
          .pipe(Effect.ignoreCause({ log: true }));
      }

      if (yield* exists(dir)) {
        yield* fs.remove(dir, { recursive: true, force: true }).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Failed to remove .codegraph directory", { canonicalPath, cause }),
          ),
          Effect.mapError(
            () =>
              new CodeGraphError({
                code: "storage_error",
                detail: `Failed to remove .codegraph directory at ${canonicalPath}.`,
              }),
          ),
        );
      }

      repoStates.delete(canonicalPath);
      if (existed) {
        removedRepoPaths.push(canonicalPath);
      }
    }

    yield* emitStatus();
    const snapshot = yield* buildSnapshot();
    return {
      removedRepoPaths,
      snapshot,
    };
  });

  const subscribeStatus: CodeGraphService["Service"]["subscribeStatus"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const initial = yield* buildStatusEvent();
        const updates = Stream.fromPubSub(statusPubSub);
        return Stream.concat(Stream.succeed(initial), updates).pipe(
          Stream.changesWith(statusEventsEqual),
        );
      }),
    );

  const explore: CodeGraphService["Service"]["explore"] = Effect.fn("CodeGraphService.explore")(
    function* (input) {
      const config = yield* getConfig();
      if (!config.enabled) {
        return yield* new CodeGraphError({
          code: "disabled",
          detail: "CodeGraph is disabled. Enable it in Settings before querying.",
        });
      }

      const query = input.query.trim();
      if (query.length === 0) {
        return yield* new CodeGraphError({
          code: "invalid_request",
          detail: "Explore query must be a non-empty string.",
        });
      }

      const binary = yield* requireBinary(config);
      const requestedRaw = input.repoPath ?? input.cwd;
      if (requestedRaw === undefined || requestedRaw.trim().length === 0) {
        return yield* new CodeGraphError({
          code: "invalid_request",
          detail: "Either repoPath or cwd must be provided.",
        });
      }

      const canonicalRequested = yield* canonicalize(requestedRaw);
      const allowedRoots = yield* allowedWorkspaceRoots(input.projectId);

      // Find the most specific allowed root containing canonicalRequested.
      let matchedRoot: string | null = null;
      for (const root of allowedRoots) {
        if (isWithinRoot(path, canonicalRequested, root)) {
          if (matchedRoot === null || root.length > matchedRoot.length) {
            matchedRoot = root;
          }
        }
      }

      if (matchedRoot === null) {
        // Also check if canonicalRequested is a linked worktree of an allowed base repo.
        const wtCheck = yield* resolveWorktreeInfo(canonicalRequested);
        if (
          wtCheck.isWorktree &&
          wtCheck.baseRepoPath !== null &&
          allowedRoots.some((root) => isWithinRoot(path, wtCheck.baseRepoPath!, root))
        ) {
          matchedRoot = canonicalRequested;
        }
      }

      const runExploreSingle = Effect.fnUntraced(function* (
        effectiveRepoPath: string,
        metadata: CodeGraphExploreMetadata,
        maxOutputBytes: number,
      ) {
        const rawMaxFiles =
          input.maxFiles !== undefined && Number.isFinite(input.maxFiles)
            ? Math.trunc(input.maxFiles)
            : DEFAULT_EXPLORE_MAX_FILES;
        const clampedMaxFiles = Math.min(50, Math.max(1, rawMaxFiles));
        const args: Array<string> = [
          "explore",
          "-p",
          effectiveRepoPath,
          "--max-files",
          String(clampedMaxFiles),
          "--",
          query,
        ];

        return yield* exploreSemaphore.withPermits(1)(
          Effect.gen(function* () {
            if (activeJobs.has(effectiveRepoPath)) {
              return yield* new CodeGraphError({
                code: "not_indexed",
                detail: "Repository is currently being indexed. Retry once indexing completes.",
              });
            }

            const invocation = yield* resolveBinaryInvocation(binary, args);
            const result = yield* runner
              .run({
                command: invocation.command,
                args: invocation.args,
                cwd: effectiveRepoPath,
                env: buildSubprocessEnv(hostEnv, config),
                timeout: Duration.millis(exploreTimeoutMs),
                maxOutputBytes,
                outputMode: "truncate",
              })
              .pipe(
                Effect.mapError((err) => {
                  switch (err._tag) {
                    case "ProcessTimeoutError":
                      return new CodeGraphError({
                        code: "timeout",
                        detail: `CodeGraph explore timed out after ${Math.round(exploreTimeoutMs / 1000)}s.`,
                      });
                    default:
                      return new CodeGraphError({
                        code: "process_failed",
                        detail: "Failed to execute CodeGraph explore subprocess.",
                      });
                  }
                }),
              );

            if (result.code !== 0) {
              const stderrTail = result.stderr.trim().slice(-500);
              return yield* new CodeGraphError({
                code: "process_failed",
                detail:
                  stderrTail.length > 0
                    ? `CodeGraph explore failed (exit ${String(result.code)}): ${stderrTail}`
                    : `CodeGraph explore failed with exit code ${String(result.code)}.`,
              });
            }

            const bounded = truncateUtf8Bytes(result.stdout, maxOutputBytes);
            return {
              output: bounded.text,
              repoPath: effectiveRepoPath,
              truncated: result.stdoutTruncated || bounded.truncated,
              metadata,
            } satisfies CodeGraphExploreResult;
          }),
        );
      });

      if (matchedRoot === null) {
        // Multi-root container folder: verify canonicalRequested is itself within an allowed
        // project container root or TaskFolder projectPath so ancestor paths cannot span projects.
        const projects = yield* listProjects();
        const filteredProjects =
          input.projectId !== undefined
            ? projects.filter((project) => project.projectId === input.projectId)
            : projects;
        const taskFolders = Option.isSome(taskFolderStoreOption)
          ? yield* taskFolderStoreOption.value.list.pipe(
              Effect.orElseSucceed((): ReadonlyArray<TaskFolder> => []),
            )
          : [];
        const filteredTaskFolders =
          input.projectId !== undefined
            ? taskFolders.filter((tf) => tf.projectId === input.projectId)
            : taskFolders;

        const containerRoots: Array<string> = [];
        const matchedProjectIds = new Set<ProjectId>();
        const matchedTaskFolders: Array<TaskFolder> = [];

        for (const project of filteredProjects) {
          const canonicalRoot = yield* canonicalize(project.workspaceRoot);
          containerRoots.push(canonicalRoot);
          if (canonicalRoot === canonicalRequested) {
            matchedProjectIds.add(project.projectId);
          }
          for (const folder of project.trackedFolders) {
            containerRoots.push(yield* canonicalize(folder.path));
          }
        }
        for (const tf of filteredTaskFolders) {
          const canonicalTfPath = yield* canonicalize(tf.projectPath);
          containerRoots.push(canonicalTfPath);
          if (canonicalTfPath === canonicalRequested) {
            matchedProjectIds.add(tf.projectId);
            matchedTaskFolders.push(tf);
          }
        }

        const withinAllowedContainer = containerRoots.some((containerRoot) =>
          isWithinRoot(path, canonicalRequested, containerRoot),
        );
        if (!withinAllowedContainer) {
          return yield* new CodeGraphError({
            code: "path_outside_workspace",
            detail: "Requested path is outside allowed project Git repositories.",
          });
        }

        const allowedRootSet = new Set(allowedRoots);
        const nestedRootSet = new Set<string>(
          allowedRoots.filter((root) => isWithinRoot(path, root, canonicalRequested)),
        );

        const tfBaseRepoPaths = new Set<string>();
        for (const tf of matchedTaskFolders) {
          for (const repo of tf.repositories) {
            const wtCanonical = yield* canonicalize(repo.worktreePath);
            const baseCanonical = yield* canonicalize(repo.repositoryPath);
            tfBaseRepoPaths.add(baseCanonical);
            if (allowedRootSet.has(wtCanonical)) {
              nestedRootSet.add(wtCanonical);
            }
          }
        }

        if (matchedProjectIds.size > 0) {
          for (const project of filteredProjects) {
            if (!matchedProjectIds.has(project.projectId)) continue;
            const discovered = yield* discoverProjectRepos(project);
            for (const repo of discovered.gitRepos) {
              if (tfBaseRepoPaths.has(repo.canonicalPath)) continue;
              if (allowedRootSet.has(repo.canonicalPath)) {
                nestedRootSet.add(repo.canonicalPath);
              }
            }
          }
        }

        const nestedRoots = [...nestedRootSet];
        if (nestedRoots.length === 0) {
          return yield* new CodeGraphError({
            code: "path_outside_workspace",
            detail: "Requested path is outside allowed project Git repositories.",
          });
        }

        const indexedNested: Array<{
          readonly label: string;
          readonly effectiveRepoPath: string;
          readonly metadata: CodeGraphExploreMetadata;
        }> = [];
        const seenEffective = new Set<string>();
        let anyIndexing = false;
        for (const root of nestedRoots) {
          const wtInfo = yield* resolveWorktreeInfo(root);
          let effectiveRepoPath = root;
          let meta: CodeGraphExploreMetadata = {
            resolvedFromBaseRepo: false,
            baseRepoHeadSha: null,
            worktreeHeadSha: null,
            headShaMismatch: false,
          };
          if (
            wtInfo.isWorktree &&
            wtInfo.baseRepoPath !== null &&
            config.worktreeMode === "base_repo"
          ) {
            effectiveRepoPath = wtInfo.baseRepoPath;
            const [baseSha, wtSha] = yield* Effect.all([
              resolveHeadSha(wtInfo.baseRepoPath),
              resolveHeadSha(root),
            ]);
            meta = {
              resolvedFromBaseRepo: true,
              baseRepoHeadSha: baseSha,
              worktreeHeadSha: wtSha,
              headShaMismatch: baseSha !== null && wtSha !== null && baseSha !== wtSha,
            };
          } else if (wtInfo.isWorktree) {
            const wtSha = yield* resolveHeadSha(root);
            meta = {
              resolvedFromBaseRepo: false,
              baseRepoHeadSha: null,
              worktreeHeadSha: wtSha,
              headShaMismatch: false,
            };
          }
          if (seenEffective.has(effectiveRepoPath)) continue;
          seenEffective.add(effectiveRepoPath);

          if (activeJobs.has(effectiveRepoPath)) {
            anyIndexing = true;
            continue;
          }
          const { hasIndex } = yield* measureCodeGraphDirBytes(effectiveRepoPath);
          if (hasIndex) {
            const rel = path.relative(canonicalRequested, root);
            indexedNested.push({
              label: rel === "" || rel.startsWith("..") ? path.basename(root) : rel,
              effectiveRepoPath,
              metadata: meta,
            });
          }
        }

        if (indexedNested.length === 0) {
          if (anyIndexing) {
            return yield* new CodeGraphError({
              code: "not_indexed",
              detail: "Repository is currently being indexed. Retry once indexing completes.",
            });
          }
          const labels = nestedRoots
            .slice(0, 8)
            .map((r) => {
              const rel = path.relative(canonicalRequested, r);
              return rel === "" || rel.startsWith("..") ? path.basename(r) : rel;
            })
            .join(", ");
          return yield* new CodeGraphError({
            code: "not_indexed",
            detail: `No nested Git repositories under ${canonicalRequested} are indexed yet (${labels}${nestedRoots.length > 8 ? ", ..." : ""}). Run CodeGraph indexing from Settings first.`,
          });
        }

        if (indexedNested.length === 1) {
          const only = indexedNested[0]!;
          return yield* runExploreSingle(
            only.effectiveRepoPath,
            only.metadata,
            exploreMaxOutputBytes,
          );
        }

        const queryLower = query.toLowerCase();
        const scored = [...indexedNested].sort((a, b) => {
          const relA = a.label.toLowerCase();
          const relB = b.label.toLowerCase();
          const tokensA = relA.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
          const tokensB = relB.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
          const scoreA = tokensA.filter((t) => queryLower.includes(t)).length;
          const scoreB = tokensB.filter((t) => queryLower.includes(t)).length;
          if (scoreA !== scoreB) return scoreB - scoreA;
          return relA.localeCompare(relB);
        });

        const MAX_MULTI_ROOT_REPOS = 4;
        const selected = scored.slice(0, MAX_MULTI_ROOT_REPOS);
        const perRepoBudget = Math.max(
          4 * 1024,
          Math.floor(exploreMaxOutputBytes / selected.length),
        );
        const sections: Array<string> = [];
        let truncated = false;

        for (const entry of selected) {
          const res = yield* runExploreSingle(
            entry.effectiveRepoPath,
            entry.metadata,
            perRepoBudget,
          ).pipe(Effect.option);
          if (Option.isSome(res)) {
            if (res.value.truncated) truncated = true;
            const trimmed = res.value.output.trim();
            if (trimmed.length > 0) {
              sections.push(`=== ${entry.label} ===\n${trimmed}`);
            }
          }
        }

        if (sections.length === 0) {
          return yield* new CodeGraphError({
            code: "process_failed",
            detail: "CodeGraph explore returned no results across indexed nested repositories.",
          });
        }

        if (scored.length > selected.length) {
          const remaining = scored
            .slice(selected.length)
            .map((entry) => entry.label)
            .join(", ");
          sections.push(
            `[Note: Searched ${String(selected.length)} of ${String(scored.length)} indexed repositories. Pass path="<repo>" to query a specific repository: ${remaining}.]`,
          );
        }

        const boundedCombined = truncateUtf8Bytes(sections.join("\n\n"), exploreMaxOutputBytes);
        if (boundedCombined.truncated) {
          truncated = true;
        }

        return {
          output: boundedCombined.text,
          repoPath: canonicalRequested,
          truncated,
          metadata: {
            resolvedFromBaseRepo: selected.some((entry) => entry.metadata.resolvedFromBaseRepo),
            baseRepoHeadSha: null,
            worktreeHeadSha: null,
            headShaMismatch: selected.some((entry) => entry.metadata.headShaMismatch),
          },
        } satisfies CodeGraphExploreResult;
      }

      const wtInfo = yield* resolveWorktreeInfo(matchedRoot);
      let effectiveRepoPath = matchedRoot;
      let metadata: CodeGraphExploreMetadata = {
        resolvedFromBaseRepo: false,
        baseRepoHeadSha: null,
        worktreeHeadSha: null,
        headShaMismatch: false,
      };

      if (
        wtInfo.isWorktree &&
        wtInfo.baseRepoPath !== null &&
        config.worktreeMode === "base_repo"
      ) {
        effectiveRepoPath = wtInfo.baseRepoPath;
        const [baseSha, wtSha] = yield* Effect.all([
          resolveHeadSha(wtInfo.baseRepoPath),
          resolveHeadSha(matchedRoot),
        ]);
        metadata = {
          resolvedFromBaseRepo: true,
          baseRepoHeadSha: baseSha,
          worktreeHeadSha: wtSha,
          headShaMismatch: baseSha !== null && wtSha !== null && baseSha !== wtSha,
        };
      } else if (wtInfo.isWorktree) {
        const wtSha = yield* resolveHeadSha(matchedRoot);
        metadata = {
          resolvedFromBaseRepo: false,
          baseRepoHeadSha: null,
          worktreeHeadSha: wtSha,
          headShaMismatch: false,
        };
      }

      if (activeJobs.has(effectiveRepoPath)) {
        return yield* new CodeGraphError({
          code: "not_indexed",
          detail: "Repository is currently being indexed. Retry once indexing completes.",
        });
      }

      const { hasIndex } = yield* measureCodeGraphDirBytes(effectiveRepoPath);
      if (!hasIndex) {
        return yield* new CodeGraphError({
          code: "not_indexed",
          detail: `Repository at ${effectiveRepoPath} is not indexed yet. Run CodeGraph indexing from Settings first.`,
        });
      }

      return yield* runExploreSingle(effectiveRepoPath, metadata, exploreMaxOutputBytes);
    },
  );

  const drainAndCancelForPath: CodeGraphService["Service"]["drainAndCancelForPath"] = Effect.fn(
    "CodeGraphService.drainAndCancelForPath",
  )(function* (worktreePath) {
    yield* Effect.gen(function* () {
      const resolved = path.resolve(expandHomePath(worktreePath.trim(), homeDir));
      const canonical = yield* canonicalize(worktreePath);
      const matches = (candidate: string) =>
        candidate === canonical ||
        candidate === resolved ||
        isWithinRoot(path, candidate, canonical) ||
        isWithinRoot(path, candidate, resolved);

      yield* cancelMatching(matches);
      for (const key of repoStates.keys()) {
        if (matches(key)) {
          repoStates.delete(key);
        }
      }
      yield* pumpQueue();
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("CodeGraphService.drainAndCancelForPath encountered non-fatal error", {
          worktreePath,
          cause,
        }),
      ),
    );
  });

  const isEnabled: CodeGraphService["Service"]["isEnabled"] = Effect.fn(
    "CodeGraphService.isEnabled",
  )(function* () {
    if (!platformSupported) return false;
    const config = yield* getConfig().pipe(Effect.orElseSucceed(() => DEFAULT_CONFIG));
    return config.enabled;
  });

  // Subscribe to TaskFolderStore.stream to evict stale status entries when worktrees disappear.
  if (Option.isSome(taskFolderStoreOption)) {
    let knownWorktreePaths = new Set<string>();
    const watchTaskFolders = taskFolderStoreOption.value.stream.pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          const currentPaths = new Set<string>();
          for (const tf of event.taskFolders) {
            if (tf.projectIsWorktree) {
              currentPaths.add(yield* canonicalize(tf.projectPath));
            }
            for (const repo of tf.repositories) {
              currentPaths.add(yield* canonicalize(repo.worktreePath));
            }
          }
          for (const previous of knownWorktreePaths) {
            if (!currentPaths.has(previous)) {
              yield* drainAndCancelForPath(previous);
            }
          }
          knownWorktreePaths = currentPaths;
        }),
      ),
      Effect.ignoreCause({ log: true }),
    );
    yield* Effect.forkIn(watchTaskFolders, serviceScope);
  }

  return CodeGraphService.of({
    getSnapshot,
    updateConfig,
    checkStatus,
    installBinary,
    index,
    sync,
    cancelQueue,
    removeIndex,
    subscribeStatus,
    explore,
    drainAndCancelForPath,
    isEnabled,
  });
});

export const layer = Layer.effect(CodeGraphService, make());

export const layerWithOptions = (options: CodeGraphServiceOptions) =>
  Layer.effect(CodeGraphService, make(options));
