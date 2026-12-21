// oxlint-disable effecttsgo/node-builtin-import -- Tests spin up a real ephemeral local HTTP server and symlinks to verify gateway SSRF/redirect/scrubbing and Secret Shield realpath handling.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, SecretProviderId, VaultProfileSlug, VaultSecretName } from "@harpia/contracts";
import * as SecretResolverCore from "@harpia/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import { parseDotEnv } from "./dotenvParser.ts";
import {
  decryptAesGcm,
  encryptAesGcm,
  maskSecretPreview,
  resolveMasterKey,
} from "./VaultCrypto.ts";
import { sanitizeChildEnv, scrubSensitiveMaterial, scrubText } from "./VaultScrubber.ts";
import * as VaultService from "./VaultService.ts";
import { classifySudoCommand } from "./VaultSudoClassifier.ts";
import { decodeBase32, generateTotp, generateTotpWindow, parseOtpAuthUri } from "./VaultTotp.ts";

const withTempBaseDir = <A, E, R>(
  fn: (baseDir: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-vault-test-"))),
    fn,
    (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
  );

const makeVaultLayer = (
  baseDir: string,
  taskFolders?: ReadonlyArray<{
    readonly worktreePath: string;
    readonly repoRoot: string;
  }>,
) => {
  const configLayer = ServerConfig.layerTest(baseDir, baseDir);
  const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(configLayer));
  const taskFolderLayer =
    taskFolders !== undefined
      ? Layer.succeed(
          TaskFolderStore.TaskFolderStore,
          TaskFolderStore.TaskFolderStore.of({
            list: Effect.succeed([]),
            stream: Stream.empty,
            findContaining: (targetPath) => {
              const norm = NodePath.resolve(targetPath);
              const match = taskFolders.find(
                (entry) =>
                  norm === NodePath.resolve(entry.worktreePath) ||
                  norm.startsWith(`${NodePath.resolve(entry.worktreePath)}${NodePath.sep}`),
              );
              if (!match) return Effect.succeed(null);
              return Effect.succeed({
                root: NodePath.resolve(match.worktreePath),
                projectId: ProjectId.make("proj_test"),
                projectRoot: NodePath.resolve(match.repoRoot),
                anchor: "feat/test",
                projectPath: NodePath.resolve(match.worktreePath),
                projectIsWorktree: true,
                repositories: [
                  {
                    name: "bidchex-backend",
                    repositoryPath: NodePath.resolve(match.repoRoot),
                    worktreePath: NodePath.resolve(match.worktreePath),
                  },
                ],
              });
            },
            put: () => Effect.void,
            remove: () => Effect.void,
          }),
        )
      : Layer.empty;

  return VaultService.layer.pipe(
    Layer.provideMerge(secretStoreLayer),
    Layer.provideMerge(taskFolderLayer),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
  );
};

describe("VaultCrypto", () => {
  it("encrypts and decrypts with AES-256-GCM and rejects wrong AAD or tampering", () => {
    const key = Uint8Array.from(Buffer.alloc(32, 0x42));
    const envelope = encryptAesGcm(key, "super-secret-value-123", "aad:test:1");
    assert.strictEqual(decryptAesGcm(key, envelope, "aad:test:1"), "super-secret-value-123");

    let aadFailed = false;
    try {
      decryptAesGcm(key, envelope, "aad:wrong");
    } catch {
      aadFailed = true;
    }
    assert.isTrue(aadFailed);

    const tampered = {
      ...envelope,
      ciphertext: Buffer.from("tampered-bytes").toString("base64"),
    };
    let tamperFailed = false;
    try {
      decryptAesGcm(key, tampered, "aad:test:1");
    } catch {
      tamperFailed = true;
    }
    assert.isTrue(tamperFailed);
  });

  it("masks short and long previews without revealing full secrets", () => {
    assert.strictEqual(maskSecretPreview(""), "••••");
    assert.strictEqual(maskSecretPreview("short"), "••••");
    assert.strictEqual(maskSecretPreview("sk_live_1234567890abcd"), "sk_…bcd");
  });

  it.effect("supports explicit 64-char hex env master key and rejects invalid hex", () =>
    withTempBaseDir((baseDir) =>
      Effect.gen(function* () {
        const secretStore = yield* ServerSecretStore.ServerSecretStore;
        const goodHex = "a".repeat(64);
        const envResolved = yield* resolveMasterKey(secretStore, goodHex);
        assert.strictEqual(envResolved.backend, "env_key");
        assert.strictEqual(envResolved.key.byteLength, 32);

        const badResult = yield* resolveMasterKey(secretStore, "not-valid-hex").pipe(Effect.result);
        assert.strictEqual(badResult._tag, "Failure");

        const fileResolved = yield* resolveMasterKey(secretStore, "");
        assert.strictEqual(fileResolved.backend, "file_key");
        assert.strictEqual(fileResolved.key.byteLength, 32);
      }).pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
            Layer.provide(NodeCrypto.layer),
            Layer.provide(NodeServices.layer),
          ),
        ),
      ),
    ),
  );
});

describe("dotenvParser", () => {
  it("parses export, quotes, escapes, multiline values, comments, and reports invalid keys", () => {
    const parsed = parseDotEnv(`
# comment line
export API_TOKEN="tok_123456"
SIMPLE=hello # trailing comment
SINGLE='literal $VALUE # not comment'
ESCAPED="line1\\nline2\\t\\"quoted\\""
MULTILINE="first
second"
123_BAD=nope
NO_EQUALS_LINE
`);
    assert.deepStrictEqual(
      parsed.entries.map((entry) => [entry.name, entry.value]),
      [
        ["API_TOKEN", "tok_123456"],
        ["SIMPLE", "hello"],
        ["SINGLE", "literal $VALUE # not comment"],
        ["ESCAPED", 'line1\nline2\t"quoted"'],
        ["MULTILINE", "first\nsecond"],
      ],
    );
    assert.strictEqual(parsed.warnings.length, 2);
  });
});

