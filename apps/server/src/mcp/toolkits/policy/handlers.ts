import { OrchestratorMcpFailure } from "@harpia/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProjectPolicyService from "../../../policy/ProjectPolicyService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { PolicyToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(PolicyToolkit, {
  harpia_policy_check: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const policyOption = yield* Effect.serviceOption(ProjectPolicyService.ProjectPolicyService);
      if (Option.isNone(policyOption)) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Project policy service is not available on this server.",
        });
      }
      return yield* policyOption.value
        .evaluateAction({
          actionKind: input.actionKind,
          target: input.target,
          ...(input.detail === undefined ? {} : { detail: input.detail }),
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          ...(scope.thread === undefined ? {} : { threadId: scope.thread.threadId }),
          actor: "mcp",
          queueApprovalOnAsk: input.queueApproval === true,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: error.code === "invalid_request" ? "invalid_request" : "orchestration_error",
                message: error.detail,
              }),
          ),
        );
    }),
  ),
});
