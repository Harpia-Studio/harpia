import { VaultProfileSlug, VaultScope, VaultSecretName } from "@harpia/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as VaultService from "../vault/VaultService.ts";
import { baseDirFlag, resolveCliAuthConfig } from "./config.ts";

const projectFlag = Flag.String("project").pipe(
  Flag.withDescription("Project ID for scoped secret resolution."),
  Flag.optional,
);
const folderFlag = Flag.String("folder").pipe(
  Flag.withDescription("Folder path for scoped secret resolution."),
  Flag.optional,
);
const scopeFlag = Flag.String("scope").pipe(
  Flag.withDefault("global"),
  Flag.withDescription("Scope: global, project, or folder."),
);
const scopeKeyFlag = Flag.String("scope-key").pipe(
  Flag.withDescription("Project ID or folder path for non-global scope."),
  Flag.optional,
);
const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Print machine-readable JSON output."),
);

const VaultStatusJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    keyBackend: Schema.String,
    secretsCount: Schema.Number,
    apiKeysCount: Schema.Number,
    cliProfilesCount: Schema.Number,
    shieldMode: Schema.String,
    envSanitizationTier: Schema.String,
    sudoEnabled: Schema.Boolean,
    sudoSessionActive: Schema.Boolean,
    activeGrants: Schema.Number,
    auditEntries: Schema.Number,
    auditChainValid: Schema.Boolean,
  }),
);
const encodeVaultStatusJson = Schema.encodeEffect(VaultStatusJsonSchema);
const decodeVaultScope = Schema.decodeUnknownEffect(VaultScope);
const decodeVaultSecretName = Schema.decodeEffect(VaultSecretName);
const decodeVaultProfileSlug = Schema.decodeEffect(VaultProfileSlug);
const VaultHttpMethodSchema = Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
const decodeVaultHttpMethod = Schema.decodeUnknownEffect(VaultHttpMethodSchema);

const toStringArgs = (args: ReadonlyArray<unknown>): ReadonlyArray<string> =>
  args.map((arg) => String(arg));

const withVault = Effect.fn("VaultCli.withVault")(function* <A, E, R>(
  baseDir: Option.Option<string>,
  effect: Effect.Effect<A, E, R | VaultService.VaultService>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig({ baseDir }, logLevel);
  const configLayer = Layer.succeed(ServerConfig.ServerConfig, config);
  const vaultLayer = VaultService.layer.pipe(
    Layer.provide(ServerSecretStore.layer.pipe(Layer.provide(configLayer))),
  );
  return yield* effect.pipe(Effect.provide(vaultLayer));
});