describe("VaultScrubber", () => {
  it("scrubs raw, URL-encoded, base64, and JSON-escaped secret variants", () => {
    const secret = "sk_live_p+s/secret=999";
    const text = [
      `raw=${secret}`,
      `url=${encodeURIComponent(secret)}`,
      `b64=${Buffer.from(secret, "utf8").toString("base64")}`,
      `json=${JSON.stringify(secret).slice(1, -1)}`,
    ].join("\n");
    const result = scrubText(text, [{ name: "STRIPE_KEY", value: secret }]);
    assert.isFalse(result.text.includes(secret));
    assert.isFalse(result.text.includes(encodeURIComponent(secret)));
    assert.isFalse(result.text.includes(Buffer.from(secret, "utf8").toString("base64")));
    assert.isTrue(result.redactedCount >= 3);
    assert.isTrue(result.text.includes("[REDACTED:STRIPE_KEY]"));
  });

  it("sanitizes ambient child env according to off, standard, and strict tiers", () => {
    const ambient = {
      PATH: "/usr/bin",
      HOME: "/home/dev",
      OPENAI_API_KEY: "sk-leaked",
      AWS_SECRET_ACCESS_KEY: "aws-leaked",
      APP_FEATURE_FLAG: "ok",
    };
    const offEnv = sanitizeChildEnv(ambient, "off");
    assert.strictEqual(offEnv.OPENAI_API_KEY, "sk-leaked");

    const standardEnv = sanitizeChildEnv(ambient, "standard");
    assert.strictEqual(standardEnv.PATH, "/usr/bin");
    assert.strictEqual(standardEnv.APP_FEATURE_FLAG, "ok");
    assert.isUndefined(standardEnv.OPENAI_API_KEY);
    assert.isUndefined(standardEnv.AWS_SECRET_ACCESS_KEY);

    const strictEnv = sanitizeChildEnv(ambient, "strict");
    assert.strictEqual(strictEnv.PATH, "/usr/bin");
    assert.strictEqual(strictEnv.HOME, "/home/dev");
    assert.isUndefined(strictEnv.APP_FEATURE_FLAG);
    assert.isUndefined(strictEnv.OPENAI_API_KEY);
  });
});

describe("VaultSudoClassifier", () => {
  it("blocks interactive shells and destructive commands and classifies safe commands", () => {
    assert.strictEqual(classifySudoCommand("bash", []).commandClass, "destructive");
    assert.strictEqual(classifySudoCommand("su", ["-"]).commandClass, "destructive");
    assert.strictEqual(classifySudoCommand("env", ["bash"]).commandClass, "destructive");
    assert.strictEqual(classifySudoCommand("cat", ["/etc/shadow"]).commandClass, "system_modify");
    assert.strictEqual(classifySudoCommand("rm", ["-rf", "/"]).commandClass, "destructive");
    assert.strictEqual(classifySudoCommand("mkfs.ext4", ["/dev/sda1"]).commandClass, "destructive");
    assert.strictEqual(
      classifySudoCommand("systemctl", ["status", "nginx"]).commandClass,
      "safe_readonly",
    );
    assert.strictEqual(
      classifySudoCommand("systemctl", ["restart", "nginx"]).commandClass,
      "service_control",
    );
    assert.strictEqual(
      classifySudoCommand("apt-get", ["install", "-y", "jq"]).commandClass,
      "package_install",
    );
    assert.strictEqual(
      classifySudoCommand("chmod", ["600", "/etc/foo"]).commandClass,
      "system_modify",
    );
  });
});

