import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ExternalMcpHub from "../../ExternalMcpHub.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import { ToolSearchToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(
  ToolSearchToolkit,
  Effect.gen(function* () {
    const externalHub = yield* Effect.serviceOption(ExternalMcpHub.ExternalMcpHub);
    return {
      tool_search: McpToolAccess.readsAsCaller(({ query, category, names }) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext.pipe(
            Effect.flatMap((current) =>
              McpInvocationContext.requireThreadScope(current, "tool_search"),
            ),
          );
          const exposure = yield* McpToolExposure.McpToolExposure;
          // Only merge external MCP hub tools in deferred-proxy mode where `tool_call` is available.
          // Skip external fetches when `names` asks exclusively for built-in tools or `category`
          // explicitly targets a built-in category, so offline external servers never stall built-in lookups.
          const normalizedCategory = category?.trim().toLowerCase();
          const wantsExternal =
            scope.toolExposure === "deferred-proxy" &&
            scope.tokenKind !== "agent-cli" &&
            Option.isSome(externalHub) &&
            (names === undefined ||
              names.length === 0 ||
              names.some((name) => ExternalMcpHub.isExternalToolName(name.trim()))) &&
            (normalizedCategory === undefined ||
              normalizedCategory.length === 0 ||
              !McpToolExposure.BUILT_IN_TOOL_CATEGORIES.has(normalizedCategory));
          const requestedServerName =
            normalizedCategory !== undefined &&
            normalizedCategory.startsWith(ExternalMcpHub.EXTERNAL_MCP_CATEGORY_PREFIX)
              ? normalizedCategory.slice(ExternalMcpHub.EXTERNAL_MCP_CATEGORY_PREFIX.length)
              : normalizedCategory !== undefined &&
                  normalizedCategory.length > 0 &&
                  !McpToolExposure.BUILT_IN_TOOL_CATEGORIES.has(normalizedCategory)
                ? normalizedCategory
                : undefined;
          const extraTools =
            wantsExternal && Option.isSome(externalHub)
              ? yield* externalHub.value.listToolsForThread(
                  scope.thread.threadId,
                  scope.thread.providerSessionId,
                  requestedServerName === undefined
                    ? undefined
                    : { serverName: requestedServerName },
                )
              : undefined;
          return yield* exposure.search(scope.thread.providerSessionId, query ?? "", {
            mode: scope.toolExposure,
            category,
            names,
            ...(extraTools !== undefined && extraTools.length > 0 ? { extraTools } : {}),
          });
        }),
      ),
    };
  }),
);
