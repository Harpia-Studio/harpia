import {
  HARPIA_PROJECT_FILE_NAME,
  type HarpiaProjectFile,
  type ProjectId,
  type ResolvedServerSettings,
  type ServerSettings,
} from "@harpia/contracts";
import { parseHarpiaProjectFile } from "@harpia/shared/harpiaProjectFile";
import { normalizeProjectPathForComparison } from "@harpia/shared/path";
import {
  type LegacyProjectSettingsFields,
  type ResolvedProjectSettings,
  resolveProjectSettings,
} from "@harpia/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as HarpiaProjectFileLoader from "../project/HarpiaProjectFileLoader.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { samePath } from "../vcs/worktreeRemoval.ts";

/**
 * Set only by `ThreadLaunchService.launch` while dispatching an empty worktree thread create
 * whose worktree is provisioned asynchronously right after the claim commits.
 */
export const PendingWorktreeCreate = Context.Reference<boolean>(
  "harpia/orchestration-v2/PendingWorktreeCreate",
  { defaultValue: () => false },
);

/**
 * Set only by `ThreadLaunchService` while clearing an abandoned worktree binding after launch
 * cancellation, or by `WorktreeMcpService` after removing a landed worktree.
 */
export const PendingWorktreeClear = Context.Reference<boolean>(
  "harpia/orchestration-v2/PendingWorktreeClear",
  { defaultValue: () => false },
);

export interface WorktreeIsolationServices {
  readonly projectFileLoader?: Option.Option<
    HarpiaProjectFileLoader.HarpiaProjectFileLoader["Service"]
  >;
  readonly fileSystem?: Option.Option<FileSystem.FileSystem>;
  readonly path?: Option.Option<Path.Path>;
  readonly gitVcsDriver?: Option.Option<GitVcsDriver.GitVcsDriver["Service"]>;
  readonly managedFolders?: Option.Option<ManagedProjectFolders.ManagedProjectFolders["Service"]>;
}

const resolveOptionalService = <I, S>(
  override: Option.Option<S> | undefined,
  service: Context.Service<I, S>,
) => (override !== undefined ? Effect.succeed(override) : Effect.serviceOption(service));

export const isSameCheckoutPath = Effect.fn("WorktreeIsolation.isSameCheckoutPath")(function* (
  left: string,
  right: string,
  services?: Pick<WorktreeIsolationServices, "fileSystem">,
) {
  if (normalizeProjectPathForComparison(left) === normalizeProjectPathForComparison(right)) {
    return true;
  }
  const fileSystem = yield* resolveOptionalService(services?.fileSystem, FileSystem.FileSystem);
  if (Option.isNone(fileSystem)) {
    return false;
  }
  return yield* samePath(left, right).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem.value),
  );
});

const loadProjectFile = Effect.fn("WorktreeIsolation.loadProjectFile")(function* (
  workspaceRoot: string,
  services?: Pick<WorktreeIsolationServices, "projectFileLoader" | "fileSystem" | "path">,
): Effect.fn.Return<HarpiaProjectFile | null> {
  const loader = yield* resolveOptionalService(
    services?.projectFileLoader,
    HarpiaProjectFileLoader.HarpiaProjectFileLoader,
  );
  if (Option.isSome(loader)) {
    const loaded = yield* Effect.suspend(() => loader.value.load(workspaceRoot)).pipe(
      Effect.catchCause(() => Effect.succeed(Option.none<HarpiaProjectFile>())),
    );
    return Option.getOrNull(loaded);
  }
  const fileSystem = yield* resolveOptionalService(services?.fileSystem, FileSystem.FileSystem);
  if (Option.isNone(fileSystem)) {
    return null;
  }
  const path = yield* resolveOptionalService(services?.path, Path.Path);
  const filePath = Option.isSome(path)
    ? path.value.join(workspaceRoot, HARPIA_PROJECT_FILE_NAME)
    : `${workspaceRoot}/${HARPIA_PROJECT_FILE_NAME}`;
  const raw = yield* fileSystem.value
    .readFileString(filePath)
    .pipe(Effect.catchCause(() => Effect.succeed(null)));
  return raw === null ? null : parseHarpiaProjectFile(raw);
});

export const resolveEffectiveProjectSettings = Effect.fn(
  "WorktreeIsolation.resolveEffectiveProjectSettings",
)(function* (input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly project?: LegacyProjectSettingsFields | null;
  readonly includeDefaultThreadEnvMode?: boolean;
  readonly services?: Pick<WorktreeIsolationServices, "projectFileLoader" | "fileSystem" | "path">;
}): Effect.fn.Return<ResolvedProjectSettings<ResolvedServerSettings>> {
  const withoutFile = resolveProjectSettings(input.settings, input.projectId, input.project);
  const needsFile =
    withoutFile.settings.worktreeIsolation === null ||
    (input.includeDefaultThreadEnvMode === true &&
      withoutFile.settings.defaultThreadEnvMode === null);
  const projectFile = needsFile
    ? yield* loadProjectFile(input.workspaceRoot, input.services)
    : null;
  return resolveProjectSettings(input.settings, input.projectId, input.project, projectFile);
});

