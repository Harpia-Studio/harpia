import { type CodeGraphError, OrchestratorMcpFailure, type ProjectId } from "@harpia/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as CodeGraphService from "../../../codegraph/CodeGraphService.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { CodeGraphToolkit } from "./tools.ts";

function toCodeGraphFailure(error: CodeGraphError): OrchestratorMcpFailure {
  switch (error.code) {
    case "disabled":
      return new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "CodeGraph is disabled on this server. Enable it in Settings -> CodeGraph before using codegraph_explore.",
      });
    case "binary_missing":
      return new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "CodeGraph binary is not installed. Install it or configure a binary path in Settings -> CodeGraph.",
      });
    case "not_indexed":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: error.detail.includes("currently being indexed")
          ? error.detail
          : `${error.detail} Open Settings -> CodeGraph to index this repository (indexing is not started automatically during tool calls).`,
      });
    case "path_outside_workspace":
      return new OrchestratorMcpFailure({
        code: "capability_denied",
        message: error.detail,
      });
    case "invalid_request":
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: error.detail,
      });
    default:
      return new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: error.detail,
      });
  }
}

export const layer = McpToolAccess.toLayer(
  CodeGraphToolkit,
  Effect.gen(function* () {
    const codeGraphOption = yield* Effect.serviceOption(CodeGraphService.CodeGraphService);
    const projectionsOption = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
    const projectsOption = yield* Effect.serviceOption(ProjectService.ProjectService);
    const pathOption = yield* Effect.serviceOption(Path.Path);

    return {
      codegraph_explore: McpToolAccess.readsAsCaller((input) =>
        Effect.gen(function* () {
          if (Option.isNone(codeGraphOption)) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "CodeGraph is not available on this server.",
            });
          }

          const scope = yield* McpInvocationContext.McpInvocationContext;
          let projectId: ProjectId | undefined;
          let worktreePath: string | null = null;

          if (scope.thread !== undefined && Option.isSome(projectionsOption)) {
            const shell = yield* projectionsOption.value
              .getThreadShell(scope.thread.threadId)
              .pipe(Effect.orElseSucceed(() => null));
            if (shell !== null) {
              projectId = shell.projectId;
              worktreePath = shell.worktreePath;
            }
          }

          let workspaceRoot: string | undefined;
          if (projectId !== undefined && Option.isSome(projectsOption)) {
            const project = yield* projectsOption.value
              .getById(projectId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
            if (Option.isSome(project)) {
              workspaceRoot = project.value.workspaceRoot;
            }
          }

          const cwd = worktreePath ?? workspaceRoot;
          const trimmedPath = input.path?.trim();
          let repoPath: string | undefined;
          if (trimmedPath !== undefined && trimmedPath.length > 0) {
            if (
              Option.isSome(pathOption) &&
              !pathOption.value.isAbsolute(trimmedPath) &&
              cwd !== undefined
            ) {
              repoPath = pathOption.value.resolve(cwd, trimmedPath);
            } else {
              repoPath = trimmedPath;
            }
          }

          const result = yield* codeGraphOption.value
            .explore({
              query: input.query,
              ...(repoPath !== undefined ? { repoPath } : {}),
              ...(cwd !== undefined ? { cwd } : {}),
              ...(projectId !== undefined ? { projectId } : {}),
              ...(input.maxFiles !== undefined ? { maxFiles: input.maxFiles } : {}),
            })
            .pipe(Effect.mapError(toCodeGraphFailure));

          let output =
            result.metadata.resolvedFromBaseRepo && result.metadata.headShaMismatch
              ? `[Note: Resolved from base repository index (${result.metadata.baseRepoHeadSha ?? "unknown"}) while worktree is at ${result.metadata.worktreeHeadSha ?? "unknown"}; symbols may be stale.]\n\n${result.output}`
              : result.output;

          if (result.truncated) {
            output = `${output}\n\n[Output truncated to protect context window. Narrow your query or pass a more specific path / lower maxFiles for complete source.]`;
          }

          return {
            output,
            repoPath: result.repoPath,
            truncated: result.truncated,
            metadata: result.metadata,
          };
        }),
      ),
    } satisfies McpToolAccess.Handlers<typeof CodeGraphToolkit.tools>;
  }),
);
