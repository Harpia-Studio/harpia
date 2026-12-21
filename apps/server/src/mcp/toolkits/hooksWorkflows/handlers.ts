import { type HooksWorkflowsError, OrchestratorMcpFailure } from "@harpia/contracts";
import * as Effect from "effect/Effect";

import * as HooksWorkflowsService from "../../../hooks/HooksWorkflowsService.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { HooksWorkflowsToolkit } from "./tools.ts";

const mapHooksError = (error: HooksWorkflowsError) =>
  new OrchestratorMcpFailure({
    code:
      error.code === "invalid_request"
        ? "invalid_request"
        : error.code === "system_hook_protected"
          ? "capability_denied"
          : "orchestration_error",
    message: error.detail,
  });

export const layer = McpToolAccess.toLayer(HooksWorkflowsToolkit, {
  harpia_hooks_read: McpToolAccess.reads(({ harness, event, includeSystem }) =>
    Effect.gen(function* () {
      const service = yield* HooksWorkflowsService.HooksWorkflowsService;
      const snap = yield* service.getSnapshot().pipe(Effect.mapError(mapHooksError));
      const showSystem = includeSystem !== false;
      const filteredHooks = snap.hooks.filter((hook) => {
        if (harness !== undefined && hook.harness !== harness) return false;
        if (event !== undefined && hook.event !== event) return false;
        if (!showSystem && hook.origin === "system") return false;
        return true;
      });
      const filteredGroups = snap.antigravityGroups.filter((group) => {
        if (harness === "claude") return false;
        if (!showSystem && group.origin === "system") return false;
        if (event !== undefined && !group.events.includes(event)) return false;
        return true;
      });
      return {
        antigravity: snap.antigravity,
        claude: snap.claude,
        antigravityGroups: filteredGroups,
        hooks: filteredHooks,
        builtinGuardrails: snap.builtinGuardrails,
      };
    }),
  ),

  harpia_hooks_update: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const service = yield* HooksWorkflowsService.HooksWorkflowsService;

      const run = Effect.gen(function* () {
        yield* check;
        if (input.action === "toggle_group") {
          if (input.groupName === undefined || input.enabled === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "toggle_group requires groupName and enabled.",
            });
          }
          return yield* service
            .toggleAntigravityGroup({
              groupName: input.groupName,
              enabled: input.enabled,
              ...(input.expectedRevision === undefined
                ? {}
                : { expectedRevision: input.expectedRevision }),
              confirmSystem: false,
            })
            .pipe(Effect.mapError(mapHooksError));
        }

        if (input.harness === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `${input.action} requires harness ("antigravity" or "claude").`,
          });
        }

        if (input.action === "delete") {
          return yield* service
            .deleteHook({
              harness: input.harness,
              ...(input.groupName === undefined ? {} : { groupName: input.groupName }),
              ...(input.event === undefined ? {} : { event: input.event }),
              ...(input.entryIndex === undefined ? {} : { entryIndex: input.entryIndex }),
              ...(input.subHookIndex === undefined ? {} : { subHookIndex: input.subHookIndex }),
              ...(input.deleteWholeGroup === undefined
                ? {}
                : { deleteWholeGroup: input.deleteWholeGroup }),
              ...(input.expectedRevision === undefined
                ? {}
                : { expectedRevision: input.expectedRevision }),
              confirmSystem: false,
            })
            .pipe(Effect.mapError(mapHooksError));
        }

        if (input.event === undefined || input.command === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "upsert requires event and command.",
          });
        }

        return yield* service
          .upsertHook({
            harness: input.harness,
            mode: input.mode ?? "create",
            ...(input.groupName === undefined ? {} : { groupName: input.groupName }),
            event: input.event,
            ...(input.format === undefined ? {} : { format: input.format }),
            ...(input.matcher === undefined ? {} : { matcher: input.matcher }),
            command: input.command,
            ...(input.args === undefined ? {} : { args: input.args }),
            ...(input.timeout === undefined ? {} : { timeout: input.timeout }),
            ...(input.onFailure === undefined ? {} : { onFailure: input.onFailure }),
            ...(input.conditionIf === undefined ? {} : { conditionIf: input.conditionIf }),
            ...(input.entryIndex === undefined ? {} : { entryIndex: input.entryIndex }),
            ...(input.subHookIndex === undefined ? {} : { subHookIndex: input.subHookIndex }),
            ...(input.expectedRevision === undefined
              ? {}
              : { expectedRevision: input.expectedRevision }),
            confirmSystem: false,
          })
          .pipe(Effect.mapError(mapHooksError));
      });

      return yield* scope.thread === undefined
        ? run
        : executor.withLock(scope.thread.threadId, run);
    }),
  ),

  harpia_agent_workflows_read: McpToolAccess.reads(({ name }) =>
    Effect.gen(function* () {
      const service = yield* HooksWorkflowsService.HooksWorkflowsService;
      const snap = yield* service.getSnapshot().pipe(Effect.mapError(mapHooksError));
      if (name === undefined) {
        return {
          workflowsDir: snap.workflowsDir,
          workflows: snap.workflows,
          document: null,
        };
      }
      const doc = yield* service.readWorkflow({ name }).pipe(Effect.mapError(mapHooksError));
      return {
        workflowsDir: snap.workflowsDir,
        workflows: snap.workflows,
        document: doc,
      };
    }),
  ),

  harpia_agent_workflows_update: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const service = yield* HooksWorkflowsService.HooksWorkflowsService;

      const run = Effect.gen(function* () {
        yield* check;
        if (input.action === "delete") {
          return yield* service
            .deleteWorkflow({ name: input.name })
            .pipe(Effect.mapError(mapHooksError));
        }
        if (input.content === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "save requires content.",
          });
        }
        return yield* service
          .saveWorkflow({ name: input.name, content: input.content })
          .pipe(Effect.mapError(mapHooksError));
      });

      return yield* scope.thread === undefined
        ? run
        : executor.withLock(scope.thread.threadId, run);
    }),
  ),
});
