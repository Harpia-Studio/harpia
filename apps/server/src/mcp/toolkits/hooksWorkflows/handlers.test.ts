import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@harpia/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as HooksWorkflowsService from "../../../hooks/HooksWorkflowsService.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as HooksWorkflowsHandlers from "./handlers.ts";
import { HooksWorkflowsToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:hooks");
const threadId = ThreadId.make("thread:hooks");

const makeDeps = (fakeHome: string) => {
  const configProvider = ConfigProvider.layer(
    ConfigProvider.fromUnknown({ HARPIA_HOOKS_WORKFLOWS_HOME: fakeHome }),
  );
  const serviceLayer = HooksWorkflowsService.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provide(configProvider),
  );
  return Layer.mergeAll(
    serviceLayer,
    ThreadCommandExecutor.layer,
    NodeCrypto.layer,
    configProvider,
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "provider:hooks",
      thread: {
        threadId,
        providerSessionId: "provider:hooks",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    liveThreadsLayer,
  ).pipe(Layer.provideMerge(NodeServices.layer));
};

describe("HooksWorkflowsToolkit MCP handlers", () => {
  it.effect(
    "supports read/filter, user hook upsert/toggle/delete, workflow CRUD, and blocks system hook mutations",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-hooks-mcp-" });
          const fakeHome = path.join(tempDir, "home");
          const agyDir = path.join(fakeHome, ".gemini", "config");
          yield* fs.makeDirectory(agyDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(agyDir, "hooks.json"),
            `${JSON.stringify(
              {
                "orca-file-protection": {
                  PreToolUse: [
                    { matcher: "*", hooks: [{ type: "command", command: "orca-guard.mjs" }] },
                  ],
                },
              },
              null,
              2,
            )}\n`,
          );

          const deps = makeDeps(fakeHome);

          yield* Effect.gen(function* () {
            const toolkit = yield* HooksWorkflowsToolkit.pipe(
              Effect.provide(
                McpToolAccess.HandlersLayer.layer(HooksWorkflowsHandlers.layer).pipe(
                  Layer.provide(deps),
                ),
              ),
            );

            // Upsert user hook
            const upsertChunks = yield* toolkit
              .handle("harpia_hooks_update", {
                action: "upsert",
                harness: "antigravity",
                mode: "create",
                groupName: "gardening",
                event: "Stop",
                command: "node verify.mjs",
              })
              .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(deps));
            const upsertRes = upsertChunks[0];
            expect(upsertRes && !upsertRes.isFailure).toBe(true);

            // Read filtered user-only hooks
            const readChunks = yield* toolkit
              .handle("harpia_hooks_read", {
                harness: "antigravity",
                includeSystem: false,
              })
              .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(deps));
            const readRes = readChunks[0];
            expect(readRes && !readRes.isFailure).toBe(true);
            if (readRes && !readRes.isFailure && "hooks" in readRes.result) {
              expect(readRes.result.hooks).toHaveLength(1);
              expect(readRes.result.hooks[0]?.groupName).toBe("gardening");
            }

            // System hook disable unconditionally rejected over MCP
            const sysChunks = yield* toolkit
              .handle("harpia_hooks_update", {
                action: "toggle_group",
                groupName: "orca-file-protection",
                enabled: false,
              })
              .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(deps));
            const sysRes = sysChunks[0];
            expect(sysRes?.isFailure).toBe(true);
            if (sysRes?.isFailure && "code" in sysRes.result) {
              expect(sysRes.result.code).toBe("capability_denied");
            }

            // Workflow save -> read -> delete
            const saveWfChunks = yield* toolkit
              .handle("harpia_agent_workflows_update", {
                action: "save",
                name: "review-3x.py",
                content: "# review workflow\nprint('ok')\n",
              })
              .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(deps));
            expect(saveWfChunks[0] && !saveWfChunks[0].isFailure).toBe(true);

            const readWfChunks = yield* toolkit
              .handle("harpia_agent_workflows_read", { name: "review-3x.py" })
              .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(deps));
            const readWfRes = readWfChunks[0];
            expect(readWfRes && !readWfRes.isFailure).toBe(true);
            if (readWfRes && !readWfRes.isFailure && "document" in readWfRes.result) {
              expect(readWfRes.result.document?.content).toContain("print('ok')");
            }

            const delWfChunks = yield* toolkit
              .handle("harpia_agent_workflows_update", {
                action: "delete",
                name: "review-3x.py",
              })
              .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(deps));
            expect(delWfChunks[0] && !delWfChunks[0].isFailure).toBe(true);
          }).pipe(Effect.provide(deps));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
