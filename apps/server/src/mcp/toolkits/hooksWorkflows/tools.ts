import {
  AgentWorkflowDocument,
  AgentWorkflowSummary,
  AntigravityHookGroupSummary,
  BuiltinGuardrailsStatus,
  HarnessHooksSummary,
  HookCommandEntry,
  HookEntryFormat,
  HookHarness,
  HooksWorkflowsSnapshot,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@harpia/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as HooksWorkflowsService from "../../../hooks/HooksWorkflowsService.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const sharedReadDeps = [
  McpInvocationContext.McpInvocationContext,
  HooksWorkflowsService.HooksWorkflowsService,
] as const;

const sharedWriteDeps = [
  McpInvocationContext.McpInvocationContext,
  HooksWorkflowsService.HooksWorkflowsService,
  ThreadManagementService.ThreadManagementService,
  ThreadCommandExecutor.ThreadCommandExecutor,
] as const;

const HooksReadResult = Schema.Struct({
  antigravity: HarnessHooksSummary,
  claude: HarnessHooksSummary,
  antigravityGroups: Schema.Array(AntigravityHookGroupSummary),
  hooks: Schema.Array(HookCommandEntry),
  builtinGuardrails: BuiltinGuardrailsStatus,
});

const HooksReadTool = Tool.make("harpia_hooks_read", {
  description:
    "List AI lifecycle hooks configured in Antigravity (~/.gemini/config/hooks.json) and Claude Code (~/.claude/settings.json). Filter by harness, event, or exclude system hooks.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    harness: Schema.optionalKey(HookHarness),
    event: Schema.optionalKey(Schema.String),
    includeSystem: Schema.optionalKey(Schema.Boolean),
  }),
  success: HooksReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...sharedReadDeps],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const HooksUpdateTool = Tool.make("harpia_hooks_update", {
  description:
    "Create, update, delete, or toggle user AI lifecycle hooks for Antigravity or Claude Code. System hooks (orca-*, harpia-*, ai-memory) cannot be modified over MCP.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals(["upsert", "delete", "toggle_group"]),
    harness: Schema.optionalKey(HookHarness),
    mode: Schema.optionalKey(Schema.Literals(["create", "update"])),
    groupName: Schema.optionalKey(Schema.String),
    enabled: Schema.optionalKey(Schema.Boolean),
    event: Schema.optionalKey(Schema.String),
    format: Schema.optionalKey(HookEntryFormat),
    matcher: Schema.optionalKey(Schema.NullOr(Schema.String)),
    command: Schema.optionalKey(Schema.String),
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    timeout: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    onFailure: Schema.optionalKey(Schema.NullOr(Schema.String)),
    conditionIf: Schema.optionalKey(Schema.NullOr(Schema.String)),
    entryIndex: Schema.optionalKey(Schema.Number),
    subHookIndex: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    deleteWholeGroup: Schema.optionalKey(Schema.Boolean),
    expectedRevision: Schema.optionalKey(Schema.String),
  }),
  success: HooksWorkflowsSnapshot,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...sharedWriteDeps],
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true);

const AgentWorkflowsReadResult = Schema.Struct({
  workflowsDir: Schema.String,
  workflows: Schema.Array(AgentWorkflowSummary),
  document: Schema.NullOr(AgentWorkflowDocument),
});

const AgentWorkflowsReadTool = Tool.make("harpia_agent_workflows_read", {
  description:
    "List reusable Python agent workflows in ~/.agents/workflows/, or pass `name` (e.g. review-3x.py) to read a workflow's full source.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    name: Schema.optionalKey(Schema.String),
  }),
  success: AgentWorkflowsReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...sharedReadDeps],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const AgentWorkflowsUpdateTool = Tool.make("harpia_agent_workflows_update", {
  description: "Save or delete a reusable Python agent workflow (*.py) in ~/.agents/workflows/.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals(["save", "delete"]),
    name: Schema.String,
    content: Schema.optionalKey(Schema.String),
  }),
  success: HooksWorkflowsSnapshot,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [...sharedWriteDeps],
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true);

export const HooksWorkflowsToolkit = Toolkit.make(
  HooksReadTool,
  HooksUpdateTool,
  AgentWorkflowsReadTool,
  AgentWorkflowsUpdateTool,
);
