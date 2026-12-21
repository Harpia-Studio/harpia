import {
  OrchestratorMcpFailure,
  type VaultCliProfileMetadata,
  VaultOperationError,
} from "@harpia/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as VaultService from "../../../vault/VaultService.ts";
import * as VaultSsoBroker from "../../../vault/VaultSsoBroker.ts";
import { isSsoLoginInvocation } from "../../../vault/VaultSsoParsers.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { VaultToolkit } from "./tools.ts";

const resolveCallerThreadContext = Effect.fn("VaultMcpHandlers.resolveCallerThreadContext")(
  function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.thread === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Vault tools require an active Harpia thread context.",
      });
    }
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const projection = yield* threadManagement.getThreadRecords(scope.thread.threadId, []).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Thread '${scope.thread!.threadId}' could not be loaded: ${String(cause)}`,
          }),
      ),
    );
    const projects = yield* ProjectService.ProjectService;
    const project = yield* projects
      .getById(projection.thread.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const workspaceRoot = Option.isSome(project) ? project.value.workspaceRoot : undefined;
    const folderPath = projection.thread.worktreePath ?? workspaceRoot;
    return {
      threadId: scope.thread.threadId,
      projectId: projection.thread.projectId,
      folderPath,
      runtimeMode: projection.thread.runtimeMode,
    };
  },
);

const requireFullAccessForExecution = (runtimeMode: string, toolName: string) =>
  runtimeMode === "full-access"
    ? Effect.void
    : Effect.fail(
        new VaultOperationError({
          code: "approval_required",
          detail: `${toolName} requires Full access mode on this thread.`,
        }),
      );

const requireVaultService = Effect.fn("VaultMcpHandlers.requireVaultService")(function* () {
  const vault = yield* Effect.serviceOption(VaultService.VaultService);
  if (Option.isNone(vault)) {
    return yield* new VaultOperationError({
      code: "crypto_error",
      detail: "Harpia Vault service is not initialized on this server.",
    });
  }
  return vault.value;
});

const scopeRankForProfile = (
  profile: VaultCliProfileMetadata,
  context: { readonly projectId?: string | undefined; readonly folderPath?: string | undefined },
): number => {
  if (profile.scope === "global") return 0;
  if (profile.scope === "project") {
    return context.projectId !== undefined && profile.scopeKey === context.projectId ? 1 : -1;
  }
  if (profile.scope === "folder" && profile.scopeKey !== null && context.folderPath !== undefined) {
    const normalizedKey = profile.scopeKey.replace(/[/\\]+$/, "");
    const normalizedFolder = context.folderPath.replace(/[/\\]+$/, "");
    if (
      normalizedFolder === normalizedKey ||
      normalizedFolder.startsWith(`${normalizedKey}/`) ||
      normalizedFolder.startsWith(`${normalizedKey}\\`)
    ) {
      return 2 + normalizedKey.length;
    }
  }
  return -1;
};

const resolveScopedCliProfile = (
  profiles: ReadonlyArray<VaultCliProfileMetadata>,
  name: string,
  context: { readonly projectId?: string | undefined; readonly folderPath?: string | undefined },
): VaultCliProfileMetadata | null => {
  let best: { readonly rank: number; readonly profile: VaultCliProfileMetadata } | null = null;
  for (const profile of profiles) {
    if (profile.name !== name) continue;
    const rank = scopeRankForProfile(profile, context);
    if (rank < 0) continue;
    if (best === null || rank >= best.rank) {
      best = { rank, profile };
    }
  }
  return best?.profile ?? null;
};

const handlers = {
  harpia_vault_status: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const ctx = yield* resolveCallerThreadContext();
      const vault = yield* requireVaultService();
      return yield* vault.getMcpStatus({
        projectId: ctx.projectId,
        folderPath: ctx.folderPath,
      });
    }),
  ),
  harpia_vault_run_cli: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const ctx = yield* resolveCallerThreadContext();
      yield* requireFullAccessForExecution(ctx.runtimeMode, "harpia_vault_run_cli");
      const vault = yield* requireVaultService();
      const ssoBroker = yield* Effect.serviceOption(VaultSsoBroker.VaultSsoBroker);
      const folderPath = input.folderPath ?? ctx.folderPath;
      const cwd = input.cwd ?? ctx.folderPath;
      const projectId = input.projectId ?? ctx.projectId;
      const cliInput = {
        ...input,
        projectId,
        ...(folderPath !== undefined ? { folderPath } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
      };
      if (Option.isSome(ssoBroker)) {
        const snapshot = yield* vault.getSnapshot();
        const profile = resolveScopedCliProfile(snapshot.cliProfiles, input.profileName, {
          projectId,
          folderPath: folderPath ?? cwd,
        });
        if (profile !== null && isSsoLoginInvocation(profile, input.args)) {
          return yield* ssoBroker.value.runSsoCli(
            {
              ...cliInput,
              waitMode: input.waitForSso ? "blocking" : "async_handoff",
            },
            { actor: "mcp", threadId: ctx.threadId },
          );
        }
      }
      return yield* vault.runCli(cliInput, { actor: "mcp", threadId: ctx.threadId });
    }),
  ),
  harpia_vault_http: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const ctx = yield* resolveCallerThreadContext();
      yield* requireFullAccessForExecution(ctx.runtimeMode, "harpia_vault_http");
      const vault = yield* requireVaultService();
      const folderPath = input.folderPath ?? ctx.folderPath;
      return yield* vault.executeHttp(
        {
          ...input,
          projectId: input.projectId ?? ctx.projectId,
          ...(folderPath !== undefined ? { folderPath } : {}),
        },
        { actor: "mcp", threadId: ctx.threadId },
      );
    }),
  ),
  harpia_vault_run_with_secrets: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const ctx = yield* resolveCallerThreadContext();
      yield* requireFullAccessForExecution(ctx.runtimeMode, "harpia_vault_run_with_secrets");
      const vault = yield* requireVaultService();
      const folderPath = input.folderPath ?? ctx.folderPath;
      const cwd = input.cwd ?? ctx.folderPath;
      return yield* vault.runWithSecrets(
        {
          ...input,
          projectId: input.projectId ?? ctx.projectId,
          ...(folderPath !== undefined ? { folderPath } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
        },
        { actor: "mcp", threadId: ctx.threadId },
      );
    }),
  ),
  harpia_vault_sudo: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const ctx = yield* resolveCallerThreadContext();
      yield* requireFullAccessForExecution(ctx.runtimeMode, "harpia_vault_sudo");
      const vault = yield* requireVaultService();
      const cwd = input.cwd ?? ctx.folderPath;
      return yield* vault.executeSudo(
        {
          ...input,
          ...(cwd !== undefined ? { cwd } : {}),
        },
        { actor: "mcp", threadId: ctx.threadId },
      );
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof VaultToolkit.tools>;

export const layer = McpToolAccess.toLayer(VaultToolkit, handlers);