const vaultStatusCommand = Command.make("status", {
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Show local Harpia Vault status, counts, and audit chain validity."),
  Command.withHandler(({ baseDir, json }) =>
    withVault(
      baseDir,
      Effect.gen(function* () {
        const vault = yield* VaultService.VaultService;
        const snapshot = yield* vault.getSnapshot();
        if (json) {
          const out = yield* encodeVaultStatusJson({
            keyBackend: snapshot.keyBackend,
            secretsCount: snapshot.secrets.length,
            apiKeysCount: snapshot.apiKeys.length,
            cliProfilesCount: snapshot.cliProfiles.length,
            shieldMode: snapshot.shield.mode,
            envSanitizationTier: snapshot.shield.envSanitizationTier,
            sudoEnabled: snapshot.sudo.enabled,
            sudoSessionActive: snapshot.sudo.hasActiveSession,
            activeGrants: snapshot.grants.length,
            auditEntries: snapshot.audit.totalEntries,
            auditChainValid: snapshot.audit.chainValid,
          }).pipe(Effect.orDie);
          yield* Console.log(out);
          return;
        }
        yield* Console.log(`Key backend:    ${snapshot.keyBackend}`);
        if (snapshot.crypto) {
          yield* Console.log(
            `Crypto suite:   ${snapshot.crypto.suite} (${snapshot.crypto.kemAlgorithm} / ${snapshot.crypto.signingAlgorithm})`,
          );
          yield* Console.log(
            `Active key:     ${snapshot.crypto.activeKeyId} (keyring=${snapshot.crypto.keyringSize})`,
          );
        }
        yield* Console.log(`Env secrets:    ${snapshot.secrets.length}`);
        yield* Console.log(`API keys:       ${snapshot.apiKeys.length}`);
        yield* Console.log(`CLI profiles:   ${snapshot.cliProfiles.length}`);
        yield* Console.log(
          `Secret Shield:  ${snapshot.shield.mode} (env=${snapshot.shield.envSanitizationTier})`,
        );
        yield* Console.log(
          `Managed Sudo:   ${snapshot.sudo.enabled ? (snapshot.sudo.hasActiveSession ? "enabled (unlocked)" : "enabled (locked)") : "disabled"}`,
        );
        yield* Console.log(
          `Audit chain:    ${snapshot.audit.totalEntries} entries (${snapshot.audit.chainValid ? "valid" : "TAMPERED"})`,
        );
      }),
    ),
  ),
);

const vaultAuditCommand = Command.make("audit", {
  baseDir: baseDirFlag,
  limit: Flag.Int("limit").pipe(Flag.withDefault(25)),
}).pipe(
  Command.withDescription("Show recent tamper-evident Harpia Vault audit log entries."),
  Command.withHandler(({ baseDir, limit }) =>
    withVault(
      baseDir,
      Effect.gen(function* () {
        const vault = yield* VaultService.VaultService;
        const result = yield* vault.listAudit({ limit });
        yield* Console.log(
          `Audit log: ${result.totalEntries} total entries | chain=${result.chainValid ? "VALID" : "INVALID"}`,
        );
        for (const entry of result.entries) {
          yield* Console.log(
            `${entry.timestamp} [${entry.outcome}] (${entry.actor}) ${entry.action} ${entry.targetType}:${entry.targetName}${entry.detail ? `: ${entry.detail}` : ""}`,
          );
        }
      }),
    ),
  ),
);

const vaultRotateKeyCommand = Command.make("rotate-key", {
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Rotate the active Post-Quantum Hybrid keypair and re-encrypt all Vault records.",
  ),
  Command.withHandler(({ baseDir }) =>
    withVault(
      baseDir,
      Effect.gen(function* () {
        const vault = yield* VaultService.VaultService;
        const result = yield* vault.rotateKey({ actor: "cli" });
        yield* Console.log(`Rotated key:    ${result.previousKeyId} -> ${result.newKeyId}`);
        yield* Console.log(`Crypto suite:   ${result.suite}`);
        yield* Console.log(`Re-encrypted:   ${result.reencryptedCount} record(s)`);
        yield* Console.log(`Rotated at:     ${result.rotatedAt}`);
      }),
    ),
  ),
);

const vaultShieldCheckCommand = Command.make("shield-check", {
  baseDir: baseDirFlag,
  targetPath: Argument.String("path"),
  operation: Flag.String("operation").pipe(Flag.withDefault("read")),
}).pipe(
  Command.withDescription("Check whether Secret Shield allows an operation on a file path."),
  Command.withHandler(({ baseDir, targetPath, operation }) =>
    withVault(
      baseDir,
      Effect.gen(function* () {
        const vault = yield* VaultService.VaultService;
        const op =
          operation === "write" ||
          operation === "copy" ||
          operation === "move" ||
          operation === "delete"
            ? operation
            : "read";
        const result = yield* vault.checkShieldPath(
          { targetPath, operation: op },
          { actor: "cli" },
        );
        yield* Console.log(
          result.allowed
            ? `ALLOWED (${result.mode}): ${targetPath}`
            : `BLOCKED (${result.mode}, rule=${result.matchedRule}): ${result.reason}`,
        );
        if (!result.allowed) {
          process.exitCode = 2;
        }
      }),
    ),
  ),
);

export const vaultCommand = Command.make("vault").pipe(
  Command.withDescription("Inspect Harpia Vault status, audit log, and Secret Shield."),
  Command.withSubcommands([
    vaultStatusCommand,
    vaultAuditCommand,
    vaultRotateKeyCommand,
    vaultShieldCheckCommand,
  ]),
);

const secretsListCommand = Command.make("list", {
  baseDir: baseDirFlag,
  project: projectFlag,
  folder: folderFlag,
}).pipe(
  Command.withDescription("List available env secret names in scope (never prints values)."),
  Command.withHandler(({ baseDir, project, folder }) =>
    withVault(
      baseDir,
      Effect.gen(function* () {
        const vault = yield* VaultService.VaultService;
        const status = yield* vault.getMcpStatus({
          projectId: Option.getOrUndefined(project),
          folderPath: Option.getOrUndefined(folder) ?? process.cwd(),
        });
        if (status.envSecrets.length === 0) {
          yield* Console.log("No vault secrets configured for this scope.");
          return;
        }
        for (const secret of status.envSecrets) {
          yield* Console.log(
            `${secret.name}\t${secret.scope}${secret.scopeKey ? `:${secret.scopeKey}` : ""}\t${secret.maskedPreview}\t(${secret.approvalMode})`,
          );
        }
      }),
    ),
  ),
);

const secretsSetCommand = Command.make("set", {
  baseDir: baseDirFlag,
  scope: scopeFlag,
  scopeKey: scopeKeyFlag,
  name: Argument.String("name"),
  value: Argument.String("value"),
}).pipe(
  Command.withDescription("Save an encrypted environment variable in Harpia Vault."),
  Command.withHandler(({ baseDir, scope, scopeKey, name, value }) =>
    withVault(
      baseDir,
      Effect.gen(function* () {
        const parsedScope = yield* decodeVaultScope(scope);
        const parsedName = yield* decodeVaultSecretName(name);
        const vault = yield* VaultService.VaultService;
        const saved = yield* vault.upsertSecret(
          {
            name: parsedName,
            value,
            scope: parsedScope,
            scopeKey: Option.getOrUndefined(scopeKey) ?? null,
          },
          { actor: "cli" },
        );
        yield* Console.log(`Saved ${saved.name} (${saved.scope}) [${saved.maskedPreview}]`);
      }),
    ),
  ),
);

const secretsImportCommand = Command.make("import", {
  baseDir: baseDirFlag,
  scope: scopeFlag,
  scopeKey: scopeKeyFlag,
  filePath: Argument.String("file"),
}).pipe(
  Command.withDescription("Bulk-import a .env file into Harpia Vault."),
  Command.withHandler(({ baseDir, scope, scopeKey, filePath }) =>
    withVault(
      baseDir,
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const content = yield* fileSystem.readFileString(filePath);
        const parsedScope = yield* decodeVaultScope(scope);
        const vault = yield* VaultService.VaultService;
        const result = yield* vault.importDotEnv(
          {
            scope: parsedScope,
            scopeKey: Option.getOrUndefined(scopeKey) ?? null,
            content,
            overwrite: true,
          },
          { actor: "cli" },
        );
        yield* Console.log(
          `Imported ${result.imported}, updated ${result.updated}, skipped ${result.skipped}.`,
        );
        for (const warning of result.warnings) {
          yield* Console.error(`Warning: ${warning}`);
        }
      }),
    ),
  ),
);

