import { CodeGraphExploreMetadata, OrchestratorMcpFailure } from "@harpia/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";

const CODEGRAPH_EXPLORE_TOOL = "codegraph_explore" as const;

const CodeGraphExploreTool = Tool.make(CODEGRAPH_EXPLORE_TOOL, {
  description:
    "Explore repository structure with the indexed CodeGraph (call paths, symbol definitions, references, dependencies, imports, and blast radius). Prefer ordinary file reads or grep for simple literal lookups.",
  parameters: Schema.Struct({
    query: Schema.String.annotate({
      description: "Natural-language question or symbol/architecture query to explore.",
    }),
    path: Schema.optional(
      Schema.String.annotate({
        description:
          "Optional repository or subdirectory path within the workspace (defaults to the thread's worktree or project root).",
      }),
    ),
    maxFiles: Schema.optional(
      Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(50)).annotate({
        description: "Maximum number of relevant files to include in the exploration output.",
      }),
    ),
  }),
  success: Schema.Struct({
    output: Schema.String,
    repoPath: Schema.String,
    truncated: Schema.Boolean,
    metadata: CodeGraphExploreMetadata,
  }),
  failure: OrchestratorMcpFailure,
  dependencies: [McpInvocationContext.McpInvocationContext],
})
  .annotate(Tool.Title, "Explore Code Graph")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const CodeGraphToolkit = Toolkit.make(CodeGraphExploreTool);
