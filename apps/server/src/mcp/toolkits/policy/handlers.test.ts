import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ProjectPolicyService from "../../../policy/ProjectPolicyService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as PolicyHandlers from "./handlers.ts";
import { PolicyToolkit } from "./tools.ts";

const testInvocationScope = Layer.succeed(McpInvocationContext.McpInvocationContext, {
  authenticated: true,
  scopes: new Set(),
  thread: undefined,
} as never);

describe("Policy MCP toolkit", () => {
  it.effect(
    "evaluates actions via harpia_policy_check and queues approvals only when requested",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-policy-mcp-" });
          const configLayer = ServerConfig.layerTest(tempDir, { prefix: "harpia-policy-mcp-" });
          const secretStoreLayer = ServerSecretStore.layer.pipe(
            Layer.provide(configLayer),
            Layer.provide(NodeCrypto.layerSecureRandom),
          );
          const policyLayer = ProjectPolicyService.layer.pipe(
            Layer.provide(secretStoreLayer),
            Layer.provide(NodeCrypto.layerSecureRandom),
          );
          const dependencies = Layer.mergeAll(
            policyLayer,
            secretStoreLayer,
            configLayer,
            NodeCrypto.layerSecureRandom,
            testInvocationScope,
          ).pipe(Layer.provideMerge(NodeServices.layer));

          yield* Effect.gen(function* () {
            const policy = yield* ProjectPolicyService.ProjectPolicyService;
            yield* policy.upsertRule({
              name: "Ask env edits",
              scope: "global",
              scopeKey: null,
              actionKind: "file_write",
              pattern: "*.env",
              decision: "ask",
            });

            const toolkit = yield* PolicyToolkit.pipe(
              Effect.provide(
                McpToolAccess.HandlersLayer.layer(PolicyHandlers.layer).pipe(
                  Layer.provide(dependencies),
                ),
              ),
            );

            const dryChunks = yield* toolkit
              .handle("harpia_policy_check", {
                actionKind: "file_write",
                target: ".env",
              })
              .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
            const dryResult = dryChunks[0];
            expect(dryResult).toBeDefined();
            if (dryResult && !dryResult.isFailure && "decision" in dryResult.result) {
              expect(dryResult.result.decision).toBe("ask");
              expect(dryResult.result.approvalId).toBeNull();
            }

            const queuedChunks = yield* toolkit
              .handle("harpia_policy_check", {
                actionKind: "file_write",
                target: ".env",
                queueApproval: true,
              })
              .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
            const queuedResult = queuedChunks[0];
            expect(queuedResult).toBeDefined();
            if (queuedResult && !queuedResult.isFailure && "decision" in queuedResult.result) {
              expect(queuedResult.result.decision).toBe("ask");
              expect(queuedResult.result.approvalId).not.toBeNull();
            }
          }).pipe(Effect.provide(dependencies));
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );
});
