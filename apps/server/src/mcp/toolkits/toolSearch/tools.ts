import { OrchestratorMcpFailure } from "@harpia/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";

const ToolSearchTool = Tool.make(McpToolExposure.TOOL_SEARCH, {
  description:
    "Discover Harpia built-in tools and configured external MCP server tools on demand (progressive disclosure). Pass query to search by intent/keyword, category (linear, issues, pull_requests, threads, projects, worktrees, browser, device, studio, collab, email, vault, orchestrator, files, environment, or mcp:<server>) to browse a domain, names to fetch exact schemas for specific tools (e.g. from moreMatches), or empty query/'catalog' to list active tool categories. Call returned tools via tool_call (when available) or directly by name.",
  parameters: Schema.Struct({
    query: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
    category: Schema.optional(
      Schema.String.check(Schema.isMaxLength(64)).annotate({
        description:
          "Optional domain or external MCP server filter (e.g. linear, pull_requests, browser, device, studio, or mcp:<server>).",
      }),
    ),
    names: Schema.optional(
      Schema.Array(Schema.String.check(Schema.isMaxLength(128)))
        .check(Schema.isMaxLength(12))
        .annotate({
          description: "Exact tool names to inspect schemas for directly.",
        }),
    ),
  }),
  success: Schema.Struct({
    tools: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        description: Schema.String,
        inputSchema: Schema.optional(Schema.Unknown),
      }),
    ),
    moreMatches: Schema.optional(
      Schema.Array(
        Schema.Struct({
          name: Schema.String,
          description: Schema.String,
        }),
      ),
    ),
    categories: Schema.optional(
      Schema.Array(
        Schema.Struct({
          category: Schema.String,
          count: Schema.Number,
          sample: Schema.Array(Schema.String),
        }),
      ),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, McpToolExposure.McpToolExposure],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ToolSearchToolkit = Toolkit.make(ToolSearchTool);