const hasAncestorGitEntry = Effect.fn("WorktreeIsolation.hasAncestorGitEntry")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
) {
  let current = path.resolve(directory);
  while (true) {
    const hasGit = yield* fileSystem
      .exists(path.join(current, ".git"))
      .pipe(Effect.catchCause(() => Effect.succeed(false)));
    if (hasGit) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
});

const isGitWorkTree = (
  git: GitVcsDriver.GitVcsDriver["Service"],
  cwd: string,
): Effect.Effect<Option.Option<boolean>> =>
  Effect.suspend(() =>
    git.execute({
      operation: "WorktreeIsolation.isInsideWorkTree",
      cwd,
      args: ["rev-parse", "--is-inside-work-tree"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    }),
  ).pipe(
    Effect.map((result) => Option.some(result.exitCode === 0 && result.stdout.trim() === "true")),
    Effect.catchCause(() => Effect.succeed(Option.none<boolean>())),
  );

export const isGitNonScratchProject = Effect.fn("WorktreeIsolation.isGitNonScratchProject")(
  function* (input: {
    readonly projectId: ProjectId;
    readonly workspaceRoot: string;
    readonly trackedFolders?: ReadonlyArray<{ readonly path: string }> | undefined;
    readonly isScratchProject?: () => Effect.Effect<boolean>;
    readonly isNonGitProject?: () => Effect.Effect<boolean>;
    readonly tracksGitRepositories?: () => Effect.Effect<boolean>;
    readonly services?: Pick<
      WorktreeIsolationServices,
      "fileSystem" | "path" | "gitVcsDriver" | "managedFolders"
    >;
  }): Effect.fn.Return<boolean> {
    if (input.isScratchProject !== undefined) {
      if (yield* input.isScratchProject()) return false;
    } else {
      const managedFolders = yield* resolveOptionalService(
        input.services?.managedFolders,
        ManagedProjectFolders.ManagedProjectFolders,
      );
      if (Option.isSome(managedFolders)) {
        const isScratch = yield* Effect.suspend(() =>
          managedFolders.value.isScratchProject(input.projectId),
        ).pipe(Effect.catchCause(() => Effect.succeed(false)));
        if (isScratch) return false;
      }
    }

    if (input.isNonGitProject !== undefined) {
      if (!(yield* input.isNonGitProject())) return true;
      return input.tracksGitRepositories === undefined
        ? false
        : yield* input.tracksGitRepositories();
    }

    const gitVcsDriver = yield* resolveOptionalService(
      input.services?.gitVcsDriver,
      GitVcsDriver.GitVcsDriver,
    );
    if (Option.isSome(gitVcsDriver)) {
      const checked = yield* isGitWorkTree(gitVcsDriver.value, input.workspaceRoot);
      if (Option.isSome(checked)) {
        if (checked.value) return true;
        for (const folder of input.trackedFolders ?? []) {
          const trackedGit = yield* isGitWorkTree(gitVcsDriver.value, folder.path);
          if (Option.isSome(trackedGit) && trackedGit.value) return true;
        }
        return false;
      }
    }

    const fileSystem = yield* resolveOptionalService(
      input.services?.fileSystem,
      FileSystem.FileSystem,
    );
    const path = yield* resolveOptionalService(input.services?.path, Path.Path);
    if (Option.isSome(fileSystem) && Option.isSome(path)) {
      const exists = yield* fileSystem.value
        .exists(input.workspaceRoot)
        .pipe(Effect.catchCause(() => Effect.succeed(false)));
      if (exists) {
        if (yield* hasAncestorGitEntry(fileSystem.value, path.value, input.workspaceRoot)) {
          return true;
        }
        for (const folder of input.trackedFolders ?? []) {
          if (yield* hasAncestorGitEntry(fileSystem.value, path.value, folder.path)) {
            return true;
          }
        }
        return false;
      }
    }

    // Fail closed when isolation is required and the folder cannot be proven non-Git.
    return true;
  },
);

export const isWorktreeIsolationRequired = Effect.fn(
  "WorktreeIsolation.isWorktreeIsolationRequired",
)(function* (input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly project?: LegacyProjectSettingsFields | null;
  readonly trackedFolders?: ReadonlyArray<{ readonly path: string }> | undefined;
  readonly isScratchProject?: () => Effect.Effect<boolean>;
  readonly isNonGitProject?: () => Effect.Effect<boolean>;
  readonly tracksGitRepositories?: () => Effect.Effect<boolean>;
  readonly services?: WorktreeIsolationServices;
}): Effect.fn.Return<boolean> {
  const resolved = yield* resolveEffectiveProjectSettings({
    settings: input.settings,
    projectId: input.projectId,
    workspaceRoot: input.workspaceRoot,
    ...(input.project === undefined ? {} : { project: input.project }),
    ...(input.services === undefined ? {} : { services: input.services }),
  });
  if (resolved.settings.worktreeIsolation !== "required") {
    return false;
  }
  return yield* isGitNonScratchProject(input);
});
