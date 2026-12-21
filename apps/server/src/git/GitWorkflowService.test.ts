import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import { GitCommandError } from "@harpia/contracts";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

const testLayer = (prefix: string) =>
  GitWorkflowService.layerGitOnly.pipe(
    Layer.provide(
      Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
        resolve: ({ cwd }) =>
          Effect.succeed({
            kind: "git",
            repository: { rootPath: cwd },
          } as VcsDriverRegistry.VcsDriverHandle),
      }),
    ),
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix }).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const initTempRepo = Effect.fn("GitWorkflowService.test.initTempRepo")(function* (prefix: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const rootDir = yield* fileSystem.makeTempDirectoryScoped({ prefix });
  const repoDir = path.join(rootDir, "repo");
  const worktreesDir = path.join(rootDir, "worktrees");
  yield* fileSystem.makeDirectory(repoDir, { recursive: true });
  yield* fileSystem.makeDirectory(worktreesDir, { recursive: true });
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "test@example.com"],
    ["config", "user.name", "Test User"],
  ]) {
    yield* driver.execute({ operation: "test.initRepo", cwd: repoDir, args });
  }
  yield* fileSystem.writeFileString(
    path.join(repoDir, "shared.txt"),
    "line1\nline2\nline3\nline4\nline5\n",
  );
  yield* driver.execute({ operation: "test.add", cwd: repoDir, args: ["add", "shared.txt"] });
  yield* driver.execute({
    operation: "test.commit",
    cwd: repoDir,
    args: ["commit", "-m", "initial commit"],
  });
  const { commitSha: initialSha } = yield* driver.resolveCommit({
    cwd: repoDir,
    revision: "HEAD",
  });
  return { repoDir, worktreesDir, initialSha };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "harpia-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "harpia/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              resolve: () => Effect.succeed({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
            }),
          ),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "harpia-ref-named-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("writes harpia-created-from-sha when base is a branch and when base is a raw SHA", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const path = yield* Path.Path;
      const { repoDir, worktreesDir, initialSha } = yield* initTempRepo("harpia-created-from-sha-");

      const fromBranch = yield* workflow.createWorktree({
        cwd: repoDir,
        refName: "main",
        baseRefName: "main",
        newRefName: "feat/from-branch",
        path: path.join(worktreesDir, "from-branch"),
      });
      assert.equal(fromBranch.worktree.refName, "feat/from-branch");
      assert.equal(yield* driver.readBranchBase(repoDir, "feat/from-branch"), "main");
      assert.equal(
        yield* workflow.readBranchCreatedFromSha(repoDir, "feat/from-branch"),
        initialSha,
      );

      // Without baseRefName (or from a raw SHA), base is null; harpia-created-from-sha must still record.
      const fromSha = yield* workflow.createWorktree({
        cwd: repoDir,
        refName: initialSha,
        newRefName: "feat/from-sha",
        path: path.join(worktreesDir, "from-sha"),
      });
      assert.equal(fromSha.worktree.refName, "feat/from-sha");
      assert.equal(yield* driver.readBranchBase(repoDir, "feat/from-sha"), null);
      assert.equal(yield* workflow.readBranchCreatedFromSha(repoDir, "feat/from-sha"), initialSha);
    }).pipe(Effect.scoped, Effect.provide(testLayer("harpia-created-from-sha-"))),
  );

  it.effect("preflightLand detects conflicts without mutating either checkout", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { repoDir, worktreesDir } = yield* initTempRepo("harpia-preflight-conflict-");

      const wt = yield* workflow.createWorktree({
        cwd: repoDir,
        refName: "main",
        newRefName: "feat/conflict",
        path: path.join(worktreesDir, "conflict"),
      });
      const wtPath = wt.worktree.path;

      yield* fileSystem.writeFileString(path.join(wtPath, "shared.txt"), "feature-version\n");
      yield* driver.execute({ operation: "test.add", cwd: wtPath, args: ["add", "shared.txt"] });
      yield* driver.execute({
        operation: "test.commit",
        cwd: wtPath,
        args: ["commit", "-m", "feature edit"],
      });

      yield* fileSystem.writeFileString(path.join(repoDir, "shared.txt"), "main-version\n");
      yield* driver.execute({ operation: "test.add", cwd: repoDir, args: ["add", "shared.txt"] });
      yield* driver.execute({
        operation: "test.commit",
        cwd: repoDir,
        args: ["commit", "-m", "main edit"],
      });
      const { commitSha: mainHeadBefore } = yield* driver.resolveCommit({
        cwd: repoDir,
        revision: "HEAD",
      });
      const { commitSha: wtHeadBefore } = yield* driver.resolveCommit({
        cwd: wtPath,
        revision: "HEAD",
      });

      const mergePreflight = yield* workflow.preflightLand({
        repositoryRoot: repoDir,
        worktreePath: wtPath,
        sourceBranch: "feat/conflict",
        strategy: "merge",
      });
      assert.equal(mergePreflight.canMerge, false);
      assert.equal(mergePreflight.targetBranch, "main");
      assert.equal(mergePreflight.preMergeHeadSha, mainHeadBefore);
      assert.equal(mergePreflight.sourceHeadSha, wtHeadBefore);
      assert.isDefined(mergePreflight.conflictDetail);
      assert.include(mergePreflight.conflictDetail!, "shared.txt");

      const ffPreflight = yield* workflow.preflightLand({
        repositoryRoot: repoDir,
        worktreePath: wtPath,
        sourceBranch: "feat/conflict",
        strategy: "ff-only",
      });
      assert.equal(ffPreflight.canMerge, false);

      // Neither checkout moved or gained uncommitted state.
      assert.equal(
        (yield* driver.resolveCommit({ cwd: repoDir, revision: "HEAD" })).commitSha,
        mainHeadBefore,
      );
      assert.equal(
        (yield* driver.resolveCommit({ cwd: wtPath, revision: "HEAD" })).commitSha,
        wtHeadBefore,
      );
      assert.equal((yield* driver.statusDetailsLocal(repoDir)).hasWorkingTreeChanges, false);
      assert.equal((yield* driver.statusDetailsLocal(wtPath)).hasWorkingTreeChanges, false);
    }).pipe(Effect.scoped, Effect.provide(testLayer("harpia-preflight-conflict-"))),
  );

  it.effect("landBranch succeeds for ff-only, merge, and squash (with diverged main)", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { repoDir, worktreesDir } = yield* initTempRepo("harpia-land-strategies-");

      // 1. ff-only
      const ffWt = yield* workflow.createWorktree({
        cwd: repoDir,
        refName: "main",
        newRefName: "feat/ff",
        path: path.join(worktreesDir, "ff"),
      });
      yield* fileSystem.writeFileString(path.join(ffWt.worktree.path, "ff.txt"), "fast-forward\n");
      yield* driver.execute({
        operation: "test.add",
        cwd: ffWt.worktree.path,
        args: ["add", "ff.txt"],
      });
      yield* driver.execute({
        operation: "test.commit",
        cwd: ffWt.worktree.path,
        args: ["commit", "-m", "ff commit"],
      });
      const ffResult = yield* workflow.landBranch({
        repositoryRoot: repoDir,
        worktreePath: ffWt.worktree.path,
        sourceBranch: "feat/ff",
        strategy: "ff-only",
      });
      assert.equal(ffResult.integratedByAncestor, true);
      assert.equal(ffResult.integratedBySquash, false);
      assert.equal(ffResult.mergedHeadSha, ffResult.sourceHeadSha);

      // 2. merge with main moving forward
      const mergeWt = yield* workflow.createWorktree({
        cwd: repoDir,
        refName: "main",
        newRefName: "feat/merge",
        path: path.join(worktreesDir, "merge"),
      });
      yield* fileSystem.writeFileString(path.join(mergeWt.worktree.path, "m.txt"), "from branch\n");
      yield* driver.execute({
        operation: "test.add",
        cwd: mergeWt.worktree.path,
        args: ["add", "m.txt"],
      });
      yield* driver.execute({
        operation: "test.commit",
        cwd: mergeWt.worktree.path,
        args: ["commit", "-m", "branch commit"],
      });
      yield* fileSystem.writeFileString(path.join(repoDir, "main-only.txt"), "main moved\n");
      yield* driver.execute({
        operation: "test.add",
        cwd: repoDir,
        args: ["add", "main-only.txt"],
      });
      yield* driver.execute({
        operation: "test.commit",
        cwd: repoDir,
        args: ["commit", "-m", "main moved"],
      });
      const mergeResult = yield* workflow.landBranch({
        repositoryRoot: repoDir,
        worktreePath: mergeWt.worktree.path,
        sourceBranch: "feat/merge",
        strategy: "merge",
      });
      assert.equal(mergeResult.integratedByAncestor, true);
      assert.equal(mergeResult.integratedBySquash, false);
      assert.notEqual(mergeResult.mergedHeadSha, mergeResult.preMergeHeadSha);

      // 3. squash when main also moved forward (including non-overlapping edit in shared.txt)
      const squashWt = yield* workflow.createWorktree({
        cwd: repoDir,
        refName: "main",
        newRefName: "feat/squash",
        path: path.join(worktreesDir, "squash"),
      });
      yield* fileSystem.writeFileString(
        path.join(squashWt.worktree.path, "shared.txt"),
        "line1\nline2\nline3\nline4\nline5-squash\n",
      );
      yield* fileSystem.writeFileString(path.join(squashWt.worktree.path, "sq.txt"), "squashed\n");
      yield* driver.execute({
        operation: "test.add",
        cwd: squashWt.worktree.path,
        args: ["add", "shared.txt", "sq.txt"],
      });
      yield* driver.execute({
        operation: "test.commit",
        cwd: squashWt.worktree.path,
        args: ["commit", "-m", "squash commit 1"],
      });
      yield* fileSystem.writeFileString(
        path.join(repoDir, "shared.txt"),
        "line1-main\nline2\nline3\nline4\nline5\n",
      );
      yield* fileSystem.writeFileString(path.join(repoDir, "main-extra.txt"), "unrelated\n");
      yield* driver.execute({
        operation: "test.add",
        cwd: repoDir,
        args: ["add", "shared.txt", "main-extra.txt"],
      });
      yield* driver.execute({
        operation: "test.commit",
        cwd: repoDir,
        args: ["commit", "-m", "main advanced before squash"],
      });
      const squashResult = yield* workflow.landBranch({
        repositoryRoot: repoDir,
        worktreePath: squashWt.worktree.path,
        sourceBranch: "feat/squash",
        strategy: "squash",
        commitMessage: "land feat/squash",
      });
      assert.equal(squashResult.integratedByAncestor, false);
      assert.equal(squashResult.integratedBySquash, true);
      assert.notEqual(squashResult.mergedHeadSha, squashResult.preMergeHeadSha);
      assert.equal(
        yield* fileSystem.readFileString(path.join(repoDir, "shared.txt")),
        "line1-main\nline2\nline3\nline4\nline5-squash\n",
      );
      assert.equal(yield* fileSystem.readFileString(path.join(repoDir, "sq.txt")), "squashed\n");
    }).pipe(Effect.scoped, Effect.provide(testLayer("harpia-land-strategies-"))),
  );

  it.effect("aborts cleanly on conflict and supports rollbackLand to preMergeHeadSha", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { repoDir, worktreesDir } = yield* initTempRepo("harpia-land-conflict-rollback-");

      const conflictWt = yield* workflow.createWorktree({
        cwd: repoDir,
        refName: "main",
        newRefName: "feat/abort",
        path: path.join(worktreesDir, "abort"),
      });
      yield* fileSystem.writeFileString(
        path.join(conflictWt.worktree.path, "shared.txt"),
        "conflict-branch\n",
      );
      yield* driver.execute({
        operation: "test.add",
        cwd: conflictWt.worktree.path,
        args: ["add", "shared.txt"],
      });
      yield* driver.execute({
        operation: "test.commit",
        cwd: conflictWt.worktree.path,
        args: ["commit", "-m", "branch conflict"],
      });
      yield* fileSystem.writeFileString(path.join(repoDir, "shared.txt"), "conflict-main\n");
      yield* driver.execute({ operation: "test.add", cwd: repoDir, args: ["add", "shared.txt"] });
      yield* driver.execute({
        operation: "test.commit",
        cwd: repoDir,
        args: ["commit", "-m", "main conflict"],
      });
      const { commitSha: headBefore } = yield* driver.resolveCommit({
        cwd: repoDir,
        revision: "HEAD",
      });

      for (const strategy of ["merge", "squash"] as const) {
        const exit = yield* Effect.exit(
          workflow.landBranch({
            repositoryRoot: repoDir,
            worktreePath: conflictWt.worktree.path,
            sourceBranch: "feat/abort",
            strategy,
          }),
        );
        assert.isTrue(Exit.isFailure(exit));
        assert.equal(
          (yield* driver.resolveCommit({ cwd: repoDir, revision: "HEAD" })).commitSha,
          headBefore,
        );
        assert.equal((yield* driver.statusDetailsLocal(repoDir)).hasWorkingTreeChanges, false);
        assert.equal(
          yield* fileSystem.readFileString(path.join(repoDir, "shared.txt")),
          "conflict-main\n",
        );
      }

      // Now land a clean branch and roll back to its preMergeHeadSha.
      const cleanWt = yield* workflow.createWorktree({
        cwd: repoDir,
        refName: "main",
        newRefName: "feat/rollback",
        path: path.join(worktreesDir, "rollback"),
      });
      yield* fileSystem.writeFileString(
        path.join(cleanWt.worktree.path, "rollback.txt"),
        "to-rollback\n",
      );
      yield* driver.execute({
        operation: "test.add",
        cwd: cleanWt.worktree.path,
        args: ["add", "rollback.txt"],
      });
      yield* driver.execute({
        operation: "test.commit",
        cwd: cleanWt.worktree.path,
        args: ["commit", "-m", "add rollback file"],
      });
      const landed = yield* workflow.landBranch({
        repositoryRoot: repoDir,
        worktreePath: cleanWt.worktree.path,
        sourceBranch: "feat/rollback",
        strategy: "ff-only",
      });
      assert.notEqual(landed.mergedHeadSha, landed.preMergeHeadSha);

      yield* workflow.rollbackLand({
        repositoryRoot: repoDir,
        expectedBranch: "main",
        targetSha: landed.preMergeHeadSha,
      });
      assert.equal(
        (yield* driver.resolveCommit({ cwd: repoDir, revision: "HEAD" })).commitSha,
        landed.preMergeHeadSha,
      );
      assert.equal(yield* fileSystem.exists(path.join(repoDir, "rollback.txt")), false);
    }).pipe(Effect.scoped, Effect.provide(testLayer("harpia-land-conflict-rollback-"))),
  );

  it.effect("refuses dirty worktree, dirty root checkout, and busy checkout guard", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { repoDir, worktreesDir } = yield* initTempRepo("harpia-land-guards-");

      const wt = yield* workflow.createWorktree({
        cwd: repoDir,
        refName: "main",
        newRefName: "feat/guards",
        path: path.join(worktreesDir, "guards"),
      });
      yield* fileSystem.writeFileString(path.join(wt.worktree.path, "feat.txt"), "ok\n");
      yield* driver.execute({
        operation: "test.add",
        cwd: wt.worktree.path,
        args: ["add", "feat.txt"],
      });
      yield* driver.execute({
        operation: "test.commit",
        cwd: wt.worktree.path,
        args: ["commit", "-m", "clean commit"],
      });

      // Dirty worktree is refused.
      yield* fileSystem.writeFileString(path.join(wt.worktree.path, "dirty.txt"), "untracked\n");
      const dirtyWtExit = yield* Effect.exit(
        workflow.landBranch({
          repositoryRoot: repoDir,
          worktreePath: wt.worktree.path,
          sourceBranch: "feat/guards",
          strategy: "merge",
        }),
      );
      assert.isTrue(Exit.isFailure(dirtyWtExit));
      yield* fileSystem.remove(path.join(wt.worktree.path, "dirty.txt"));

      // Dirty root checkout is refused.
      yield* fileSystem.writeFileString(path.join(repoDir, "root-dirty.txt"), "untracked\n");
      const dirtyRootExit = yield* Effect.exit(
        workflow.landBranch({
          repositoryRoot: repoDir,
          worktreePath: wt.worktree.path,
          sourceBranch: "feat/guards",
          strategy: "merge",
        }),
      );
      assert.isTrue(Exit.isFailure(dirtyRootExit));
      yield* fileSystem.remove(path.join(repoDir, "root-dirty.txt"));

      // Busy checkout guard (assertCheckoutIdle hook) is enforced.
      const busyExit = yield* Effect.exit(
        workflow.landBranch({
          repositoryRoot: repoDir,
          worktreePath: wt.worktree.path,
          sourceBranch: "feat/guards",
          strategy: "merge",
          beforeCheckout: Effect.fail(
            new GitCommandError({
              operation: "test.busy",
              command: "git checkout",
              cwd: repoDir,
              reason: "checkout_busy",
              detail: "Active thread is using this checkout.",
            }),
          ),
        }),
      );
      assert.isTrue(Exit.isFailure(busyExit));
    }).pipe(Effect.scoped, Effect.provide(testLayer("harpia-land-guards-"))),
  );
});