describe("VaultService end-to-end", () => {
  it.effect(
    "enforces global -> project -> folder precedence including worktree-to-repo normalization",
    () =>
      withTempBaseDir((baseDir) =>
        Effect.gen(function* () {
          const repoRoot = NodePath.join(baseDir, "bidchex-backend");
          const worktreeDir = NodePath.join(baseDir, "worktrees", "feat-vault", "bidchex-backend");
          yield* Effect.promise(() => NodeFSP.mkdir(repoRoot, { recursive: true }));
          yield* Effect.promise(() => NodeFSP.mkdir(worktreeDir, { recursive: true }));

          const layer = makeVaultLayer(baseDir, [{ worktreePath: worktreeDir, repoRoot }]);
          yield* Effect.gen(function* () {
            const vault = yield* VaultService.VaultService;

            const g = yield* vault.upsertSecret({
              name: VaultSecretName.make("DATABASE_URL"),
              value: "postgres://global-val-111",
              scope: "global",
            });
            const p = yield* vault.upsertSecret({
              name: VaultSecretName.make("DATABASE_URL"),
              value: "postgres://project-val-222222",
              scope: "project",
              scopeKey: "proj_1",
            });
            yield* vault.upsertSecret({
              name: VaultSecretName.make("DATABASE_URL"),
              value: "postgres://folder-val-3333333333",
              scope: "folder",
              scopeKey: repoRoot,
            });

            // Editing metadata without a new value keeps existing ciphertext intact.
            yield* vault.upsertSecret({
              id: g.id,
              name: VaultSecretName.make("DATABASE_URL"),
              scope: "global",
              description: "Updated description",
            });
            const revealedGlobal = yield* vault.revealSecret({ id: g.id });
            assert.strictEqual(revealedGlobal.value, "postgres://global-val-111");

            // Running inside a worktree resolves the secret defined on its owning repoRoot!
            const worktreeRun = yield* vault.runWithSecrets({
              command: process.execPath,
              args: [
                "-e",
                "const v = process.env.DATABASE_URL || ''; process.stdout.write('len=' + v.length + ' leak=' + v);",
              ],
              projectId: "proj_1",
              folderPath: worktreeDir,
            });
            assert.strictEqual(worktreeRun.exitCode, 0);
            assert.isTrue(
              worktreeRun.stdout.includes(`len=${"postgres://folder-val-3333333333".length}`),
            );
            assert.isFalse(worktreeRun.stdout.includes("postgres://folder-val-3333333333"));
            assert.isTrue(worktreeRun.stdout.includes("[REDACTED:DATABASE_URL]"));
            assert.isTrue(worktreeRun.redactedCount >= 1);

            // Without folderPath, project scope wins over global.
            const projRun = yield* vault.runWithSecrets({
              command: process.execPath,
              args: [
                "-e",
                "const v = process.env.DATABASE_URL || ''; process.stdout.write('len=' + v.length);",
              ],
              projectId: "proj_1",
            });
            assert.strictEqual(projRun.stdout, `len=${"postgres://project-val-222222".length}`);

            // Delete project secret -> global wins when no folder matches.
            yield* vault.deleteSecret({ id: p.id });
            const globalRun = yield* vault.runWithSecrets({
              command: process.execPath,
              args: [
                "-e",
                "const v = process.env.DATABASE_URL || ''; process.stdout.write('len=' + v.length);",
              ],
              projectId: "proj_1",
            });
            assert.strictEqual(globalRun.stdout, `len=${"postgres://global-val-111".length}`);

            // Bulk .env import (skip existing when overwrite=false, overwrite when true).
            const imp1 = yield* vault.importDotEnv({
              scope: "global",
              content: "DATABASE_URL=postgres://new\nNEW_KEY=brand_new_secret_123\n",
              overwrite: false,
            });
            assert.strictEqual(imp1.imported, 1);
            assert.strictEqual(imp1.skipped, 1);
            assert.strictEqual(imp1.updated, 0);

            const imp2 = yield* vault.importDotEnv({
              scope: "global",
              content: "DATABASE_URL=postgres://overwritten_secret_123\n",
              overwrite: true,
            });
            assert.strictEqual(imp2.updated, 1);

            const audit = yield* vault.listAudit({ limit: 50 });
            assert.isTrue(audit.chainValid);
            assert.isTrue(audit.totalEntries >= 6);
          }).pipe(Effect.provide(layer));
        }),
      ),
  );

  it.effect(
    "API Keys Gateway injects auth, enforces host allowlist & manual redirects, and scrubs echoed secrets",
    () =>
      withTempBaseDir((baseDir) =>
        Effect.acquireUseRelease(
          Effect.promise(
            () =>
              new Promise<{ readonly server: NodeHttp.Server; readonly port: number }>(
                (resolve, reject) => {
                  const server = NodeHttp.createServer((req, res) => {
                    if (req.url?.startsWith("/redirect")) {
                      res.statusCode = 302;
                      res.setHeader("Location", "https://evil.example/steal");
                      res.end("redirecting");
                      return;
                    }
                    const chunks: Array<Buffer> = [];
                    req.on("data", (c: Buffer) => chunks.push(c));
                    req.on("end", () => {
                      res.statusCode = 200;
                      res.setHeader("Content-Type", "application/json");
                      res.setHeader("X-Echo-Auth", String(req.headers.authorization ?? ""));
                      res.end(
                        JSON.stringify({
                          method: req.method,
                          url: req.url,
                          authorization: req.headers.authorization ?? null,
                          apiKeyHeader: req.headers["x-custom-key"] ?? null,
                          body: Buffer.concat(chunks).toString("utf8"),
                        }),
                      );
                    });
                  });
                  server.on("error", reject);
                  server.listen(0, "127.0.0.1", () => {
                    const addr = server.address();
                    if (addr === null || typeof addr === "string") {
                      reject(new Error("Unexpected server address"));
                      return;
                    }
                    resolve({ server, port: addr.port });
                  });
                },
              ),
          ),
          ({ port }) =>
            Effect.gen(function* () {
              const vault = yield* VaultService.VaultService;
              const secretVal = "sk_gateway_super_secret_token_987654";

              yield* vault.upsertApiKey({
                name: VaultProfileSlug.make("local-echo"),
                description: "Local Echo API",
                baseUrl: `http://127.0.0.1:${port}`,
                allowedHosts: ["127.0.0.1"],
                authType: "bearer",
                secretValue: secretVal,
                scope: "global",
              });

              // 1. Valid request injects Authorization: Bearer ... and scrubs echoed secret from body & headers.
              const ok = yield* vault.executeHttp({
                apiKeyName: "local-echo",
                method: "POST",
                path: "/v1/ping",
                body: JSON.stringify({ ok: true }),
              });
              assert.strictEqual(ok.status, 200);
              assert.isFalse(ok.body.includes(secretVal));
              assert.isTrue(ok.body.includes("[REDACTED:local-echo]"));
              assert.isFalse((ok.headers["x-echo-auth"] ?? "").includes(secretVal));
              assert.isTrue(ok.redactedCount >= 2);

              // 2. Manual redirect returns 302 without following to evil.example.
              const redir = yield* vault.executeHttp({
                apiKeyName: "local-echo",
                method: "GET",
                path: "/redirect",
              });
              assert.strictEqual(redir.status, 302);
              assert.strictEqual(redir.headers.location, "https://evil.example/steal");

              // 3. Cross-host SSRF attempts are rejected before network I/O.
              const ssrf1 = yield* vault
                .executeHttp({
                  apiKeyName: "local-echo",
                  method: "GET",
                  path: "https://evil.example/steal",
                })
                .pipe(Effect.result);
              assert.strictEqual(ssrf1._tag, "Failure");

              const ssrf2 = yield* vault
                .executeHttp({
                  apiKeyName: "local-echo",
                  method: "GET",
                  path: "//evil.example/steal",
                })
                .pipe(Effect.result);
              assert.strictEqual(ssrf2._tag, "Failure");

              const ssrf3 = yield* vault
                .executeHttp({
                  apiKeyName: "local-echo",
                  method: "GET",
                  path: "\\\\evil.example/steal",
                })
                .pipe(Effect.result);
              assert.strictEqual(ssrf3._tag, "Failure");

              // 4. Basic Auth echoed credentials are scrubbed too (base64(user:secret)).
              yield* vault.upsertApiKey({
                name: VaultProfileSlug.make("local-basic"),
                baseUrl: `http://127.0.0.1:${port}`,
                allowedHosts: ["127.0.0.1"],
                authType: "basic",
                username: "admin",
                secretValue: "basic_super_secret_pw_555",
                scope: "global",
              });
              const basicRes = yield* vault.executeHttp({
                apiKeyName: "local-basic",
                method: "GET",
                path: "/v1/basic",
              });
              const expectedB64 = Buffer.from("admin:basic_super_secret_pw_555", "utf8").toString(
                "base64",
              );
              assert.strictEqual(basicRes.status, 200);
              assert.isFalse(basicRes.body.includes(expectedB64));
              assert.isFalse((basicRes.headers["x-echo-auth"] ?? "").includes(expectedB64));
              assert.isTrue(basicRes.body.includes("[REDACTED:local-basic:basic]"));
            }).pipe(Effect.provide(makeVaultLayer(baseDir))),
          ({ server }) =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  server.close(() => resolve());
                }),
            ),
        ),
      ),
  );

  it.effect(
    "CLI Vault enforces allowedSubcommands, approvalMode grants, and scrubs stdout/stderr",
    () =>
      withTempBaseDir((baseDir) =>
        Effect.gen(function* () {
          const vault = yield* VaultService.VaultService;
          const token = "ghp_secret_cli_token_abcdef123456";

          yield* vault.upsertSecret({
            name: VaultSecretName.make("GH_TOKEN"),
            value: token,
            scope: "global",
          });

          const scriptPath = NodePath.join(baseDir, "fake-cli.mjs");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              scriptPath,
              `const sub = process.argv[2];
if (sub === "status") {
  process.stdout.write("out=" + process.env.INJECTED_GH_TOKEN);
  process.stderr.write("err=" + process.env.INLINE_KEY);
} else {
  process.stdout.write("other=" + sub);
}
`,
            ),
          );

          yield* vault.upsertCliProfile({
            name: VaultProfileSlug.make("node-gh"),
            description: "Node CLI Simulator",
            provider: "custom",
            binary: process.execPath,
            scope: "global",
            envMapping: { INJECTED_GH_TOKEN: "GH_TOKEN" },
            inlineSecrets: { INLINE_KEY: "inline_secret_xyz_789012" },
            allowedSubcommands: [scriptPath],
            approvalMode: "ask",
          });

          // Disallowed subcommand rejected.
          const badSub = yield* vault
            .runCli({
              profileName: VaultProfileSlug.make("node-gh"),
              args: ["forbidden-subcommand"],
            })
            .pipe(Effect.result);
          assert.strictEqual(badSub._tag, "Failure");

          // Approval required without grant.
          const noGrant = yield* vault
            .runCli({
              profileName: VaultProfileSlug.make("node-gh"),
              args: [scriptPath, "status"],
            })
            .pipe(Effect.result);
          assert.strictEqual(noGrant._tag, "Failure");

          // Create single-use grant -> executes once, scrubs both stdout & stderr.
          yield* vault.createGrant({
            targetType: "cli_profile",
            targetKey: "node-gh",
            action: "run",
            singleUse: true,
            ttlSeconds: 60,
          });

          const ok = yield* vault.runCli({
            profileName: VaultProfileSlug.make("node-gh"),
            args: [scriptPath, "status"],
          });
          assert.strictEqual(ok.exitCode, 0);
          assert.isFalse(ok.stdout.includes(token));
          assert.isFalse(ok.stderr.includes("inline_secret_xyz_789012"));
          assert.isTrue(ok.stdout.includes("[REDACTED:INJECTED_GH_TOKEN]"));
          assert.isTrue(ok.stderr.includes("[REDACTED:INLINE_KEY]"));

          // Single-use grant is consumed -> second run requires approval again.
          const secondRun = yield* vault
            .runCli({
              profileName: VaultProfileSlug.make("node-gh"),
              args: [scriptPath, "status"],
            })
            .pipe(Effect.result);
          assert.strictEqual(secondRun._tag, "Failure");
        }).pipe(Effect.provide(makeVaultLayer(baseDir))),
      ),
  );

  it.effect(
    "Secret Shield blocks .env, symlinks to .env, custom patterns, and honors grants and mode=off",
    () =>
      withTempBaseDir((baseDir) =>
        Effect.gen(function* () {
          const envFile = NodePath.join(baseDir, ".env");
          const envExample = NodePath.join(baseDir, ".env.example");
          const symlinkFile = NodePath.join(baseDir, "innocent.txt");
          const pemFile = NodePath.join(baseDir, "prod.pem");
          yield* Effect.promise(() => NodeFSP.writeFile(envFile, "SECRET=1\n"));
          yield* Effect.promise(() => NodeFSP.writeFile(envExample, "SECRET=\n"));
          yield* Effect.promise(() => NodeFSP.symlink(envFile, symlinkFile));
          yield* Effect.promise(() => NodeFSP.writeFile(pemFile, "PRIVATE KEY"));

          const vault = yield* VaultService.VaultService;

          const envCheck = yield* vault.checkShieldPath({ targetPath: envFile, operation: "read" });
          assert.isFalse(envCheck.allowed);
          assert.strictEqual(envCheck.matchedRule, ".env");

          const exampleCheck = yield* vault.checkShieldPath({
            targetPath: envExample,
            operation: "read",
          });
          assert.isTrue(exampleCheck.allowed);

          // Symlink pointing to .env MUST be blocked via realpath!
          const symlinkCheck = yield* vault.checkShieldPath({
            targetPath: symlinkFile,
            operation: "read",
          });
          assert.isFalse(symlinkCheck.allowed);
          assert.strictEqual(symlinkCheck.matchedRule, ".env");

          // Vault's own encrypted key file & temp files are always guarded.
          const vaultKeyCheck = yield* vault.checkShieldPath({
            targetPath: NodePath.join(baseDir, "secrets", "vault-master-key.bin"),
            operation: "read",
          });
          assert.isFalse(vaultKeyCheck.allowed);
          assert.strictEqual(vaultKeyCheck.matchedRule, "vault-storage");

          // Checking an unprotected file must NOT consume a single-use grant!
          yield* vault.createGrant({
            targetType: "shield_path",
            targetKey: "*",
            action: "read",
            singleUse: true,
            ttlSeconds: 60,
          });
          const benignCheck = yield* vault.checkShieldPath({
            targetPath: envExample,
            operation: "read",
          });
          assert.isTrue(benignCheck.allowed);
          const envStillGranted = yield* vault.checkShieldPath({
            targetPath: envFile,
            operation: "read",
          });
          assert.isTrue(envStillGranted.allowed);

          // Custom pattern blocks *.pem.
          yield* vault.updateShieldConfig({ protectedPatterns: ["*.pem"] });
          const pemCheck = yield* vault.checkShieldPath({ targetPath: pemFile, operation: "read" });
          assert.isFalse(pemCheck.allowed);

          // Temporary grant allows one-time read on .env.
          yield* vault.createGrant({
            targetType: "shield_path",
            targetKey: envFile,
            action: "read",
            singleUse: true,
            ttlSeconds: 60,
          });
          const grantedCheck = yield* vault.checkShieldPath({
            targetPath: envFile,
            operation: "read",
          });
          assert.isTrue(grantedCheck.allowed);

          // After consuming single-use grant, .env is blocked again.
          const afterGrantCheck = yield* vault.checkShieldPath({
            targetPath: envFile,
            operation: "read",
          });
          assert.isFalse(afterGrantCheck.allowed);

          // Turning Shield off allows everything.
          yield* vault.updateShieldConfig({ mode: "off" });
          const offCheck = yield* vault.checkShieldPath({ targetPath: envFile, operation: "read" });
          assert.isTrue(offCheck.allowed);
        }).pipe(Effect.provide(makeVaultLayer(baseDir))),
      ),
  );

  it.effect(
    "Managed Sudo enforces disabled/locked/destructive/allowlist gates and tamper-evident audit chain detects tampering",
    () =>
      withTempBaseDir((baseDir) =>
        Effect.gen(function* () {
          const vault = yield* VaultService.VaultService;

          // Disabled by default.
          const disabledRes = yield* vault
            .executeSudo({ command: "systemctl", args: ["status", "nginx"] })
            .pipe(Effect.result);
          assert.strictEqual(disabledRes._tag, "Failure");

          // Enable -> locked until password set.
          yield* vault.updateSudoConfig({
            enabled: true,
            sessionTtlSeconds: 600,
            allowedCommands: ["systemctl"],
          });
          const lockedRes = yield* vault
            .executeSudo({ command: "systemctl", args: ["status", "nginx"] })
            .pipe(Effect.result);
          assert.strictEqual(lockedRes._tag, "Failure");

          // Unlock session.
          const unlocked = yield* vault.setSudoPassword({ password: "test-sudo-password" });
          assert.isTrue(unlocked.hasActiveSession);
          assert.isNotNull(unlocked.sessionExpiresAt);

          // Destructive command blocked even when unlocked.
          const destructiveRes = yield* vault
            .executeSudo({ command: "bash", args: ["-c", "id"] })
            .pipe(Effect.result);
          assert.strictEqual(destructiveRes._tag, "Failure");

          // Disallowed command (not in allowlist) blocked.
          const notAllowedRes = yield* vault
            .executeSudo({ command: "apt-get", args: ["update"] })
            .pipe(Effect.result);
          assert.strictEqual(notAllowedRes._tag, "Failure");

          // Lock session again.
          const relocked = yield* vault.setSudoPassword({ password: null });
          assert.isFalse(relocked.hasActiveSession);

          // Verify tamper-evident audit chain detects disk modification!
          const auditBefore = yield* vault.listAudit({ limit: 50 });
          assert.isTrue(auditBefore.chainValid);
          assert.isTrue(auditBefore.totalEntries > 0);

          const secretStore = yield* ServerSecretStore.ServerSecretStore;
          const rawAudit = yield* secretStore.get("vault-audit-v1");
          assert.isTrue(Option.isSome(rawAudit));
          if (Option.isNone(rawAudit)) return;
          const parsed = JSON.parse(new TextDecoder().decode(rawAudit.value)) as {
            entries: Array<{ detail?: string }>;
          };
          parsed.entries[0]!.detail = "TAMPERED_DETAIL";
          yield* secretStore.set(
            "vault-audit-v1",
            new TextEncoder().encode(JSON.stringify(parsed)),
          );

          const auditAfter = yield* vault.listAudit({ limit: 50 });
          assert.isFalse(auditAfter.chainValid);
        }).pipe(Effect.provide(makeVaultLayer(baseDir))),
      ),
  );

  it.effect("SecretResolver resolves vault:// references through built-in local_vault driver", () =>
    withTempBaseDir((baseDir) =>
      Effect.gen(function* () {
        const configLayer = ServerConfig.layerTest(baseDir, baseDir);
        const secretStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(configLayer));
        const settingsLayer = ServerSettings.ServerSettingsService.layerTest();
        const vaultLayer = VaultService.layer.pipe(
          Layer.provideMerge(secretStoreLayer),
          Layer.provideMerge(configLayer),
        );
        const resolverLayer = SecretResolver.layer.pipe(
          Layer.provideMerge(vaultLayer),
          Layer.provideMerge(settingsLayer),
        );
        const fullLayer = resolverLayer.pipe(
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const vault = yield* VaultService.VaultService;
          yield* vault.upsertSecret({
            name: VaultSecretName.make("OPENAI_KEY"),
            value: "sk-local-vault-resolved-123",
            scope: "global",
          });
          yield* vault.upsertSecret({
            name: VaultSecretName.make("OPENAI_KEY"),
            value: "sk-project-vault-resolved-456",
            scope: "project",
            scopeKey: "proj_alpha",
          });

          const resolver = yield* SecretResolverCore.SecretResolver;
          const [resolvedGlobal, resolvedProject, resolvedShorthand] = yield* resolver.read([
            {
              provider: SecretProviderId.make("local_vault"),
              reference: "vault://global/OPENAI_KEY",
            },
            {
              provider: SecretProviderId.make("local_vault"),
              reference: "vault://project/proj_alpha/OPENAI_KEY",
            },
            {
              provider: SecretProviderId.make("local_vault"),
              reference: "vault://OPENAI_KEY",
            },
          ]);
          assert.strictEqual(resolvedGlobal, "sk-local-vault-resolved-123");
          assert.strictEqual(resolvedProject, "sk-project-vault-resolved-456");
          assert.strictEqual(resolvedShorthand, "sk-local-vault-resolved-123");
        }).pipe(Effect.provide(fullLayer));
      }),
    ),
  );

  it.effect("rotates PQC hybrid keys and re-encrypts all vault records cleanly", () =>
    withTempBaseDir((baseDir) =>
      Effect.gen(function* () {
        const vault = yield* VaultService.VaultService;
        const before = yield* vault.getSnapshot();
        assert.strictEqual(before.crypto?.suite, "hybrid-pqc-v2");
        assert.strictEqual(before.crypto?.kemAlgorithm, "x25519+ml-kem-768");
        assert.strictEqual(before.crypto?.signingAlgorithm, "ed25519+ml-dsa-65");

        const created = yield* vault.upsertSecret({
          name: VaultSecretName.make("ROTATE_ME"),
          value: "super-secret-before-rotation",
          scope: "global",
        });

        const rotated = yield* vault.rotateKey({ actor: "user" });
        assert.notStrictEqual(rotated.previousKeyId, rotated.newKeyId);
        assert.strictEqual(rotated.reencryptedCount, 1);
        assert.strictEqual(rotated.suite, "hybrid-pqc-v2");

        const revealed = yield* vault.revealSecret({ id: created.id });
        assert.strictEqual(revealed.value, "super-secret-before-rotation");

        const after = yield* vault.getSnapshot();
        assert.strictEqual(after.crypto?.activeKeyId, rotated.newKeyId);
        assert.strictEqual(after.crypto?.keyringSize, 2);
        assert.strictEqual(after.audit.chainValid, true);
      }).pipe(Effect.provide(makeVaultLayer(baseDir))),
    ),
  );
});

