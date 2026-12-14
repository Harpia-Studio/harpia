// oxlint-disable effecttsgo/node-builtin-import -- Temporary directories for real VaultService MCP handler tests.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  type Project,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
  VaultSecretName,
} from "@harpia/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as VaultService from "../../../vault/VaultService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as VaultHandlers from "./handlers.ts";
import { VaultToolkit } from "./tools.ts";

const projectId = ProjectId.make("proj:vault-mcp");
const threadId = ThreadId.make("thread:vault-mcp");

type VaultHandlerDeps =
  | McpInvocationContext.McpInvocationContext
  | ThreadManagementService.ThreadManagementService
  | ProjectService.ProjectService
  | VaultService.VaultService;

const withVaultHandlers = <A, E>(
  runtimeMode: RuntimeMode,
  fn: (ctx: {
    readonly baseDir: string;
    readonly toolkit: Effect.Success<typeof VaultToolkit>;
    readonly vault: VaultService.VaultService["Service"];
  }) => Effect.Effect<A, E, VaultHandlerDeps>,
) =>
  Effect.acquireUseRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-vault-mcp-"))),
    (baseDir) => {
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:vault-mcp"),
        requestNamespace: "provider-session:vault-mcp",
        thread: {
          threadId,
          providerSessionId: "provider-session:vault-mcp",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      };
      const shell = {
        ...McpToolAccessTestkit.liveThreadShell(threadId, {
          runtimeMode,
          interactionMode: "default",
        }),
        projectId,
      };
      const configLayer = ServerConfig.layerTest(baseDir, baseDir);
      const vaultLayer = VaultService.layer.pipe(
        Layer.provideMerge(ServerSecretStore.layer.pipe(Layer.provide(configLayer))),
        Layer.provideMerge(configLayer),
        Layer.provideMerge(NodeCrypto.layer),
        Layer.provideMerge(NodeServices.layer),
      );
      const threadStub = {
        getThreadShell: () => Effect.succeed(shell),
        getThreadRecords: () => Effect.succeed(McpToolAccessTestkit.idleThreadProjection(shell)),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"];
      const projectStub = {
        getById: () =>
          Effect.succeedSome({
            id: projectId,
            title: "Vault Test Project",
            workspaceRoot: baseDir,
            scripts: [],
          } as unknown as Project),
      } as unknown as ProjectService.ProjectService["Service"];
      const deps = Layer.mergeAll(
        vaultLayer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
        Layer.succeed(ThreadManagementService.ThreadManagementService, threadStub),
        Layer.succeed(ProjectService.ProjectService, projectStub),
      );
      const handlersLayer = McpToolAccess.HandlersLayer.layer(VaultHandlers.layer).pipe(
        Layer.provideMerge(deps),
      );
      return Effect.gen(function* () {
        const toolkit = yield* VaultToolkit;
        const vault = yield* VaultService.VaultService;
        return yield* fn({ baseDir, toolkit, vault });
      }).pipe(Effect.provide(handlersLayer));
    },
    (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
  );

describe("VaultToolkit MCP handlers", () => {
  it.effect("harpia_vault_status returns metadata without leaking raw secret values", () =>
    withVaultHandlers("approval-required", ({ toolkit, vault }) =>
      Effect.gen(function* () {
        const secretValue = "super_secret_mcp_value_999888";
        yield* vault.upsertSecret({
          name: VaultSecretName.make("STRIPE_SECRET_KEY"),
          value: secretValue,
          scope: "global",
        });

        const status = yield* toolkit.handle("harpia_vault_status", {}).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((items) => items.at(-1)!),
        );
        assert.isFalse(status.isFailure);
        const serialized = JSON.stringify(status.result);
        assert.isFalse(serialized.includes(secretValue));
        assert.isTrue(serialized.includes("STRIPE_SECRET_KEY"));
      }),
    ),
  );

  it.effect("blocks execution tools outside full-access mode and allows them in full-access", () =>
    Effect.gen(function* () {
      // Blocked in approval-required mode.
      yield* withVaultHandlers("approval-required", ({ toolkit }) =>
        Effect.gen(function* () {
          const runRes = yield* toolkit
            .handle("harpia_vault_run_with_secrets", {
              command: process.execPath,
              args: ["-e", "console.log('hi')"],
            })
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.map((items) => items.at(-1)!),
            );
          assert.isTrue(runRes.isFailure);

          const sudoRes = yield* toolkit
            .handle("harpia_vault_sudo", { command: "id", args: [] })
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.map((items) => items.at(-1)!),
            );
          assert.isTrue(sudoRes.isFailure);
        }),
      );

      // Allowed in full-access mode with automatic output scrubbing.
      yield* withVaultHandlers("full-access", ({ toolkit, vault }) =>
        Effect.gen(function* () {
          const secretValue = "mcp_full_access_secret_token_555";
          yield* vault.upsertSecret({
            name: VaultSecretName.make("MCP_TOKEN"),
            value: secretValue,
            scope: "project",
            scopeKey: projectId,
          });

          const runRes = yield* toolkit
            .handle("harpia_vault_run_with_secrets", {
              command: process.execPath,
              args: ["-e", "process.stdout.write('val=' + process.env.MCP_TOKEN)"],
            })
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.map((items) => items.at(-1)!),
            );
          assert.isFalse(runRes.isFailure);
          const result = runRes.result as {
            readonly exitCode: number;
            readonly stdout: string;
            readonly redactedCount: number;
          };
          assert.strictEqual(result.exitCode, 0);
          assert.isFalse(result.stdout.includes(secretValue));
          assert.isTrue(result.stdout.includes("[REDACTED:MCP_TOKEN]"));
          assert.isTrue(result.redactedCount >= 1);
        }),
      );
    }),
  );
});
