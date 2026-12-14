import { OrchestratorMcpFailure } from "@harpia/contracts";
import { STUDIO_ARTIFACT_OUTPUT_KEY } from "@harpia/shared/studioArtifact";
import * as Effect from "effect/Effect";

import * as DbDiagramService from "../../../studio/DbDiagramService.ts";
import * as UiStudioService from "../../../studio/UiStudioService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { StudioToolkit } from "./tools.ts";

const toStudioFailure = (error: { readonly code: string; readonly detail: string }) =>
  new OrchestratorMcpFailure({
    code:
      error.code === "invalid_request" || error.code === "region_lock_violation"
        ? "invalid_request"
        : "orchestration_error",
    message: error.detail,
  });

const handlers = {
  studio_ui_inspect: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const uiStudio = yield* UiStudioService.UiStudioService;
      return yield* uiStudio
        .inspectScreen({
          entryFile: input.entryFile,
          workspaceRoot: input.workspaceRoot ?? null,
        })
        .pipe(Effect.mapError(toStudioFailure));
    }),
  ),
  studio_ui_lint: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const uiStudio = yield* UiStudioService.UiStudioService;
      return yield* uiStudio
        .lint({
          ...(input.html !== undefined ? { html: input.html } : {}),
          ...(input.files !== undefined ? { files: input.files } : {}),
          workspaceRoot: input.workspaceRoot ?? null,
        })
        .pipe(Effect.mapError(toStudioFailure));
    }),
  ),
  studio_ui_render: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "studio_ui_render");
      const { limits } = yield* loadCaller();
      const uiStudio = yield* UiStudioService.UiStudioService;
      const result = yield* uiStudio
        .renderArtifact({
          threadId: thread.threadId,
          title: input.title,
          ...(input.subtitle !== undefined ? { subtitle: input.subtitle } : {}),
          ...(input.artifactId !== undefined ? { artifactId: input.artifactId } : {}),
          ...(input.revision !== undefined ? { revision: input.revision } : {}),
          ...(input.viewport !== undefined ? { viewport: input.viewport } : {}),
          ...(input.theme !== undefined ? { theme: input.theme } : {}),
          ...(input.height !== undefined ? { height: input.height } : {}),
          ...(input.baseHtml !== undefined ? { baseHtml: input.baseHtml } : {}),
          ...(input.allowedRegions !== undefined ? { allowedRegions: input.allowedRegions } : {}),
          ...(input.variants !== undefined ? { variants: input.variants } : {}),
          ...(input.states !== undefined ? { states: input.states } : {}),
          ...(input.includeBreakUi !== undefined ? { includeBreakUi: input.includeBreakUi } : {}),
          ...(input.sourceFiles !== undefined ? { sourceFiles: input.sourceFiles } : {}),
          ...(input.extraIcons !== undefined ? { extraIcons: input.extraIcons } : {}),
          workspaceRoot: input.workspaceRoot ?? null,
          localImages: limits.runtimeMode === "full-access",
        })
        .pipe(Effect.mapError(toStudioFailure));

      const lintDetails =
        result.manifest.lint.issues.length > 0
          ? ` Lint findings (${result.manifest.lint.issues.length}): ${[
              ...new Set(result.manifest.lint.issues.map((i) => `${i.rule}: ${i.message}`)),
            ]
              .slice(0, 4)
              .join("; ")}. Fix these in the next revision if relevant.`
          : "";

      return {
        [STUDIO_ARTIFACT_OUTPUT_KEY]: result.reference,
        lintSummary: {
          errorCount: result.manifest.lint.errorCount,
          warningCount: result.manifest.lint.warningCount,
        },
        extractedIcons: [...result.manifest.extractedIcons],
        message: `Interactive UI Studio artifact shown inline in the chat thread. Ask the user which variant or adjustment they prefer.${lintDetails}`,
      };
    }),
  ),
  studio_db_introspect: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const dbStudio = yield* DbDiagramService.DbDiagramService;
      return yield* dbStudio
        .introspect({
          path: input.path,
          ...(input.format !== undefined ? { format: input.format } : {}),
          gitRef: input.gitRef ?? null,
          repoRoot: input.repoRoot ?? null,
          ...(input.tables !== undefined ? { tables: input.tables } : {}),
        })
        .pipe(Effect.mapError(toStudioFailure));
    }),
  ),
  studio_db_diagram: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "studio_db_diagram");
      const dbStudio = yield* DbDiagramService.DbDiagramService;
      const result = yield* dbStudio
        .publishDiagram({
          threadId: thread.threadId,
          title: input.title,
          ...(input.subtitle !== undefined ? { subtitle: input.subtitle } : {}),
          ...(input.artifactId !== undefined ? { artifactId: input.artifactId } : {}),
          ...(input.revision !== undefined ? { revision: input.revision } : {}),
          ...(input.path !== undefined ? { path: input.path } : {}),
          repoRoot: input.repoRoot ?? null,
          ...(input.format !== undefined ? { format: input.format } : {}),
          beforeRef: input.beforeRef ?? null,
          afterRef: input.afterRef ?? null,
          ...(input.tables !== undefined ? { tables: input.tables } : {}),
          ...(input.schema !== undefined ? { schema: input.schema } : {}),
          ...(input.beforeSchema !== undefined ? { beforeSchema: input.beforeSchema } : {}),
        })
        .pipe(Effect.mapError(toStudioFailure));

      return {
        [STUDIO_ARTIFACT_OUTPUT_KEY]: result.reference,
        tableCount: result.manifest.schema.tables.length,
        summaryMarkdown:
          result.manifest.diff?.summaryMarkdown ??
          `Introspected ${result.manifest.schema.tables.length} table(s) (${result.manifest.sourceFormat}).`,
        message:
          "Interactive Database Diagram shown inline in the chat thread with pan/zoom ERD, migration risks, and SQL preview.",
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof StudioToolkit.tools>;

export const layer = McpToolAccess.toLayer(StudioToolkit, handlers);