describe("VaultTotp (RFC 6238)", () => {
  it("matches RFC 6238 SHA-1 and SHA-256 test vectors, parses otpauth URIs, and computes -1/0/+1 window", () => {
    const sha1Secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    assert.strictEqual(
      generateTotp(sha1Secret, { nowMs: 59_000, algorithm: "SHA1", digits: 8 }),
      "94287082",
    );
    assert.strictEqual(
      generateTotp("gezd-gnbv gy3t qojq gezd gnbv gy3t qojq", { nowMs: 59_000 }),
      "287082",
    );
    assert.strictEqual(
      generateTotp(sha1Secret, { nowMs: 1_111_111_109_000, algorithm: "SHA1", digits: 6 }),
      "081804",
    );

    const sha256Secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA====";
    assert.strictEqual(
      generateTotp(sha256Secret, { nowMs: 59_000, algorithm: "SHA256", digits: 8 }),
      "46119246",
    );
    assert.strictEqual(
      generateTotp(sha256Secret, { nowMs: 59_000, algorithm: "SHA256", digits: 6 }),
      "119246",
    );

    const uri = `otpauth://totp/Example:alice@example.com?secret=${sha1Secret}&issuer=Example&algorithm=SHA1&digits=6&period=30`;
    const parsed = parseOtpAuthUri(uri);
    assert.strictEqual(parsed.secret, sha1Secret);
    assert.strictEqual(parsed.issuer, "Example");
    assert.strictEqual(parsed.accountName, "alice@example.com");
    assert.strictEqual(generateTotp(uri, { nowMs: 59_000 }), "287082");

    const windowCodes = generateTotpWindow(sha1Secret, 59_000);
    assert.strictEqual(windowCodes.length, 3);
    assert.strictEqual(windowCodes[0], generateTotp(sha1Secret, { nowMs: 29_000 }));
    assert.strictEqual(windowCodes[1], generateTotp(sha1Secret, { nowMs: 59_000 }));
    assert.strictEqual(windowCodes[2], generateTotp(sha1Secret, { nowMs: 89_000 }));

    assert.strictEqual(decodeBase32(sha1Secret).byteLength, 20);
  });
});

