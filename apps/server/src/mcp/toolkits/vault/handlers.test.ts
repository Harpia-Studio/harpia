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
  VaultProfileSlug,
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
import * as VaultSsoBroker from "../../../vault/VaultSsoBroker.ts";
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
  | VaultService.VaultService
  | VaultSsoBroker.VaultSsoBroker;

const withVaultHandlers = <A, E>(
  runtimeMode: RuntimeMode,
  fn: (ctx: {
    readonly baseDir: string;
    readonly toolkit: Effect.Success<typeof VaultToolkit>;
    readonly vault: VaultService.VaultService["Service"];
    readonly ssoBroker: VaultSsoBroker.VaultSsoBroker["Service"];
  }) => Effect.Effect<A, E, VaultHandlerDeps>,
) =>
  Effect.acquireUseRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-vault-mcp-"))),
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
      const ssoBrokerLayer = VaultSsoBroker.layer.pipe(Layer.provideMerge(vaultLayer));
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
        ssoBrokerLayer,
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
        const ssoBroker = yield* VaultSsoBroker.VaultSsoBroker;
        return yield* fn({ baseDir, toolkit, vault, ssoBroker });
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

  it.effect(
    "harpia_vault_status never leaks web credential passwords, TOTP secrets, or passkey private keys",
    () =>
      withVaultHandlers("approval-required", ({ toolkit, vault }) =>
        Effect.gen(function* () {
          const password = "web_cred_super_secret_pw_12345";
          const totpSecret = "JBSWY3DPEHPK3PXP9999";
          const passkeyPrivateKey = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgSECRETKEY";

          const profile = yield* vault.upsertCliProfile({
            name: VaultProfileSlug.make("aws-sso"),
            provider: "aws",
            binary: process.execPath,
            scope: "global",
            sso: {
              authMode: "sso_device_flow",
              idpAdapter: "aws_sso",
              allowedAuthOrigins: ["https://device.sso.us-east-1.amazonaws.com"],
            },
          });
          yield* vault.upsertWebCredential({
            profileId: profile.id,
            username: "alice@example.com",
            password,
            totpSecret,
            allowedAuthOrigins: ["https://device.sso.us-east-1.amazonaws.com"],
          });
          yield* vault.saveRegisteredPasskeyInternal({
            profileId: profile.id,
            rpId: "example.awsapps.com",
            credentialIdB64Url: "cred_id_public_123456",
            privateKeyPkcs8B64: passkeyPrivateKey,
            signCounter: 1,
            enrollmentSource: "test_fixture",
          });

          const status = yield* toolkit.handle("harpia_vault_status", {}).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((items) => items.at(-1)!),
          );
          assert.isFalse(status.isFailure);
          const serialized = JSON.stringify(status.result);
          assert.isFalse(serialized.includes(password));
          assert.isFalse(serialized.includes(totpSecret));
          assert.isFalse(serialized.includes(passkeyPrivateKey));
          assert.isFalse(serialized.includes("alice@example.com"));
          assert.isTrue(serialized.includes("aws-sso"));
        }),
      ),
  );

  it.effect(
    "harpia_vault_run_cli routes SSO login invocations through VaultSsoBroker with async_handoff and preserves approvalMode ask",
    () =>
      withVaultHandlers("full-access", ({ baseDir, toolkit, vault, ssoBroker }) =>
        Effect.gen(function* () {
          const fakeCliPath = NodePath.join(baseDir, "fake-sso-cli.mjs");
          const markerPath = NodePath.join(baseDir, "spawned-marker.txt");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              fakeCliPath,
              [
                `import fs from "node:fs";`,
                `fs.writeFileSync(${JSON.stringify(markerPath)}, "spawned");`,
                `process.stdout.write("Open https://device.sso.us-east-1.amazonaws.com/\\nThen enter the code:\\nABCD-EFGH\\n");`,
                `setInterval(() => {}, 10_000);`,
              ].join("\n"),
              "utf8",
            ),
          );

          // 1. approvalMode: "ask" blocks before spawning any child process.
          yield* vault.upsertCliProfile({
            name: VaultProfileSlug.make("aws-sso-ask"),
            provider: "aws",
            binary: process.execPath,
            extraArgs: [fakeCliPath],
            scope: "global",
            approvalMode: "ask",
            sso: {
              authMode: "sso_device_flow",
              idpAdapter: "aws_sso",
              allowedAuthOrigins: ["https://device.sso.us-east-1.amazonaws.com"],
            },
          });

          const denied = yield* toolkit
            .handle("harpia_vault_run_cli", {
              profileName: VaultProfileSlug.make("aws-sso-ask"),
              args: ["sso", "login"],
            })
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.map((items) => items.at(-1)!),
            );
          assert.isTrue(denied.isFailure);
          assert.deepStrictEqual(
            (denied.result as { readonly code?: string }).code,
            "approval_required",
          );
          const markerExists = yield* Effect.promise(() =>
            NodeFSP.access(markerPath).then(
              () => true,
              () => false,
            ),
          );
          assert.isFalse(markerExists);

          // 2. approvalMode: "auto" routes through VaultSsoBroker and returns async_handoff ssoPending.
          yield* vault.upsertCliProfile({
            name: VaultProfileSlug.make("aws-sso-auto"),
            provider: "aws",
            binary: process.execPath,
            extraArgs: [fakeCliPath],
            scope: "global",
            approvalMode: "auto",
            sso: {
              authMode: "sso_device_flow",
              idpAdapter: "aws_sso",
              allowedAuthOrigins: ["https://device.sso.us-east-1.amazonaws.com"],
            },
          });

          const handoff = yield* toolkit
            .handle("harpia_vault_run_cli", {
              profileName: VaultProfileSlug.make("aws-sso-auto"),
              args: ["sso", "login"],
            })
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.map((items) => items.at(-1)!),
            );
          assert.isFalse(handoff.isFailure);
          const result = handoff.result as {
            readonly exitCode: number;
            readonly ssoPending?: {
              readonly challengeId: string;
              readonly verificationUrl: string | null;
              readonly userCode: string | null;
            };
          };
          assert.strictEqual(result.exitCode, 0);
          assert.isDefined(result.ssoPending);
          assert.strictEqual(
            result.ssoPending!.verificationUrl,
            "https://device.sso.us-east-1.amazonaws.com/",
          );
          assert.strictEqual(result.ssoPending!.userCode, "ABCD-EFGH");

          // Clean up the background child process.
          yield* ssoBroker.respondSsoChallenge(
            {
              challengeId: result.ssoPending!.challengeId as never,
              action: "cancel",
            },
            { actor: "user" },
          );

          // 3. waitForSso: true blocks until the SSO CLI exits and returns its final result.
          const fastSsoCliPath = NodePath.join(baseDir, "fast-sso-cli.mjs");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              fastSsoCliPath,
              [
                `process.stdout.write("Open https://device.sso.us-east-1.amazonaws.com/\\nThen enter the code:\\nWAIT-1234\\n");`,
                `setTimeout(() => { process.stdout.write("Successfully logged in\\n"); process.exit(0); }, 50);`,
              ].join("\n"),
              "utf8",
            ),
          );
          yield* vault.upsertCliProfile({
            name: VaultProfileSlug.make("aws-sso-blocking"),
            provider: "aws",
            binary: process.execPath,
            extraArgs: [fastSsoCliPath],
            scope: "global",
            approvalMode: "auto",
            sso: {
              authMode: "sso_device_flow",
              idpAdapter: "aws_sso",
              allowedAuthOrigins: ["https://device.sso.us-east-1.amazonaws.com"],
            },
          });

          const blocking = yield* toolkit
            .handle("harpia_vault_run_cli", {
              profileName: VaultProfileSlug.make("aws-sso-blocking"),
              args: ["sso", "login"],
              waitForSso: true,
            })
            .pipe(
              Stream.unwrap,
              Stream.runCollect,
              Effect.map((items) => items.at(-1)!),
            );
          assert.isFalse(blocking.isFailure);
          const blockingResult = blocking.result as {
            readonly exitCode: number;
            readonly stdout: string;
            readonly ssoPending?: unknown;
          };
          assert.strictEqual(blockingResult.exitCode, 0);
          assert.isUndefined(blockingResult.ssoPending);
          assert.isTrue(blockingResult.stdout.includes("Successfully logged in"));
        }),
      ),
  );
});
