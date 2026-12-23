// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous child_process helper for temp git repo fixtures in tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, type TaskFolder, type WorkspaceTaskFoldersEvent } from "@harpia/contracts";
import * as HostProcess from "@harpia/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as CodeGraphService from "./CodeGraphService.ts";

function runGitSync(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

function initGitRepoSync(repoDir: string): void {
  runGitSync(repoDir, ["init", "-q"]);
  runGitSync(repoDir, ["config", "user.name", "Test User"]);
  runGitSync(repoDir, ["config", "user.email", "test@example.com"]);
}

function makeProjectRow(input: {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly trackedFolders?: ReadonlyArray<{ readonly path: string; readonly name: string }>;
}): ProjectStore.ProjectRow {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    projectId: ProjectId.make(input.id),
    title: input.title,
    hasCustomTitle: false,
    workspaceRoot: input.workspaceRoot,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    faviconPath: null,
    projectIcon: null,
    scripts: [],
    trackedFolders: input.trackedFolders ?? [],
    pinnedAt: null,
    pinOrderKey: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
}

function makeMockProjectStoreLayer(projects: ReadonlyArray<ProjectStore.ProjectRow>) {
  return Layer.succeed(
    ProjectStore.ProjectStoreV2,
    ProjectStore.ProjectStoreV2.of({
      apply: () => Effect.void,
      get: (projectId: ProjectId) =>
        Effect.succeed(
          Option.fromUndefinedOr(projects.find((project) => project.projectId === projectId)),
        ),
      list: () => Effect.succeed(projects),
      findActiveByWorkspaceRoot: (workspaceRoot: string) =>
        Effect.succeed(
          Option.fromUndefinedOr(
            projects.find((project) => project.workspaceRoot === workspaceRoot),
          ),
        ),
      listShells: () => Effect.succeed([]),
      findShellById: () => Effect.succeedNone,
    } as unknown as ProjectStore.ProjectStoreV2["Service"]),
  );
}

// Lightweight fake codegraph v1.6.7 CLI recording invocations, env vars, and active concurrency.
const createFakeCodeGraphBinary = Effect.fn("createFakeCodeGraphBinary")(function* (
  binDir: string,
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(binDir, { recursive: true });
  yield* fs.makeDirectory(stateDir, { recursive: true });

  const scriptPath = path.join(binDir, "fake-codegraph");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

const stateDir = ${JSON.stringify(stateDir)};
const args = process.argv.slice(2);
const cmd = args[0] || "";

function logInvocation() {
  const record = {
    args,
    env: {
      CODEGRAPH_NO_DOWNLOAD: process.env.CODEGRAPH_NO_DOWNLOAD ?? null,
      CODEGRAPH_TELEMETRY: process.env.CODEGRAPH_TELEMETRY ?? null,
      DO_NOT_TRACK: process.env.DO_NOT_TRACK ?? null,
      CODEGRAPH_NO_UPDATE_CHECK: process.env.CODEGRAPH_NO_UPDATE_CHECK ?? null,
      CODEGRAPH_PARSE_WORKERS: process.env.CODEGRAPH_PARSE_WORKERS ?? null,
      CODEGRAPH_NO_PARALLEL_RESOLVE: process.env.CODEGRAPH_NO_PARALLEL_RESOLVE ?? null,
    },
  };
  fs.appendFileSync(path.join(stateDir, "invocations.ndjson"), JSON.stringify(record) + "\\n");
}

function trackConcurrency(bucket, fn) {
  const dir = path.join(stateDir, "active-" + bucket);
  fs.mkdirSync(dir, { recursive: true });
  const marker = path.join(dir, String(process.pid) + "-" + Date.now() + "-" + Math.random());
  fs.writeFileSync(marker, "1");
  const current = fs.readdirSync(dir).length;
  const maxFile = path.join(stateDir, "max-" + bucket + ".txt");
  const prev = fs.existsSync(maxFile) ? Number(fs.readFileSync(maxFile, "utf8")) : 0;
  if (current > prev) fs.writeFileSync(maxFile, String(current));
  const cleanup = () => {
    try { fs.unlinkSync(marker); } catch {}
  };
  process.on("SIGTERM", () => { cleanup(); process.exit(143); });
  process.on("SIGINT", () => { cleanup(); process.exit(130); });
  return Promise.resolve()
    .then(fn)
    .finally(cleanup);
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  if (cmd === "--version") {
    process.stdout.write("codegraph 1.6.7\\n");
    return;
  }

  logInvocation();

  const behaviorFile = path.join(stateDir, "behavior.json");
  const behavior = fs.existsSync(behaviorFile)
    ? JSON.parse(fs.readFileSync(behaviorFile, "utf8"))
    : {};

  if (cmd === "init") {
    const repoPath = args[args.length - 1];
    await trackConcurrency("index", async () => {
      if (behavior.indexDelayMs) await delay(behavior.indexDelayMs);
      const cgDir = path.join(repoPath, ".codegraph");
      fs.mkdirSync(cgDir, { recursive: true });
      if (args.includes("--local-only")) {
        fs.writeFileSync(path.join(cgDir, ".gitignore"), "*\\n");
      }
      fs.writeFileSync(path.join(cgDir, "codegraph.db"), "sqlite-mock-bytes");
    });
    return;
  }

  if (cmd === "sync") {
    const repoPath = args[args.length - 1];
    await trackConcurrency("index", async () => {
      if (behavior.indexDelayMs) await delay(behavior.indexDelayMs);
      const cgDir = path.join(repoPath, ".codegraph");
      fs.mkdirSync(cgDir, { recursive: true });
      fs.writeFileSync(path.join(cgDir, "codegraph.db"), "sqlite-mock-bytes-synced");
    });
    return;
  }

  if (cmd === "status") {
    process.stdout.write(JSON.stringify({ nodes: 42, edges: 108, lastIndexedAt: "2026-01-01T00:00:00.000Z" }) + "\\n");
    return;
  }

  if (cmd === "uninit") {
    const repoPath = args[args.length - 1];
    fs.rmSync(path.join(repoPath, ".codegraph"), { recursive: true, force: true });
    return;
  }

  if (cmd === "explore") {
    const pIdx = args.indexOf("-p");
    const repoPath = pIdx >= 0 ? args[pIdx + 1] : process.cwd();
    const query = args[args.length - 1] || "";
    await trackConcurrency("explore", async () => {
      if (behavior.exploreDelayMs) await delay(behavior.exploreDelayMs);
      if (behavior.exploreOutputBytes) {
        process.stdout.write("x".repeat(behavior.exploreOutputBytes));
        return;
      }
      process.stdout.write(JSON.stringify({ repoPath, query, symbols: ["SymbolA"] }) + "\\n");
    });
    return;
  }

  process.stderr.write("unknown command: " + cmd + "\\n");
  process.exit(2);
}

main().catch((err) => {
  process.stderr.write(String(err) + "\\n");
  process.exit(1);
});
`;
  yield* fs.writeFileString(scriptPath, script);
  yield* fs.chmod(scriptPath, 0o755);
  return scriptPath;
});

const waitForIdle = (service: CodeGraphService.CodeGraphService["Service"]) =>
  service.subscribeStatus().pipe(
    Stream.filter((event) => event.phase === "idle" && event.queueLength === 0),
    Stream.runHead,
    Effect.asVoid,
  );

describe("CodeGraphService", () => {
  it.effect(
    "serializes indexing by default (Semaphore 1), allows opt-in concurrency 2, and deduplicates canonical paths",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempRoot = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "harpia-cg-serial-" }),
          );
          const fakeStateDir = path.join(tempRoot, "fake-state");
          const fakeBin = yield* createFakeCodeGraphBinary(
            path.join(tempRoot, "bin"),
            fakeStateDir,
          );
          yield* fs.writeFileString(
            path.join(fakeStateDir, "behavior.json"),
            JSON.stringify({ indexDelayMs: 120 }),
          );

          const repo1 = path.join(tempRoot, "repo-1");
          const repo2 = path.join(tempRoot, "repo-2");
          const repo3 = path.join(tempRoot, "repo-3");
          for (const dir of [repo1, repo2, repo3]) {
            yield* fs.makeDirectory(dir, { recursive: true });
            initGitRepoSync(dir);
          }
          const repo1Link = path.join(tempRoot, "repo-1-symlink");
          yield* fs.symlink(repo1, repo1Link);

          const projects = [
            makeProjectRow({ id: "p1", title: "R1", workspaceRoot: repo1 }),
            makeProjectRow({ id: "p2", title: "R2", workspaceRoot: repo2 }),
            makeProjectRow({ id: "p3", title: "R3", workspaceRoot: repo3 }),
          ];

          const configLayer = ServerConfig.layerTest(tempRoot, { prefix: "harpia-cg-cfg-" });
          const serviceLayer = CodeGraphService.layer.pipe(
            Layer.provide(configLayer),
            Layer.provide(makeMockProjectStoreLayer(projects)),
          );
          const testLayer = Layer.mergeAll(configLayer, serviceLayer).pipe(
            Layer.provideMerge(NodeServices.layer),
          );

          yield* Effect.gen(function* () {
            const service = yield* CodeGraphService.CodeGraphService;
            yield* service.updateConfig({ enabled: true, binaryPath: fakeBin });

            const first = yield* service.index();
            expect(first.queuedRepoPaths.length).toBe(3);

            // Symlink pointing to already-queued/active repo1 must be deduplicated by canonical path.
            const dup = yield* service.index({ repoPath: repo1Link });
            expect(dup.queuedRepoPaths.length).toBe(0);
            expect(dup.skippedRepoPaths).toContain(repo1);

            yield* waitForIdle(service);

            const maxConcurrencyDefault = Number(
              yield* fs.readFileString(path.join(fakeStateDir, "max-index.txt")),
            );
            expect(maxConcurrencyDefault).toBe(1);

            // Opt-in concurrency 2
            yield* fs.writeFileString(path.join(fakeStateDir, "max-index.txt"), "0");
            yield* service.removeIndex();
            yield* service.updateConfig({ maxConcurrentIndexJobs: 2 });
            yield* service.index();
            yield* waitForIdle(service);

            const maxConcurrencyOptIn = Number(
              yield* fs.readFileString(path.join(fakeStateDir, "max-index.txt")),
            );
            expect(maxConcurrencyOptIn).toBe(2);
          }).pipe(Effect.provide(testLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "discovers multi-root nested Git repos, marks non-Git folders skipped_non_git, and passes env hardening",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempRoot = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "harpia-cg-multi-" }),
          );
          const fakeStateDir = path.join(tempRoot, "fake-state");
          const fakeBin = yield* createFakeCodeGraphBinary(
            path.join(tempRoot, "bin"),
            fakeStateDir,
          );

          const containerRoot = path.join(tempRoot, "workspace");
          const gitRepoA = path.join(containerRoot, "service-a");
          const gitRepoB = path.join(containerRoot, "service-b");
          const plainFolder = path.join(containerRoot, "docs-plain");
          for (const dir of [gitRepoA, gitRepoB, plainFolder]) {
            yield* fs.makeDirectory(dir, { recursive: true });
          }
          initGitRepoSync(gitRepoA);
          initGitRepoSync(gitRepoB);

          const projects = [
            makeProjectRow({
              id: "multi-1",
              title: "Container",
              workspaceRoot: containerRoot,
              trackedFolders: [{ path: plainFolder, name: "docs-plain" }],
            }),
          ];

          const configLayer = ServerConfig.layerTest(tempRoot, { prefix: "harpia-cg-multi-cfg-" });
          const serviceLayer = CodeGraphService.layer.pipe(
            Layer.provide(configLayer),
            Layer.provide(makeMockProjectStoreLayer(projects)),
          );
          const testLayer = Layer.mergeAll(configLayer, serviceLayer).pipe(
            Layer.provideMerge(NodeServices.layer),
          );

          yield* Effect.gen(function* () {
            const service = yield* CodeGraphService.CodeGraphService;
            yield* service.updateConfig({
              enabled: true,
              binaryPath: fakeBin,
              parseWorkers: 2,
              noParallelResolve: true,
            });

            const snapBefore = yield* service.getSnapshot();
            expect(snapBefore.projects.length).toBe(1);
            const proj = snapBefore.projects[0]!;
            expect(proj.isMultiRoot).toBe(true);
            expect(proj.totalGitRepoCount).toBe(2);
            expect(proj.skippedNonGitCount).toBe(1);
            expect(proj.repos.find((r) => r.canonicalPath === plainFolder)?.state).toBe(
              "skipped_non_git",
            );

            const idxResult = yield* service.index({ projectId: "multi-1" });
            expect(idxResult.queuedRepoPaths.toSorted()).toEqual([gitRepoA, gitRepoB].toSorted());
            expect(idxResult.skippedRepoPaths).toContain(plainFolder);

            yield* waitForIdle(service);

            const invocationsRaw = yield* fs.readFileString(
              path.join(fakeStateDir, "invocations.ndjson"),
            );
            const invocations = invocationsRaw
              .trim()
              .split("\n")
              .map(
                (line) =>
                  JSON.parse(line) as { args: string[]; env: Record<string, string | null> },
              );
            const initInvocations = invocations.filter((inv) => inv.args[0] === "init");
            expect(initInvocations.length).toBe(2);
            for (const inv of initInvocations) {
              expect(inv.args).toContain("--local-only");
              expect(inv.args).toContain("-y");
              expect(inv.args.at(-1)).not.toBe(plainFolder);
              expect(inv.env.CODEGRAPH_NO_DOWNLOAD).toBe("1");
              expect(inv.env.CODEGRAPH_TELEMETRY).toBe("0");
              expect(inv.env.DO_NOT_TRACK).toBe("1");
              expect(inv.env.CODEGRAPH_NO_UPDATE_CHECK).toBe("1");
              expect(inv.env.CODEGRAPH_PARSE_WORKERS).toBe("2");
              expect(inv.env.CODEGRAPH_NO_PARALLEL_RESOLVE).toBe("1");
            }

            // Verify config update persists and respects noParallelResolve: false
            yield* service.updateConfig({ parseWorkers: 4, noParallelResolve: false });
            yield* service.sync({ repoPath: gitRepoA });
            yield* waitForIdle(service);

            const updatedInvocations = (yield* fs.readFileString(
              path.join(fakeStateDir, "invocations.ndjson"),
            ))
              .trim()
              .split("\n")
              .map(
                (line) =>
                  JSON.parse(line) as { args: string[]; env: Record<string, string | null> },
              );
            const syncInv = updatedInvocations.find((inv) => inv.args[0] === "sync");
            expect(syncInv).toBeDefined();
            expect(syncInv!.env.CODEGRAPH_PARSE_WORKERS).toBe("4");
            expect(syncInv!.env.CODEGRAPH_NO_PARALLEL_RESOLVE).toBeNull();
          }).pipe(Effect.provide(testLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "keeps git status clean with --local-only, allows non-forced git worktree remove, and resolves base-repo worktree fallback with SHA-mismatch metadata",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempRoot = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "harpia-cg-wt-" }),
          );
          const fakeStateDir = path.join(tempRoot, "fake-state");
          const fakeBin = yield* createFakeCodeGraphBinary(
            path.join(tempRoot, "bin"),
            fakeStateDir,
          );

          const baseRepo = path.join(tempRoot, "base-repo");
          const worktreePath = path.join(tempRoot, "worktrees", "wt-1");
          yield* fs.makeDirectory(baseRepo, { recursive: true });
          yield* fs.makeDirectory(path.dirname(worktreePath), { recursive: true });

          initGitRepoSync(baseRepo);
          yield* fs.writeFileString(path.join(baseRepo, "index.ts"), "export const x = 1;\n");
          runGitSync(baseRepo, ["add", "index.ts"]);
          runGitSync(baseRepo, ["commit", "-m", "initial"]);
          runGitSync(baseRepo, ["worktree", "add", "-b", "feat-wt", worktreePath]);

          const projects = [
            makeProjectRow({ id: "wt-proj", title: "Base", workspaceRoot: baseRepo }),
          ];
          const configLayer = ServerConfig.layerTest(tempRoot, { prefix: "harpia-cg-wt-cfg-" });
          const serviceLayer = CodeGraphService.layer.pipe(
            Layer.provide(configLayer),
            Layer.provide(makeMockProjectStoreLayer(projects)),
          );
          const testLayer = Layer.mergeAll(configLayer, serviceLayer).pipe(
            Layer.provideMerge(NodeServices.layer),
          );

          yield* Effect.gen(function* () {
            const service = yield* CodeGraphService.CodeGraphService;
            yield* service.updateConfig({
              enabled: true,
              binaryPath: fakeBin,
              worktreeMode: "base_repo",
            });

            // Index base repo
            yield* service.index({ repoPath: baseRepo });
            yield* waitForIdle(service);

            // Base repo git status must stay clean
            expect(runGitSync(baseRepo, ["status", "--porcelain"]).trim()).toBe("");

            // Explore from worktree resolves to base repo with matching SHA
            const exploreSameSha = yield* service.explore({
              query: "traceAuth",
              cwd: worktreePath,
            });
            expect(exploreSameSha.repoPath).toBe(baseRepo);
            expect(exploreSameSha.metadata.resolvedFromBaseRepo).toBe(true);
            expect(exploreSameSha.metadata.headShaMismatch).toBe(false);
            expect(exploreSameSha.metadata.baseRepoHeadSha).toBe(
              exploreSameSha.metadata.worktreeHeadSha,
            );

            // Commit on worktree branch so HEAD diverges from base repo
            yield* fs.writeFileString(path.join(worktreePath, "extra.ts"), "export const y = 2;\n");
            runGitSync(worktreePath, ["add", "extra.ts"]);
            runGitSync(worktreePath, ["commit", "-m", "diverge"]);

            const exploreDiverged = yield* service.explore({
              query: "traceAuth",
              cwd: worktreePath,
            });
            expect(exploreDiverged.repoPath).toBe(baseRepo);
            expect(exploreDiverged.metadata.resolvedFromBaseRepo).toBe(true);
            expect(exploreDiverged.metadata.headShaMismatch).toBe(true);
            expect(exploreDiverged.metadata.baseRepoHeadSha).not.toBe(
              exploreDiverged.metadata.worktreeHeadSha,
            );

            // Switch to isolated mode, index worktree directly with --local-only
            yield* service.updateConfig({ worktreeMode: "isolated" });
            yield* service.index({ repoPath: worktreePath });
            yield* waitForIdle(service);

            expect(yield* fs.exists(path.join(worktreePath, ".codegraph", "codegraph.db"))).toBe(
              true,
            );
            expect(runGitSync(worktreePath, ["status", "--porcelain"]).trim()).toBe("");

            // Non-forced `git worktree remove` succeeds even with `.codegraph/` present
            runGitSync(baseRepo, ["worktree", "remove", worktreePath]);
            expect(yield* fs.exists(worktreePath)).toBe(false);
          }).pipe(Effect.provide(testLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.live(
    "bounds explore concurrency (Semaphore 2), enforces timeout, output cap, path containment, and reverse states",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempRoot = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "harpia-cg-explore-" }),
          );
          const fakeStateDir = path.join(tempRoot, "fake-state");
          const fakeBin = yield* createFakeCodeGraphBinary(
            path.join(tempRoot, "bin"),
            fakeStateDir,
          );

          const repoDir = path.join(tempRoot, "allowed-repo");
          const outsideDir = path.join(tempRoot, "outside-repo");
          yield* fs.makeDirectory(repoDir, { recursive: true });
          yield* fs.makeDirectory(outsideDir, { recursive: true });
          initGitRepoSync(repoDir);
          initGitRepoSync(outsideDir);

          const projects = [
            makeProjectRow({ id: "p-exp", title: "Allowed", workspaceRoot: repoDir }),
          ];
          const configLayer = ServerConfig.layerTest(tempRoot, { prefix: "harpia-cg-exp-cfg-" });
          const serviceLayer = CodeGraphService.layerWithOptions({
            exploreTimeoutMs: 250,
            exploreMaxOutputBytes: 1024,
          }).pipe(Layer.provide(configLayer), Layer.provide(makeMockProjectStoreLayer(projects)));
          const testLayer = Layer.mergeAll(configLayer, serviceLayer).pipe(
            Layer.provideMerge(NodeServices.layer),
          );

          yield* Effect.gen(function* () {
            const service = yield* CodeGraphService.CodeGraphService;

            // Disabled guard
            const disabledErr = yield* service
              .explore({ query: "q", repoPath: repoDir })
              .pipe(Effect.flip);
            expect(disabledErr.code).toBe("disabled");

            yield* service.updateConfig({ enabled: true, binaryPath: fakeBin });

            // Path outside workspace guard (explore, index, sync, removeIndex)
            const outsideErr = yield* service
              .explore({ query: "q", repoPath: outsideDir })
              .pipe(Effect.flip);
            expect(outsideErr.code).toBe("path_outside_workspace");
            const outsideIndexErr = yield* service
              .index({ repoPath: outsideDir })
              .pipe(Effect.flip);
            expect(outsideIndexErr.code).toBe("path_outside_workspace");
            const outsideSyncErr = yield* service.sync({ repoPath: outsideDir }).pipe(Effect.flip);
            expect(outsideSyncErr.code).toBe("path_outside_workspace");
            const outsideRemoveErr = yield* service
              .removeIndex({ repoPath: outsideDir })
              .pipe(Effect.flip);
            expect(outsideRemoveErr.code).toBe("path_outside_workspace");

            // Not indexed guard
            const unindexedErr = yield* service
              .explore({ query: "q", repoPath: repoDir })
              .pipe(Effect.flip);
            expect(unindexedErr.code).toBe("not_indexed");

            // Index repo
            yield* service.index({ repoPath: repoDir });
            yield* waitForIdle(service);

            // Concurrency cap: 4 parallel explores must not exceed 2 concurrent subprocesses
            yield* fs.writeFileString(
              path.join(fakeStateDir, "behavior.json"),
              JSON.stringify({ exploreDelayMs: 90 }),
            );
            const results = yield* Effect.all(
              [
                service.explore({ query: "q1", repoPath: repoDir }),
                service.explore({ query: "q2", repoPath: repoDir }),
                service.explore({ query: "q3", repoPath: repoDir }),
                service.explore({ query: "q4", repoPath: repoDir }),
              ],
              { concurrency: "unbounded" },
            );
            expect(results.length).toBe(4);
            const maxExplore = Number(
              yield* fs.readFileString(path.join(fakeStateDir, "max-explore.txt")),
            );
            expect(maxExplore).toBeLessThanOrEqual(2);

            // Output cap guard: truncates cleanly without throwing and preserves valid UTF-8
            yield* fs.writeFileString(
              path.join(fakeStateDir, "behavior.json"),
              JSON.stringify({ exploreOutputBytes: 4096 }),
            );
            const truncatedRes = yield* service.explore({ query: "big", repoPath: repoDir });
            expect(truncatedRes.truncated).toBe(true);
            expect(Buffer.byteLength(truncatedRes.output, "utf8")).toBeLessThanOrEqual(1024);
            expect(truncatedRes.output.includes("\uFFFD")).toBe(false);
            expect(Buffer.from(truncatedRes.output, "utf8").toString("utf8")).toBe(
              truncatedRes.output,
            );

            // Timeout guard
            yield* fs.writeFileString(
              path.join(fakeStateDir, "behavior.json"),
              JSON.stringify({ exploreDelayMs: 2000 }),
            );
            const timeoutErr = yield* service
              .explore({ query: "slow", repoPath: repoDir })
              .pipe(Effect.flip);
            expect(timeoutErr.code).toBe("timeout");

            // Reverse state: removeIndex removes .codegraph and resets state to unindexed
            const removed = yield* service.removeIndex({ repoPath: repoDir });
            expect(removed.removedRepoPaths).toEqual([repoDir]);
            expect(yield* fs.exists(path.join(repoDir, ".codegraph"))).toBe(false);
            expect(
              removed.snapshot.projects[0]?.repos.find((r) => r.canonicalPath === repoDir)?.state,
            ).toBe("unindexed");
          }).pipe(Effect.provide(testLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "drains active index jobs on drainAndCancelForPath, cancelQueue, and TaskFolderStore.stream eviction",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempRoot = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "harpia-cg-drain-" }),
          );
          const fakeStateDir = path.join(tempRoot, "fake-state");
          const fakeBin = yield* createFakeCodeGraphBinary(
            path.join(tempRoot, "bin"),
            fakeStateDir,
          );
          yield* fs.writeFileString(
            path.join(fakeStateDir, "behavior.json"),
            JSON.stringify({ indexDelayMs: 5000 }),
          );

          const repoA = path.join(tempRoot, "repo-a");
          const repoB = path.join(tempRoot, "repo-b");
          for (const dir of [repoA, repoB]) {
            yield* fs.makeDirectory(dir, { recursive: true });
            initGitRepoSync(dir);
          }

          const taskFolderPubSub = yield* PubSub.unbounded<WorkspaceTaskFoldersEvent>();
          const taskFolderStoreLayer = Layer.succeed(
            TaskFolderStore.TaskFolderStore,
            TaskFolderStore.TaskFolderStore.of({
              findContaining: () => Effect.succeed(null),
              list: Effect.succeed([] as ReadonlyArray<TaskFolder>),
              put: () => Effect.void,
              remove: () => Effect.void,
              stream: Stream.fromPubSub(taskFolderPubSub),
            }),
          );

          const projects = [
            makeProjectRow({ id: "pa", title: "A", workspaceRoot: repoA }),
            makeProjectRow({ id: "pb", title: "B", workspaceRoot: repoB }),
          ];
          const configLayer = ServerConfig.layerTest(tempRoot, { prefix: "harpia-cg-drain-cfg-" });
          const serviceLayer = CodeGraphService.layer.pipe(
            Layer.provide(configLayer),
            Layer.provide(makeMockProjectStoreLayer(projects)),
            Layer.provide(taskFolderStoreLayer),
          );
          const testLayer = Layer.mergeAll(configLayer, serviceLayer).pipe(
            Layer.provideMerge(NodeServices.layer),
          );

          yield* Effect.gen(function* () {
            const service = yield* CodeGraphService.CodeGraphService;
            yield* service.updateConfig({ enabled: true, binaryPath: fakeBin });

            // Enqueue two slow jobs, then drain repoA directly
            yield* service.index();
            yield* service.drainAndCancelForPath(repoA);

            // Cancel remaining queue (repoB)
            const cancelled = yield* service.cancelQueue();
            expect(cancelled.cancelledCount).toBeGreaterThanOrEqual(1);
            expect(cancelled.snapshot.status.phase).toBe("idle");
            expect(cancelled.snapshot.status.queueLength).toBe(0);

            // Emit TaskFolderStore.stream addition then removal to verify eviction path runs cleanly
            const fakeTf: TaskFolder = {
              root: repoA,
              projectId: ProjectId.make("pa"),
              projectRoot: repoA,
              anchor: repoA,
              projectPath: repoA,
              projectIsWorktree: true,
              repositories: [],
            };
            const idleFiber = yield* waitForIdle(service).pipe(Effect.forkChild);
            yield* PubSub.publish(taskFolderPubSub, { taskFolders: [fakeTf] });
            yield* PubSub.publish(taskFolderPubSub, { taskFolders: [] });
            yield* Fiber.join(idleFiber);
          }).pipe(Effect.provide(testLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "explores indexed nested repositories when cwd is a multi-root container without path",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempRoot = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "cg-multi-explore-" }),
          );
          const containerDir = path.join(tempRoot, "workspace-root");
          const apiRepo = path.join(containerDir, "service-api");
          const webRepo = path.join(containerDir, "client-web");
          const fakeStateDir = path.join(tempRoot, "fake-state");
          yield* fs.makeDirectory(apiRepo, { recursive: true });
          yield* fs.makeDirectory(webRepo, { recursive: true });
          yield* fs.makeDirectory(fakeStateDir, { recursive: true });

          initGitRepoSync(apiRepo);
          initGitRepoSync(webRepo);
          const fakeBin = yield* createFakeCodeGraphBinary(
            path.join(tempRoot, "bin"),
            fakeStateDir,
          );

          const projects = [
            makeProjectRow({
              id: "proj-multi-exp",
              title: "MultiRoot",
              workspaceRoot: containerDir,
            }),
          ];
          const configLayer = ServerConfig.layerTest(tempRoot, { prefix: "cg-multi-exp-cfg-" });
          const serviceLayer = CodeGraphService.layer.pipe(
            Layer.provide(configLayer),
            Layer.provide(makeMockProjectStoreLayer(projects)),
          );
          const testLayer = Layer.mergeAll(configLayer, serviceLayer).pipe(
            Layer.provideMerge(NodeServices.layer),
          );

          yield* Effect.gen(function* () {
            const service = yield* CodeGraphService.CodeGraphService;
            yield* service.updateConfig({ enabled: true, binaryPath: fakeBin });

            // Before indexing any nested repo, container explore returns not_indexed listing nested repos
            const notIndexed = yield* service
              .explore({ query: "billing handler", cwd: containerDir })
              .pipe(Effect.flip);
            expect(notIndexed.code).toBe("not_indexed");
            expect(notIndexed.detail).toContain("service-api");

            // Index both nested repos
            yield* service.index({ projectId: ProjectId.make("proj-multi-exp") });
            yield* waitForIdle(service);

            // Ancestor paths like "/" must still be rejected with path_outside_workspace
            const rootEscape = yield* service
              .explore({ query: "service api handler", repoPath: path.dirname(containerDir) })
              .pipe(Effect.flip);
            expect(rootEscape.code).toBe("path_outside_workspace");

            // Container explore without path searches indexed nested repos and prioritizes keyword matches
            const res = yield* service.explore({
              query: "service api handler",
              cwd: containerDir,
            });
            expect(res.output).toContain("=== service-api ===");
            expect(res.output).toContain("=== client-web ===");
            expect(res.output.indexOf("=== service-api ===")).toBeLessThan(
              res.output.indexOf("=== client-web ==="),
            );
          }).pipe(Effect.provide(testLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "explores external trackedFolders and multi-root TaskFolder.projectPath worktrees",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempRoot = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "cg-ext-tf-" }),
          );
          const containerDir = path.join(tempRoot, "container");
          const internalRepo = path.join(containerDir, "core-api");
          const externalRepo = path.join(tempRoot, "external-lib");
          const taskFolderRoot = path.join(tempRoot, "task-folder");
          const internalWorktree = path.join(taskFolderRoot, "core-api");
          const fakeStateDir = path.join(tempRoot, "fake-state");

          for (const dir of [internalRepo, externalRepo, taskFolderRoot, fakeStateDir]) {
            yield* fs.makeDirectory(dir, { recursive: true });
          }

          initGitRepoSync(internalRepo);
          yield* fs.writeFileString(path.join(internalRepo, "main.ts"), "export const a = 1;\n");
          runGitSync(internalRepo, ["add", "main.ts"]);
          runGitSync(internalRepo, ["commit", "-m", "init"]);
          runGitSync(internalRepo, ["worktree", "add", "-b", "tf-branch", internalWorktree]);

          initGitRepoSync(externalRepo);
          yield* fs.writeFileString(path.join(externalRepo, "lib.ts"), "export const b = 2;\n");
          runGitSync(externalRepo, ["add", "lib.ts"]);
          runGitSync(externalRepo, ["commit", "-m", "init"]);

          const fakeBin = yield* createFakeCodeGraphBinary(
            path.join(tempRoot, "bin"),
            fakeStateDir,
          );

          const projectId = ProjectId.make("proj-ext-tf");
          const projects = [
            makeProjectRow({
              id: "proj-ext-tf",
              title: "MultiWithExternal",
              workspaceRoot: containerDir,
              trackedFolders: [{ path: externalRepo, name: "external-lib" }],
            }),
          ];

          const taskFolder: TaskFolder = {
            root: taskFolderRoot,
            projectId,
            projectRoot: containerDir,
            anchor: taskFolderRoot,
            projectPath: taskFolderRoot,
            projectIsWorktree: false,
            repositories: [
              {
                name: "core-api",
                repositoryPath: internalRepo,
                worktreePath: internalWorktree,
              },
            ],
          };

          const taskFolderPubSub = yield* PubSub.unbounded<WorkspaceTaskFoldersEvent>();
          const taskFolderStoreLayer = Layer.succeed(
            TaskFolderStore.TaskFolderStore,
            TaskFolderStore.TaskFolderStore.of({
              findContaining: (targetPath: string) =>
                Effect.succeed(
                  targetPath === taskFolderRoot || targetPath.startsWith(`${taskFolderRoot}/`)
                    ? taskFolder
                    : null,
                ),
              list: Effect.succeed([taskFolder] as ReadonlyArray<TaskFolder>),
              put: () => Effect.void,
              remove: () => Effect.void,
              stream: Stream.fromPubSub(taskFolderPubSub),
            }),
          );

          const configLayer = ServerConfig.layerTest(tempRoot, { prefix: "cg-ext-tf-cfg-" });
          const serviceLayer = CodeGraphService.layer.pipe(
            Layer.provide(configLayer),
            Layer.provide(makeMockProjectStoreLayer(projects)),
            Layer.provide(taskFolderStoreLayer),
          );
          const testLayer = Layer.mergeAll(configLayer, serviceLayer).pipe(
            Layer.provideMerge(NodeServices.layer),
          );

          yield* Effect.gen(function* () {
            const service = yield* CodeGraphService.CodeGraphService;
            yield* service.updateConfig({
              enabled: true,
              binaryPath: fakeBin,
              worktreeMode: "base_repo",
            });

            yield* service.index({ projectId });
            yield* waitForIdle(service);

            // Workspace container explore includes external trackedFolder outside workspaceRoot
            const workspaceRes = yield* service.explore({
              query: "external lib symbol",
              cwd: containerDir,
              projectId,
            });
            expect(workspaceRes.output).toContain("=== core-api ===");
            expect(workspaceRes.output).toContain("=== external-lib ===");

            // Multi-root TaskFolder.projectPath (projectIsWorktree: false) passes containment and resolves repos
            const tfRes = yield* service.explore({
              query: "core api symbol",
              cwd: taskFolderRoot,
              projectId,
            });
            expect(tfRes.output).toContain("=== core-api ===");
            expect(tfRes.output).toContain("=== external-lib ===");
            expect(tfRes.metadata.resolvedFromBaseRepo).toBe(true);
          }).pipe(Effect.provide(testLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect(
    "Windows (win32-x64): installs .zip bundle via PowerShell and executes bundled node.exe directly",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "cg-win32-test-" });
          const baseDir = path.join(tempRoot, "base");
          const fakeArchiveBytes = new TextEncoder().encode("fake-win32-zip-payload");
          const digest = yield* Effect.promise(() =>
            globalThis.crypto.subtle.digest("SHA-256", fakeArchiveBytes),
          );
          const expectedSha = Array.from(new Uint8Array(digest), (b) =>
            b.toString(16).padStart(2, "0"),
          ).join("");

          const releaseJson = JSON.stringify({
            tag_name: "v1.6.7",
            assets: [
              {
                name: "codegraph-win32-x64.zip",
                browser_download_url: "https://example.test/codegraph-win32-x64.zip",
              },
              {
                name: "SHA256SUMS",
                browser_download_url: "https://example.test/SHA256SUMS",
              },
            ],
          });

          const mockHttp = Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                request.url.endsWith("SHA256SUMS")
                  ? HttpClientResponse.fromWeb(
                      request,
                      new Response(`${expectedSha}  codegraph-win32-x64.zip\n`, { status: 200 }),
                    )
                  : request.url.endsWith(".zip")
                    ? HttpClientResponse.fromWeb(
                        request,
                        new Response(fakeArchiveBytes, { status: 200 }),
                      )
                    : HttpClientResponse.fromWeb(
                        request,
                        new Response(releaseJson, { status: 200 }),
                      ),
              ),
            ),
          );

          const recordedCommands: Array<{
            readonly command: string;
            readonly args: ReadonlyArray<string>;
          }> = [];
          const mockRunner = Layer.succeed(
            ProcessRunner.ProcessRunner,
            ProcessRunner.ProcessRunner.of({
              run: (input: Parameters<ProcessRunner.ProcessRunner["Service"]["run"]>[0]) =>
                Effect.gen(function* () {
                  recordedCommands.push({ command: input.command, args: [...input.args] });
                  if (
                    input.command === "powershell" &&
                    input.args.some((arg: string) => arg.includes("ZipFile"))
                  ) {
                    return {
                      code: 0,
                      stdout:
                        "codegraph-win32-x64/bin/codegraph.cmd\ncodegraph-win32-x64/node.exe\ncodegraph-win32-x64/lib/dist/bin/codegraph.js\n",
                      stderr: "",
                      stdoutTruncated: false,
                      stderrTruncated: false,
                    };
                  }
                  if (
                    input.command === "powershell" &&
                    input.args.some((arg: string) => arg.includes("Expand-Archive"))
                  ) {
                    const dest = input.env?.CODEGRAPH_DEST ?? input.cwd ?? tempRoot;
                    const extractedRoot = path.join(dest, "codegraph-win32-x64");
                    yield* fs.makeDirectory(path.join(extractedRoot, "bin"), { recursive: true });
                    yield* fs.makeDirectory(path.join(extractedRoot, "lib", "dist", "bin"), {
                      recursive: true,
                    });
                    yield* fs.writeFileString(
                      path.join(extractedRoot, "bin", "codegraph.cmd"),
                      "@echo off\r\n",
                    );
                    yield* fs.writeFileString(path.join(extractedRoot, "node.exe"), "MZ");
                    yield* fs.writeFileString(
                      path.join(extractedRoot, "lib", "dist", "bin", "codegraph.js"),
                      "console.log('1.6.7');",
                    );
                    return {
                      code: 0,
                      stdout: "",
                      stderr: "",
                      stdoutTruncated: false,
                      stderrTruncated: false,
                    };
                  }
                  if (input.command.endsWith("node.exe") && input.args.includes("--version")) {
                    return {
                      code: 0,
                      stdout: "codegraph 1.6.7\n",
                      stderr: "",
                      stdoutTruncated: false,
                      stderrTruncated: false,
                    };
                  }
                  return {
                    code: 1,
                    stdout: "",
                    stderr: "not found",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  };
                }),
            } as unknown as ProcessRunner.ProcessRunner["Service"]),
          );

          function makeHostProcessLayer(input: {
            readonly platform: NodeJS.Platform;
            readonly architecture: NodeJS.Architecture;
            readonly homeDirectory: string;
          }) {
            return Layer.mergeAll(
              Layer.succeed(HostProcess.Platform, input.platform),
              Layer.succeed(HostProcess.Architecture, input.architecture),
              Layer.succeed(HostProcess.Environment, {}),
              Layer.succeed(HostProcess.HomeDirectory, input.homeDirectory),
            );
          }

          const testLayer = CodeGraphService.layerWithOptions({
            releaseApiUrl: "https://example.test/releases/latest",
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                ServerConfig.layerTest(tempRoot, baseDir).pipe(
                  Layer.provideMerge(NodeServices.layer),
                ),
                mockHttp,
                mockRunner,
                makeHostProcessLayer({
                  platform: "win32",
                  architecture: "x64",
                  homeDirectory: tempRoot,
                }),
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const service = yield* CodeGraphService.CodeGraphService;
            const installed = yield* service.installBinary();
            expect(installed.binary.platformSupported).toBe(true);
            expect(installed.binary.installed).toBe(true);
            expect(installed.binary.source).toBe("managed");
            expect(installed.binary.version).toBe("1.6.7");
            expect(installed.binary.resolvedPath).toContain("codegraph.cmd");
            expect(installed.config.enabled).toBe(true);

            // Verify direct node.exe invocation with bundled entry script (no cmd.exe shell)
            const versionProbe = recordedCommands.find(
              (entry) => entry.command.endsWith("node.exe") && entry.args.includes("--version"),
            );
            expect(versionProbe).toBeDefined();
            expect(versionProbe?.args).toContain("--liftoff-only");
            expect(
              versionProbe?.args.some((arg) =>
                arg.endsWith(path.join("lib", "dist", "bin", "codegraph.js")),
              ),
            ).toBe(true);
          }).pipe(Effect.provide(testLayer));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect("macOS (darwin-arm64): installs .tar.gz bundle via tar and probes bin/codegraph", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "cg-darwin-test-" });
        const baseDir = path.join(tempRoot, "base");
        const fakeArchiveBytes = new TextEncoder().encode("fake-darwin-tgz-payload");
        const digest = yield* Effect.promise(() =>
          globalThis.crypto.subtle.digest("SHA-256", fakeArchiveBytes),
        );
        const expectedSha = Array.from(new Uint8Array(digest), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join("");

        const releaseJson = JSON.stringify({
          tag_name: "v1.6.7",
          assets: [
            {
              name: "codegraph-darwin-arm64.tar.gz",
              browser_download_url: "https://example.test/codegraph-darwin-arm64.tar.gz",
            },
            {
              name: "SHA256SUMS",
              browser_download_url: "https://example.test/SHA256SUMS",
            },
          ],
        });

        const mockHttp = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              request.url.endsWith("SHA256SUMS")
                ? HttpClientResponse.fromWeb(
                    request,
                    new Response(`${expectedSha}  codegraph-darwin-arm64.tar.gz\n`, {
                      status: 200,
                    }),
                  )
                : request.url.endsWith(".tar.gz")
                  ? HttpClientResponse.fromWeb(
                      request,
                      new Response(fakeArchiveBytes, { status: 200 }),
                    )
                  : HttpClientResponse.fromWeb(request, new Response(releaseJson, { status: 200 })),
            ),
          ),
        );

        const mockRunner = Layer.succeed(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: (input: Parameters<ProcessRunner.ProcessRunner["Service"]["run"]>[0]) =>
              Effect.gen(function* () {
                if (input.command === "tar" && input.args[0] === "-tzf") {
                  return {
                    code: 0,
                    stdout: "codegraph-darwin-arm64/bin/codegraph\ncodegraph-darwin-arm64/node\n",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  };
                }
                if (input.command === "tar" && input.args[0] === "-xzf") {
                  const dest = input.args[3] ?? input.cwd ?? tempRoot;
                  const extractedRoot = path.join(dest, "codegraph-darwin-arm64");
                  yield* fs.makeDirectory(path.join(extractedRoot, "bin"), { recursive: true });
                  yield* fs.writeFileString(
                    path.join(extractedRoot, "bin", "codegraph"),
                    "#!/bin/sh\necho 1.6.7\n",
                  );
                  yield* fs.writeFileString(path.join(extractedRoot, "node"), "mach-o");
                  return {
                    code: 0,
                    stdout: "",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  };
                }
                if (
                  input.command.endsWith(path.join("bin", "codegraph")) &&
                  input.args[0] === "--version"
                ) {
                  return {
                    code: 0,
                    stdout: "1.6.7\n",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  };
                }
                return {
                  code: 1,
                  stdout: "",
                  stderr: "not found",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                };
              }),
          } as unknown as ProcessRunner.ProcessRunner["Service"]),
        );

        const testLayer = CodeGraphService.layerWithOptions({
          releaseApiUrl: "https://example.test/releases/latest",
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerConfig.layerTest(tempRoot, baseDir).pipe(
                Layer.provideMerge(NodeServices.layer),
              ),
              mockHttp,
              mockRunner,
              Layer.succeed(HostProcess.Platform, "darwin"),
              Layer.succeed(HostProcess.Architecture, "arm64"),
              Layer.succeed(HostProcess.Environment, {}),
              Layer.succeed(HostProcess.HomeDirectory, tempRoot),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* CodeGraphService.CodeGraphService;
          const installed = yield* service.installBinary();
          expect(installed.binary.platformSupported).toBe(true);
          expect(installed.binary.installed).toBe(true);
          expect(installed.binary.source).toBe("managed");
          expect(installed.binary.version).toBe("1.6.7");
          expect(installed.config.enabled).toBe(true);
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.effect("unsupported OS/architecture disables CodeGraph cleanly", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "cg-unsupported-test-" });
        const baseDir = path.join(tempRoot, "base");

        const testLayer = CodeGraphService.layerWithOptions({}).pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerConfig.layerTest(tempRoot, baseDir).pipe(
                Layer.provideMerge(NodeServices.layer),
              ),
              Layer.succeed(HostProcess.Platform, "freebsd"),
              Layer.succeed(HostProcess.Architecture, "x64"),
              Layer.succeed(HostProcess.Environment, {}),
              Layer.succeed(HostProcess.HomeDirectory, tempRoot),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* CodeGraphService.CodeGraphService;
          const snapshot = yield* service.getSnapshot();
          expect(snapshot.binary.platformSupported).toBe(false);
          expect(snapshot.binary.platformUnsupportedReason).toContain("freebsd-x64");
          expect(snapshot.binary.installed).toBe(false);
          expect(yield* service.isEnabled()).toBe(false);

          const enableError = yield* Effect.flip(service.updateConfig({ enabled: true }));
          expect(enableError.code).toBe("install_failed");
          expect(enableError.detail).toContain("freebsd-x64");

          const installError = yield* Effect.flip(service.installBinary());
          expect(installError.code).toBe("install_failed");
          expect(installError.detail).toContain("freebsd-x64");
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );
});