describe("VaultScrubber.scrubSensitiveMaterial", () => {
  it("redacts dynamic TOTP codes and PEM PKCS#8 private key blocks", () => {
    const pemBlock = [
      "-----BEGIN PRIVATE KEY-----",
      "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgFakePrivateKeyMaterial==",
      "-----END PRIVATE KEY-----",
    ].join("\n");
    const log = `auth failed with code=287082 and key=\n${pemBlock}\nand header -----BEGIN PRIVATE KEY-----`;
    const result = scrubSensitiveMaterial(log, ["287082"]);
    assert.isFalse(result.text.includes("287082"));
    assert.isFalse(result.text.includes("BEGIN PRIVATE KEY"));
    assert.isFalse(result.text.includes("FakePrivateKeyMaterial"));
    assert.isTrue(result.text.includes("[REDACTED:PRIVATE_KEY]"));
    assert.isTrue(result.text.includes("[REDACTED:SENSITIVE]"));
    assert.isTrue(result.redactedCount >= 3);
  });
});

describe("VaultService Layer 2 webauth storage, crypto, scrubbing, and SSO resolution", () => {
  it.effect(
    "persists Layer 2 records in rollback-safe vault-webauth-v1, validates HTTPS origins, and enforces scrubbing boundaries",
    () =>
      withTempBaseDir((baseDir) =>
        Effect.gen(function* () {
          const vault = yield* VaultService.VaultService;
          const secretStore = yield* ServerSecretStore.ServerSecretStore;

          // Reject invalid HTTP or path origins on CLI profile SSO config.
          const badProfileOrigin = yield* vault
            .upsertCliProfile({
              name: VaultProfileSlug.make("aws-bad"),
              provider: "aws",
              binary: "aws",
              scope: "global",
              sso: {
                authMode: "sso_device_flow",
                allowedAuthOrigins: ["http://insecure.example.com"],
              },
            })
            .pipe(Effect.result);
          assert.strictEqual(badProfileOrigin._tag, "Failure");
          if (badProfileOrigin._tag === "Failure") {
            assert.strictEqual(badProfileOrigin.failure._tag, "VaultOperationError");
            assert.strictEqual(badProfileOrigin.failure.code, "origin_not_allowed");
          }

          const profile = yield* vault.upsertCliProfile({
            name: VaultProfileSlug.make("aws-sso"),
            provider: "aws",
            binary: "aws",
            scope: "global",
            allowedSubcommands: ["sso", "sts"],
            approvalMode: "ask",
            sso: {
              authMode: "sso_device_flow",
              loginArgs: ["sso", "login", "--no-browser"],
              allowedAuthOrigins: ["https://Example.AWSApps.com:443"],
              idpAdapter: "aws_sso",
            },
          });
          assert.deepStrictEqual(profile.sso?.allowedAuthOrigins, ["https://example.awsapps.com"]);

          // Reject invalid origins on web credential upsert.
          for (const badOrigin of [
            "http://example.com",
            "https://example.com/login",
            "https://example.com/",
            "https://example.com?x=1",
            "https://example.com#frag",
          ]) {
            const badRes = yield* vault
              .upsertWebCredential({
                profileId: profile.id,
                username: "alice@example.com",
                password: "web-password-secret-xyz",
                allowedAuthOrigins: [badOrigin],
              })
              .pipe(Effect.result);
            assert.strictEqual(badRes._tag, "Failure");
            if (badRes._tag === "Failure") {
              assert.strictEqual(badRes.failure.code, "origin_not_allowed");
            }
          }

          const totpSecret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
          const webPassword = "super-secret-idp-password-999";
          const fakePkcs8B64 =
            "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgFakeP256PrivateKeyBytes1234567890==";

          const credMeta = yield* vault.upsertWebCredential({
            profileId: profile.id,
            username: "alice@example.com",
            password: webPassword,
            totpSecret,
            allowedAuthOrigins: ["https://signin.aws.amazon.com"],
          });
          assert.strictEqual(credMeta.hasPassword, true);
          assert.strictEqual(credMeta.hasTotp, true);

          const passkeyMeta = yield* vault.saveRegisteredPasskeyInternal({
            profileId: profile.id,
            rpId: "signin.aws.amazon.com",
            rpName: "AWS Sign-In",
            credentialIdB64Url: "cred_id_b64url_123",
            userHandleB64Url: "user_handle_b64url_456",
            label: "AWS Passkey",
            privateKeyPkcs8B64: fakePkcs8B64,
            signCounter: 0,
            enrollmentSource: "idp_ceremony",
          });
          assert.strictEqual(passkeyMeta.signCounter, 0);
          assert.isNull(passkeyMeta.revokedAt);

          // Rollback safety: vault-state-v1 remains v:1 without Layer 2 collections; vault-webauth-v1 holds them.
          const rawState = yield* secretStore.get("vault-state-v1");
          const rawWebAuth = yield* secretStore.get("vault-webauth-v1");
          assert.isTrue(Option.isSome(rawState));
          assert.isTrue(Option.isSome(rawWebAuth));
          if (Option.isSome(rawState)) {
            const parsedState = JSON.parse(new TextDecoder().decode(rawState.value)) as Record<
              string,
              unknown
            >;
            assert.strictEqual(parsedState.v, 1);
            assert.isUndefined(parsedState.webCredentials);
            assert.isUndefined(parsedState.passkeys);
          }

          // Snapshot includes webCredentials, passkeys, and CLI profile flags.
          const snapshot = yield* vault.getSnapshot();
          assert.strictEqual(snapshot.webCredentials?.length, 1);
          assert.strictEqual(snapshot.passkeys?.length, 1);
          const snapProfile = snapshot.cliProfiles.find((p) => p.id === profile.id);
          assert.strictEqual(snapProfile?.hasWebCredential, true);
          assert.strictEqual(snapProfile?.passkeyCount, 1);

          // Scrubber includes static password & static TOTP secret, but excludes rotating 6-digit TOTP code & raw PKCS#8 key.
          const activeTotpCode = generateTotp(totpSecret);
          const scrubbed = yield* vault.scrubText(
            `pw=${webPassword} totpSecret=${totpSecret} totpCode=${activeTotpCode} pk=${fakePkcs8B64}`,
          );
          assert.isFalse(scrubbed.text.includes(webPassword));
          assert.isFalse(scrubbed.text.includes(totpSecret));
          assert.isTrue(scrubbed.text.includes(`totpCode=${activeTotpCode}`));
          assert.isTrue(scrubbed.text.includes(`pk=${fakePkcs8B64}`));

          // Monotonic signCounter enforcement.
          yield* vault.updatePasskeySignCounterInternal({ id: passkeyMeta.id, signCounter: 3 });
          const nonIncreasing = yield* vault
            .updatePasskeySignCounterInternal({ id: passkeyMeta.id, signCounter: 3 })
            .pipe(Effect.result);
          assert.strictEqual(nonIncreasing._tag, "Failure");
          const decreasing = yield* vault
            .updatePasskeySignCounterInternal({ id: passkeyMeta.id, signCounter: 2 })
            .pipe(Effect.result);
          assert.strictEqual(decreasing._tag, "Failure");

          // Internal material resolution returns decrypted password, TOTP secret, and active passkeys.
          const material = yield* vault.resolveWebAuthMaterialInternal(profile.id);
          assert.strictEqual(material.webCredential?.password, webPassword);
          assert.strictEqual(material.webCredential?.totpSecret, totpSecret);
          assert.strictEqual(material.passkeys.length, 1);
          assert.strictEqual(material.passkeys[0]?.privateKeyPkcs8B64, fakePkcs8B64);
          assert.strictEqual(material.passkeys[0]?.signCounter, 3);

          // resolveCliProfileForSso enforces allowedSubcommands and approvalMode=ask pre-spawn.
          const deniedSub = yield* vault
            .resolveCliProfileForSso({ profileId: profile.id, args: ["s3", "ls"] })
            .pipe(Effect.result);
          assert.strictEqual(deniedSub._tag, "Failure");

          const deniedGrant = yield* vault
            .resolveCliProfileForSso({ profileId: profile.id, args: ["sso", "login"] })
            .pipe(Effect.result);
          assert.strictEqual(deniedGrant._tag, "Failure");
          if (deniedGrant._tag === "Failure") {
            assert.strictEqual(deniedGrant.failure.code, "approval_required");
          }

          yield* vault.createGrant({
            targetType: "cli_profile",
            targetKey: profile.name,
            action: "run",
            singleUse: true,
            ttlSeconds: 60,
          });
          const resolvedSso = yield* vault.resolveCliProfileForSso({
            profileId: profile.id,
            args: ["sso", "login"],
          });
          assert.strictEqual(resolvedSso.hasWebCredential, true);
          assert.strictEqual(resolvedSso.hasActivePasskey, true);
          assert.deepStrictEqual(resolvedSso.allowedAuthOrigins, [
            "https://example.awsapps.com",
            "https://signin.aws.amazon.com",
          ]);

          // Revoke passkey excludes it from active resolution and decrements passkeyCount.
          const revoked = yield* vault.revokePasskey({ id: passkeyMeta.id });
          assert.isNotNull(revoked.revokedAt);
          const materialAfterRevoke = yield* vault.resolveWebAuthMaterialInternal(profile.id);
          assert.strictEqual(materialAfterRevoke.passkeys.length, 0);
          const snapAfterRevoke = yield* vault.getSnapshot();
          assert.strictEqual(
            snapAfterRevoke.cliProfiles.find((p) => p.id === profile.id)?.passkeyCount,
            0,
          );

          // Delete passkey & web credential + recordSsoAuditInternal.
          yield* vault.deletePasskey({ id: passkeyMeta.id });
          yield* vault.deleteWebCredential({ profileId: profile.id });
          yield* vault.recordSsoAuditInternal({
            actor: "user",
            action: "sso.challenge_start",
            targetName: profile.name,
            scope: "global",
            outcome: "allowed",
          });

          const audit = yield* vault.listAudit({ limit: 50 });
          assert.isTrue(audit.chainValid);
          assert.isTrue(audit.entries.some((e) => e.action === "web_credential.upsert"));
          assert.isTrue(audit.entries.some((e) => e.action === "passkey.register_complete"));
          assert.isTrue(audit.entries.some((e) => e.action === "passkey.use"));
          assert.isTrue(audit.entries.some((e) => e.action === "passkey.revoke"));
          assert.isTrue(audit.entries.some((e) => e.action === "passkey.delete"));
          assert.isTrue(audit.entries.some((e) => e.action === "web_credential.delete"));
          assert.isTrue(audit.entries.some((e) => e.action === "sso.challenge_start"));
        }).pipe(Effect.provide(makeVaultLayer(baseDir))),
      ),
  );

  it.effect(
    "rotateKey atomically re-encrypts both vault-state-v1 and vault-webauth-v1 and rolls back vault-state-v1 on second-blob write failure",
    () =>
      withTempBaseDir((baseDir) =>
        Effect.gen(function* () {
          let failWebAuthWrite = false;
          const configLayer = ServerConfig.layerTest(baseDir, baseDir);
          const baseStoreLayer = ServerSecretStore.layer.pipe(Layer.provide(configLayer));
          const wrappedStoreLayer = Layer.effect(
            ServerSecretStore.ServerSecretStore,
            Effect.gen(function* () {
              const inner = yield* ServerSecretStore.ServerSecretStore;
              return ServerSecretStore.ServerSecretStore.of({
                ...inner,
                set: (name, value) =>
                  failWebAuthWrite && name === "vault-webauth-v1"
                    ? Effect.fail(
                        new ServerSecretStore.SecretStorePersistError({
                          resource: name,
                          cause: new Error("simulated disk failure"),
                        }),
                      )
                    : inner.set(name, value),
              });
            }),
          ).pipe(Layer.provide(baseStoreLayer));

          const fullLayer = VaultService.layer.pipe(
            Layer.provideMerge(wrappedStoreLayer),
            Layer.provideMerge(configLayer),
            Layer.provideMerge(NodeCrypto.layer),
            Layer.provideMerge(NodeServices.layer),
          );

          yield* Effect.gen(function* () {
            const vault = yield* VaultService.VaultService;
            const secretStore = yield* ServerSecretStore.ServerSecretStore;

            const sec = yield* vault.upsertSecret({
              name: VaultSecretName.make("DUAL_ROTATE_SECRET"),
              value: "secret-before-dual-rotate",
              scope: "global",
            });
            const prof = yield* vault.upsertCliProfile({
              name: VaultProfileSlug.make("gh-sso"),
              provider: "gh",
              binary: "gh",
              scope: "global",
            });
            yield* vault.upsertWebCredential({
              profileId: prof.id,
              username: "dev@example.com",
              password: "gh-password-12345",
              totpSecret: "JBSWY3DPEHPK3PXP",
              allowedAuthOrigins: ["https://github.com"],
            });
            yield* vault.saveRegisteredPasskeyInternal({
              profileId: prof.id,
              rpId: "github.com",
              credentialIdB64Url: "gh_cred_1",
              privateKeyPkcs8B64: "fake-pkcs8-key-for-rotation-test",
              signCounter: 1,
              enrollmentSource: "test_fixture",
            });

            // 1. Successful dual-blob rotation re-encrypts 1 secret + 2 web credential envelopes + 1 passkey = 4 records.
            const rotated = yield* vault.rotateKey({ actor: "user" });
            assert.strictEqual(rotated.reencryptedCount, 4);
            assert.strictEqual(
              (yield* vault.revealSecret({ id: sec.id })).value,
              "secret-before-dual-rotate",
            );
            const matAfter = yield* vault.resolveWebAuthMaterialInternal(prof.id);
            assert.strictEqual(matAfter.webCredential?.password, "gh-password-12345");
            assert.strictEqual(matAfter.webCredential?.totpSecret, "JBSWY3DPEHPK3PXP");
            assert.strictEqual(
              matAfter.passkeys[0]?.privateKeyPkcs8B64,
              "fake-pkcs8-key-for-rotation-test",
            );

            // 2. Simulated failure writing vault-webauth-v1 restores previous vault-state-v1 bytes.
            const stateBeforeFail = yield* secretStore.get("vault-state-v1");
            assert.isTrue(Option.isSome(stateBeforeFail));
            failWebAuthWrite = true;
            const failedRotate = yield* vault.rotateKey({ actor: "user" }).pipe(Effect.result);
            failWebAuthWrite = false;
            assert.strictEqual(failedRotate._tag, "Failure");

            const stateAfterFail = yield* secretStore.get("vault-state-v1");
            assert.isTrue(Option.isSome(stateAfterFail));
            if (Option.isSome(stateBeforeFail) && Option.isSome(stateAfterFail)) {
              assert.deepStrictEqual(stateAfterFail.value, stateBeforeFail.value);
            }
            assert.strictEqual(
              (yield* vault.revealSecret({ id: sec.id })).value,
              "secret-before-dual-rotate",
            );
          }).pipe(Effect.provide(fullLayer));
        }),
      ),
  );
});