const secretsRunCommand = Command.make("run", {
  baseDir: baseDirFlag,
  project: projectFlag,
  folder: folderFlag,
  command: Argument.String("command"),
  args: Argument.String("args").pipe(Argument.variadic),
}).pipe(
  Command.withDescription("Run a command with scoped vault secrets injected and output scrubbed."),
  Command.withHandler(({ baseDir, project, folder, command, args }) =>
    withVault(
      baseDir,
      Effect.gen(function* () {
        const vault = yield* VaultService.VaultService;
        const cwd = process.cwd();
        const result = yield* vault.runWithSecrets(
          {
            command,
            args: toStringArgs(args),
            cwd,
            ...(Option.isSome(project) ? { projectId: project.value } : {}),
            folderPath: Option.getOrUndefined(folder) ?? cwd,
          },
          { actor: "cli" },
        );
        if (result.stdout.length > 0) process.stdout.write(result.stdout);
        if (result.stderr.length > 0) process.stderr.write(result.stderr);
        process.exitCode = result.exitCode;
      }),
    ),
  ),
);

export const secretsCommand = Command.make("secrets").pipe(
  Command.withDescription("Manage encrypted Harpia Vault secrets and run commands with them."),
  Command.withSubcommands([
    secretsListCommand,
    secretsSetCommand,
    secretsImportCommand,
    secretsRunCommand,
  ]),
);

const cliListCommand = Command.make("list", {
  baseDir: baseDirFlag,
  project: projectFlag,
  folder: folderFlag,
}).pipe(
  Command.withDescription("List configured CLI Vault profiles."),
  Command.withHandler(({ baseDir, project, folder }) =>
    withVault(
      baseDir,
      Effect.gen(function* () {
        const vault = yield* VaultService.VaultService;
        const status = yield* vault.getMcpStatus({
          projectId: Option.getOrUndefined(project),
          folderPath: Option.getOrUndefined(folder) ?? process.cwd(),
        });
        if (status.cliProfiles.length === 0) {
          yield* Console.log("No CLI Vault profiles configured.");
          return;
        }
        for (const profile of status.cliProfiles) {
          yield* Console.log(
            `${profile.name}\t${profile.provider}\t${profile.binary}\t${profile.scope}\t(${profile.approvalMode})`,
          );
        }
      }),
    ),
  ),
);

