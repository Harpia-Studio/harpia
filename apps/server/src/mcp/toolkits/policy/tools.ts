import {
  OrchestratorMcpFailure,
  PolicyActionKind,
  PolicyEvaluationResult,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";

const PolicyCheckTool = Tool.make("t3_policy_check", {
  description:
    "Check whether an action is allowed, requires approval, or is denied by T3 Code's project policy and Peer Guard. Set `queueApproval: true` to queue an approval request for the user when the decision is `ask`.",
  parameters: Schema.Struct({
    actionKind: PolicyActionKind,
    target: TrimmedNonEmptyString,
    detail: Schema.optionalKey(Schema.String),
    projectId: Schema.optionalKey(Schema.String),
    queueApproval: Schema.optionalKey(Schema.Boolean),
  }),
  success: PolicyEvaluationResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [McpInvocationContext.McpInvocationContext],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const PolicyToolkit = Toolkit.make(PolicyCheckTool);