const cliRunCommand = Command.make("run", {
  baseDir: baseDirFlag,
  project: projectFlag,
  folder: folderFlag,
  profile: Argument.String("profile"),
  args: Argument.String("args").pipe(Argument.variadic),
}).pipe(
  Command.withDescription(
    "Execute a CLI Vault profile with sealed credentials and scrubbed output.",
  ),
  Command.withHandler(({ baseDir, project, folder, profile, args }) =>
    withVault(
      baseDir,
      Effect.gen(function* () {
        const parsedProfile = yield* decodeVaultProfileSlug(profile);
        const vault = yield* VaultService.VaultService;
        const cwd = process.cwd();
        const result = yield* vault.runCli(
          {
            profileName: parsedProfile,
            args: toStringArgs(args),
            cwd,
            ...(Option.isSome(project) ? { projectId: project.value } : {}),
            folderPath: Option.getOrUndefined(folder) ?? cwd,
          },
          { actor: "cli" },
        );
        if (result.stdout.length > 0) process.stdout.write(result.stdout);
        if (result.stderr.length > 0) process.stderr.write(result.stderr);
        process.exitCode = result.exitCode;
      }),
    ),
  ),
);

export const cliVaultCommand = Command.make("cli").pipe(
  Command.withDescription("Run authenticated cloud/SaaS CLIs through Harpia CLI Vault."),
  Command.withSubcommands([cliListCommand, cliRunCommand]),
);

export const httpVaultCommand = Command.make("http", {
  baseDir: baseDirFlag,
  project: projectFlag,
  folder: folderFlag,
  body: Flag.String("body").pipe(Flag.withDescription("Request body string."), Flag.optional),
  header: Flag.String("header").pipe(
    Flag.withDescription("Optional extra header in 'Key: Value' format."),
    Flag.optional,
  ),
  apiKey: Argument.String("api-key"),
  method: Argument.String("method"),
  requestPath: Argument.String("path"),
}).pipe(
  Command.withDescription(
    "Send an HTTP request via the Harpia API Keys Gateway without exposing keys.",
  ),
  Command.withHandler(({ baseDir, project, folder, body, header, apiKey, method, requestPath }) =>
    withVault(
      baseDir,
      Effect.gen(function* () {
        const parsedKey = yield* decodeVaultProfileSlug(apiKey);
        const validMethod = yield* decodeVaultHttpMethod(method.toUpperCase());
        const headers: Record<string, string> = {};
        if (Option.isSome(header)) {
          const colon = header.value.indexOf(":");
          if (colon > 0) {
            headers[header.value.slice(0, colon).trim()] = header.value.slice(colon + 1).trim();
          }
        }
        const vault = yield* VaultService.VaultService;
        const result = yield* vault.executeHttp(
          {
            apiKeyName: parsedKey,
            method: validMethod,
            path: requestPath,
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
            ...(Option.isSome(body) ? { body: body.value } : {}),
            ...(Option.isSome(project) ? { projectId: project.value } : {}),
            folderPath: Option.getOrUndefined(folder) ?? process.cwd(),
          },
          { actor: "cli" },
        );
        yield* Console.log(`HTTP ${result.status} ${result.statusText}`);
        if (result.body.length > 0) {
          yield* Console.log(result.body);
        }
        if (result.status >= 400) {
          process.exitCode = 1;
        }
      }),
    ),
  ),
);

export const sudoVaultCommand = Command.make("sudo", {
  baseDir: baseDirFlag,
  command: Argument.String("command"),
  args: Argument.String("args").pipe(Argument.variadic),
}).pipe(
  Command.withDescription("Execute a non-destructive command through Harpia Managed Sudo."),
  Command.withHandler(({ baseDir, command, args }) =>
    withVault(
      baseDir,
      Effect.gen(function* () {
        const vault = yield* VaultService.VaultService;
        const result = yield* vault.executeSudo(
          { command, args: toStringArgs(args), cwd: process.cwd() },
          { actor: "cli" },
        );
        if (result.stdout.length > 0) process.stdout.write(result.stdout);
        if (result.stderr.length > 0) process.stderr.write(result.stderr);
        process.exitCode = result.exitCode;
      }),
    ),
  ),
);
