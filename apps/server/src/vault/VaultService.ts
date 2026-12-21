// oxlint-disable effecttsgo/node-builtin-import -- Subprocess execution uses spawn(shell:false) with explicit stdin/stdout pipes for scrubbing and sudo stdin delivery.
import * as NodeChildProcess from "node:child_process";
import {
  VaultApiKeyId,
  type VaultApiKeyMetadata,
  type VaultAuditActor,
  type VaultAuditEntry,
  VaultAuditEntryId,
  type VaultAuditOutcome,
  type VaultCheckShieldPathInput,
  type VaultCheckShieldPathResult,
  VaultCliProfileId,
  type VaultCliProfileMetadata,
  VaultCliSsoConfig,
  type VaultCreateGrantInput,
  type VaultDeleteApiKeyInput,
  type VaultDeleteCliProfileInput,
  type VaultDeletePasskeyInput,
  type VaultDeleteSecretInput,
  type VaultDeleteWebCredentialInput,
  type VaultDiscoverLocalClisResult,
  type VaultExecuteHttpInput,
  type VaultExecuteHttpResult,
  type VaultExecuteSudoInput,
  type VaultExecuteSudoResult,
  type VaultGrant,
  VaultGrantId,
  type VaultGrantTargetType,
  type VaultImportDotEnvInput,
  type VaultImportDotEnvResult,
  type VaultListAuditInput,
  type VaultListAuditResult,
  type VaultMasterKeyBackend,
  type VaultMcpStatusResult,
  VaultOperationError,
  VaultPasskeyEnrollmentSource,
  VaultPasskeyId,
  type VaultPasskeyMetadata,
  type VaultPreviewTotpCodeInput,
  type VaultPreviewTotpCodeResult,
  type VaultProfileSlug,
  type VaultRevealSecretInput,
  type VaultRevealSecretResult,
  type VaultRevokeGrantInput,
  type VaultRevokePasskeyInput,
  type VaultRotateKeyResult,
  type VaultRunCliInput,
  type VaultRunCommandResult,
  type VaultRunWithSecretsInput,
  type VaultScope,
  VaultSecretId,
  type VaultSecretMetadata,
  type VaultSetSudoPasswordInput,
  type VaultShieldConfig,
  type VaultSnapshot,
  type VaultSudoConfig,
  type VaultUpdateShieldConfigInput,
  type VaultUpdateSudoConfigInput,
  type VaultUpsertApiKeyInput,
  type VaultUpsertCliProfileInput,
  type VaultUpsertSecretInput,
  type VaultUpsertWebCredentialInput,
  VaultWebCredentialId,
  type VaultWebCredentialMetadata,
} from "@harpia/contracts";
import { stripAgentCliShimDirs, syncVaultCliShims } from "@harpia/provider-core/server/mcpSession";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { KeyringService } from "../security/KeyringService.ts";
import { SealedAuditService } from "../security/SealedAuditService.ts";
import { discoverLocalClis as discoverLocalClisFromHost } from "./VaultLocalCliDiscovery.ts";
import { generateTotp } from "./VaultTotp.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import { parseDotEnv } from "./dotenvParser.ts";
import {
  computeAuditHash,
  maskSecretPreview,
  VaultEncryptedEnvelope,
  zeroize,
} from "./VaultCrypto.ts";
import {
  sanitizeChildEnv,
  scrubText,
  type ScrubResult,
  type ScrubTarget,
} from "./VaultScrubber.ts";
import { DEFAULT_VAULT_SHIELD_CONFIG, evaluateShieldPath } from "./VaultShield.ts";
import { classifySudoCommand } from "./VaultSudoClassifier.ts";

const STATE_STORE_NAME = "vault-state-v1";
const WEBAUTH_STORE_NAME = "vault-webauth-v1";
const AUDIT_STORE_NAME = "vault-audit-v1";
const AUDIT_GENESIS_HASH = "0".repeat(64);
const MAX_AUDIT_ENTRIES = 2000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;

const StoredSecretRecord = Schema.Struct({
  id: VaultSecretId,
  name: Schema.String,
  scope: Schema.Literals(["global", "project", "folder"]),
  scopeKey: Schema.NullOr(Schema.String),
  kind: Schema.Literals(["env", "api_key", "cli_credential", "sudo"]),
  description: Schema.optionalKey(Schema.String),
  maskedPreview: Schema.String,
  approvalMode: Schema.Literals(["auto", "ask"]),
  envelope: VaultEncryptedEnvelope,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
type StoredSecretRecord = typeof StoredSecretRecord.Type;

const StoredApiKeyRecord = Schema.Struct({
  id: VaultApiKeyId,
  name: Schema.String,
  baseUrl: Schema.String,
  allowedHosts: Schema.Array(Schema.String),
  authType: Schema.Literals(["bearer", "header", "basic", "query"]),
  headerName: Schema.optionalKey(Schema.String),
  headerPrefix: Schema.optionalKey(Schema.String),
  queryParam: Schema.optionalKey(Schema.String),
  username: Schema.optionalKey(Schema.String),
  scope: Schema.Literals(["global", "project", "folder"]),
  scopeKey: Schema.NullOr(Schema.String),
  description: Schema.optionalKey(Schema.String),
  maskedPreview: Schema.String,
  approvalMode: Schema.Literals(["auto", "ask"]),
  envelope: VaultEncryptedEnvelope,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
type StoredApiKeyRecord = typeof StoredApiKeyRecord.Type;

const StoredCliProfileRecord = Schema.Struct({
  id: VaultCliProfileId,
  name: Schema.String,
  provider: Schema.Literals([
    "aws",
    "gh",
    "gcloud",
    "sentry",
    "twilio",
    "stripe",
    "eas",
    "vercel",
    "supabase",
    "kubectl",
    "docker",
    "custom",
  ]),
  binary: Schema.String,
  envMapping: Schema.Record(Schema.String, Schema.String),
  inlineEnvelopes: Schema.Record(Schema.String, VaultEncryptedEnvelope),
  allowedSubcommands: Schema.Array(Schema.String),
  extraArgs: Schema.Array(Schema.String),
  sso: Schema.optionalKey(VaultCliSsoConfig),
  scope: Schema.Literals(["global", "project", "folder"]),
  scopeKey: Schema.NullOr(Schema.String),
  description: Schema.optionalKey(Schema.String),
  approvalMode: Schema.Literals(["auto", "ask"]),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
type StoredCliProfileRecord = typeof StoredCliProfileRecord.Type;

const StoredSudoSettings = Schema.Struct({
  enabled: Schema.Boolean,
  sessionTtlSeconds: Schema.Int,
  allowedCommands: Schema.Array(Schema.String),
  requireApprovalForHighRisk: Schema.Boolean,
});
type StoredSudoSettings = typeof StoredSudoSettings.Type;

const StoredGrantRecord = Schema.Struct({
  id: VaultGrantId,
  threadId: Schema.optionalKey(Schema.String),
  targetType: Schema.Literals(["secret", "api_key", "cli_profile", "sudo", "shield_path"]),
  targetKey: Schema.String,
  action: Schema.String,
  singleUse: Schema.Boolean,
  createdAt: Schema.String,
  expiresAt: Schema.String,
  consumedAt: Schema.NullOr(Schema.String),
});
type StoredGrantRecord = typeof StoredGrantRecord.Type;

const StoredVaultState = Schema.Struct({
  v: Schema.Literal(1),
  secrets: Schema.Array(StoredSecretRecord),
  apiKeys: Schema.Array(StoredApiKeyRecord),
  cliProfiles: Schema.Array(StoredCliProfileRecord),
  shield: Schema.Struct({
    mode: Schema.Literals(["off", "soft_scrub", "strict"]),
    envSanitizationTier: Schema.Literals(["off", "standard", "strict"]),
    blockDotEnvReads: Schema.Boolean,
    blockSshKeyReads: Schema.Boolean,
    protectedPatterns: Schema.Array(Schema.String),
  }),
  sudo: StoredSudoSettings,
  grants: Schema.Array(StoredGrantRecord),
});
type StoredVaultState = typeof StoredVaultState.Type;

const StoredAuditEntry = Schema.Struct({
  id: VaultAuditEntryId,
  timestamp: Schema.String,
  actor: Schema.Literals(["user", "agent", "cli", "mcp"]),
  threadId: Schema.optionalKey(Schema.String),
  action: Schema.String,
  targetType: Schema.String,
  targetName: Schema.String,
  scope: Schema.String,
  outcome: Schema.Literals(["allowed", "denied", "approved", "error"]),
  detail: Schema.optionalKey(Schema.String),
  prevHash: Schema.String,
  entryHash: Schema.String,
});

const StoredAuditState = Schema.Struct({
  v: Schema.Literal(1),
  entries: Schema.Array(StoredAuditEntry),
});
type StoredAuditState = typeof StoredAuditState.Type;

const StoredWebCredentialRecord = Schema.Struct({
  id: VaultWebCredentialId,
  profileId: VaultCliProfileId,
  username: Schema.String,
  passwordEnvelope: Schema.NullOr(VaultEncryptedEnvelope),
  totpSecretEnvelope: Schema.NullOr(VaultEncryptedEnvelope),
  allowedAuthOrigins: Schema.Array(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
type StoredWebCredentialRecord = typeof StoredWebCredentialRecord.Type;

const StoredPasskeyRecord = Schema.Struct({
  id: VaultPasskeyId,
  profileId: VaultCliProfileId,
  rpId: Schema.String,
  rpName: Schema.optionalKey(Schema.String),
  credentialIdB64Url: Schema.String,
  userHandleB64Url: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  privateKeyEnvelope: VaultEncryptedEnvelope,
  signCounter: Schema.Int,
  enrollmentSource: VaultPasskeyEnrollmentSource,
  createdAt: Schema.String,
  lastUsedAt: Schema.NullOr(Schema.String),
  revokedAt: Schema.NullOr(Schema.String),
});
type StoredPasskeyRecord = typeof StoredPasskeyRecord.Type;

const StoredWebAuthState = Schema.Struct({
  v: Schema.Literal(1),
  webCredentials: Schema.Array(StoredWebCredentialRecord),
  passkeys: Schema.Array(StoredPasskeyRecord),
});
type StoredWebAuthState = typeof StoredWebAuthState.Type;

const VaultStateJson = Schema.fromJsonString(StoredVaultState);
const encodeVaultState = Schema.encodeEffect(VaultStateJson);
const decodeVaultState = Schema.decodeUnknownEffect(VaultStateJson);

const WebAuthStateJson = Schema.fromJsonString(StoredWebAuthState);
const encodeWebAuthState = Schema.encodeEffect(WebAuthStateJson);
const decodeWebAuthState = Schema.decodeUnknownEffect(WebAuthStateJson);

const AuditStateJson = Schema.fromJsonString(StoredAuditState);
const encodeAuditState = Schema.encodeEffect(AuditStateJson);
const decodeAuditState = Schema.decodeUnknownEffect(AuditStateJson);

const DEFAULT_SUDO_SETTINGS: StoredSudoSettings = {
  enabled: false,
  sessionTtlSeconds: 900,
  allowedCommands: [],
  requireApprovalForHighRisk: true,
};

function defaultState(): StoredVaultState {
  return {
    v: 1,
    secrets: [],
    apiKeys: [],
    cliProfiles: [],
    shield: { ...DEFAULT_VAULT_SHIELD_CONFIG },
    sudo: { ...DEFAULT_SUDO_SETTINGS },
    grants: [],
  };
}

function defaultWebAuthState(): StoredWebAuthState {
  return {
    v: 1,
    webCredentials: [],
    passkeys: [],
  };
}

const isVaultOperationError = Schema.is(VaultOperationError);

function vaultError(code: VaultOperationError["code"], detail: string): VaultOperationError {
  return new VaultOperationError({ code, detail });
}

function canonicalAuditPayload(entry: {
  readonly id: string;
  readonly timestamp: string;
  readonly actor: string;
  readonly threadId?: string | undefined;
  readonly action: string;
  readonly targetType: string;
  readonly targetName: string;
  readonly scope: string;
  readonly outcome: string;
  readonly detail?: string | undefined;
}): string {
  return [
    entry.id,
    entry.timestamp,
    entry.actor,
    entry.threadId ?? "",
    entry.action,
    entry.targetType,
    entry.targetName,
    entry.scope,
    entry.outcome,
    entry.detail ?? "",
  ].join("\u001f");
}

function verifyAuditChain(entries: ReadonlyArray<VaultAuditEntry>): boolean {
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (i > 0 && entry.prevHash !== entries[i - 1]!.entryHash) {
      return false;
    }
    const expected = computeAuditHash(entry.prevHash, canonicalAuditPayload(entry));
    if (entry.entryHash !== expected) {
      return false;
    }
  }
  return true;
}

function normalizeScopeKey(
  scope: VaultScope,
  scopeKey: string | null | undefined,
  pathApi: Path.Path,
): string | null {
  if (scope === "global") return null;
  const trimmed = scopeKey?.trim() ?? "";
  if (trimmed.length === 0) return null;
  return scope === "folder" ? pathApi.resolve(trimmed) : trimmed;
}

function scopeMatchesFolder(entryFolder: string, targetFolder: string): number {
  const normEntry = entryFolder.replaceAll("\\", "/").replace(/\/+$/, "");
  const normTarget = targetFolder.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normEntry === normTarget) return normEntry.length + 1000;
  if (normTarget.startsWith(`${normEntry}/`)) return normEntry.length;
  return -1;
}

function scopeRank(
  entry: { readonly scope: VaultScope; readonly scopeKey: string | null },
  context: { readonly projectId?: string | undefined; readonly folderPath?: string | undefined },
): number {
  if (entry.scope === "global") return 1;
  if (entry.scope === "project") {
    return context.projectId !== undefined && entry.scopeKey === context.projectId ? 2 : -1;
  }
  if (entry.scope === "folder" && entry.scopeKey !== null && context.folderPath !== undefined) {
    const match = scopeMatchesFolder(entry.scopeKey, context.folderPath);
    return match >= 0 ? 10 + match : -1;
  }
  return -1;
}

function parseAndValidateBaseUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("API key baseUrl must use http:// or https://.");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new Error("API key baseUrl must not embed credentials.");
  }
  return url;
}

function validateAndNormalizeHttpsOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username.length > 0 || parsed.password.length > 0) return null;
  if (parsed.pathname !== "/" || parsed.search.length > 0 || parsed.hash.length > 0) return null;
  const afterScheme = trimmed.slice("https://".length);
  if (afterScheme.includes("/") || afterScheme.includes("?") || afterScheme.includes("#")) {
    return null;
  }
  return parsed.origin;
}

const validateHttpsOrigins = Effect.fn("VaultService.validateHttpsOrigins")(function* (
  origins: ReadonlyArray<string>,
) {
  const normalized: Array<string> = [];
  const seen = new Set<string>();
  for (const raw of origins) {
    const origin = validateAndNormalizeHttpsOrigin(raw);
    if (origin === null) {
      return yield* vaultError(
        "origin_not_allowed",
        `Allowed auth origin '${raw}' must be a valid https:// origin without path, query, or hash.`,
      );
    }
    if (!seen.has(origin)) {
      seen.add(origin);
      normalized.push(origin);
    }
  }
  return normalized;
});

function resolveGatewayUrl(
  baseUrlRaw: string,
  allowedHosts: ReadonlyArray<string>,
  requestPath: string,
): URL {
  const baseUrl = parseAndValidateBaseUrl(baseUrlRaw);
  const trimmedPath = requestPath.trim();
  if (trimmedPath.startsWith("//") || trimmedPath.startsWith("\\\\")) {
    throw new Error("Protocol-relative URLs are not allowed.");
  }
  let targetUrl: URL;
  if (/^https?:\/\//i.test(trimmedPath)) {
    targetUrl = new URL(trimmedPath);
  } else {
    const normalizedBase = baseUrl.toString().endsWith("/")
      ? baseUrl.toString()
      : `${baseUrl.toString()}/`;
    const relative = trimmedPath.startsWith("/") ? trimmedPath.slice(1) : trimmedPath;
    targetUrl = new URL(relative, normalizedBase);
  }
  if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
    throw new Error("Only http:// and https:// requests are allowed.");
  }
  if (targetUrl.username.length > 0 || targetUrl.password.length > 0) {
    throw new Error("Request URL must not embed credentials.");
  }
  const effectiveAllowed =
    allowedHosts.length > 0
      ? allowedHosts.map((h) => h.trim().toLowerCase())
      : [baseUrl.hostname.toLowerCase()];
  const host = targetUrl.hostname.toLowerCase();
  const allowed = effectiveAllowed.some((pattern) =>
    pattern.startsWith("*.")
      ? host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1
      : host === pattern,
  );
  if (!allowed) {
    throw new Error(
      `Host '${targetUrl.hostname}' is not allowed for this API key. Allowed hosts: ${effectiveAllowed.join(", ")}.`,
    );
  }
  return targetUrl;
}

const DISALLOWED_CALLER_HEADERS = new Set([
  "host",
  "proxy-authorization",
  "content-length",
  "transfer-encoding",
  "te",
  "connection",
  "upgrade",
]);

const spawnProcess = Effect.fn("VaultService.spawnProcess")(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env: Record<string, string>;
  readonly timeoutMs: number;
  readonly stdinData?: string | undefined;
}) {
  const child = yield* Effect.sync(() =>
    NodeChildProcess.spawn(input.command, [...input.args], {
      cwd: input.cwd,
      env: input.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    }),
  );

  let timedOut = false;
  const timeoutFiber = yield* Effect.forkChild(
    Effect.sleep(Duration.millis(input.timeoutMs)).pipe(
      Effect.andThen(
        Effect.sync(() => {
          timedOut = true;
          child.kill("SIGTERM");
        }),
      ),
      Effect.andThen(Effect.sleep(Duration.seconds(2))),
      Effect.andThen(
        Effect.sync(() => {
          child.kill("SIGKILL");
        }),
      ),
    ),
  );

  return yield* Effect.callback<
    {
      readonly exitCode: number;
      readonly stdout: string;
      readonly stderr: string;
      readonly timedOut: boolean;
    },
    VaultOperationError
  >((resume) => {
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    let settled = false;

    const finish = (
      result:
        | { readonly ok: true; readonly exitCode: number }
        | { readonly ok: false; readonly error: VaultOperationError },
    ) => {
      if (settled) return;
      settled = true;
      if (!result.ok) {
        resume(Effect.fail(result.error));
        return;
      }
      resume(
        Effect.succeed({
          exitCode: result.exitCode,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          timedOut,
        }),
      );
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - stdoutBytes);
      stdoutChunks.push(slice);
      stdoutBytes += slice.byteLength;
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.byteLength;
    });

    child.on("error", (err) => {
      finish({
        ok: false,
        error: vaultError("execution_failed", `Failed to start '${input.command}': ${err.message}`),
      });
    });

    child.on("close", (code) => {
      finish({ ok: true, exitCode: code ?? (timedOut ? 124 : 1) });
    });

    child.stdin.on("error", () => {
      // Child may exit before consuming stdin (EPIPE); exit code is still captured via 'close'.
    });
    if (input.stdinData !== undefined) {
      child.stdin.write(input.stdinData);
    }
    child.stdin.end();

    return Effect.sync(() => {
      if (!settled) {
        child.kill("SIGTERM");
      }
    });
  }).pipe(Effect.ensuring(Fiber.interrupt(timeoutFiber)));
});

export interface VaultActorContext {
  readonly actor: VaultAuditActor;
  readonly threadId?: string | undefined;
}

export class VaultService extends Context.Service<
  VaultService,
  {
    readonly keyBackend: VaultMasterKeyBackend;
    readonly getSnapshot: () => Effect.Effect<VaultSnapshot, VaultOperationError>;
    readonly getMcpStatus: (context: {
      readonly projectId?: string | undefined;
      readonly folderPath?: string | undefined;
    }) => Effect.Effect<VaultMcpStatusResult, VaultOperationError>;
    readonly upsertSecret: (
      input: VaultUpsertSecretInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultSecretMetadata, VaultOperationError>;
    readonly deleteSecret: (
      input: VaultDeleteSecretInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<{ readonly deleted: boolean }, VaultOperationError>;
    readonly revealSecret: (
      input: VaultRevealSecretInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultRevealSecretResult, VaultOperationError>;
    readonly importDotEnv: (
      input: VaultImportDotEnvInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultImportDotEnvResult, VaultOperationError>;
    readonly upsertApiKey: (
      input: VaultUpsertApiKeyInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultApiKeyMetadata, VaultOperationError>;
    readonly deleteApiKey: (
      input: VaultDeleteApiKeyInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<{ readonly deleted: boolean }, VaultOperationError>;
    readonly executeHttp: (
      input: VaultExecuteHttpInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultExecuteHttpResult, VaultOperationError>;
    readonly upsertCliProfile: (
      input: VaultUpsertCliProfileInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultCliProfileMetadata, VaultOperationError>;
    readonly deleteCliProfile: (
      input: VaultDeleteCliProfileInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<{ readonly deleted: boolean }, VaultOperationError>;
    readonly discoverLocalClis: () => Effect.Effect<
      VaultDiscoverLocalClisResult,
      VaultOperationError
    >;
    readonly previewTotpCode: (
      input: VaultPreviewTotpCodeInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultPreviewTotpCodeResult, VaultOperationError>;
    readonly upsertWebCredential: (
      input: VaultUpsertWebCredentialInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultWebCredentialMetadata, VaultOperationError>;
    readonly deleteWebCredential: (
      input: VaultDeleteWebCredentialInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<void, VaultOperationError>;
    readonly revokePasskey: (
      input: VaultRevokePasskeyInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultPasskeyMetadata, VaultOperationError>;
    readonly deletePasskey: (
      input: VaultDeletePasskeyInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<void, VaultOperationError>;
    readonly resolveCliProfileForSso: (
      input: {
        readonly profileId?: VaultCliProfileId | undefined;
        readonly profileName?: VaultProfileSlug | undefined;
        readonly projectId?: string | undefined;
        readonly folderPath?: string | undefined;
        readonly cwd?: string | undefined;
        readonly args?: ReadonlyArray<string> | undefined;
      },
      actor?: VaultActorContext,
    ) => Effect.Effect<
      {
        readonly profile: VaultCliProfileMetadata;
        readonly childEnv: Record<string, string>;
        readonly scrubTargets: ReadonlyArray<ScrubTarget>;
        readonly hasWebCredential: boolean;
        readonly hasActivePasskey: boolean;
        readonly allowedAuthOrigins: ReadonlyArray<string>;
      },
      VaultOperationError
    >;
    readonly resolveWebAuthMaterialInternal: (profileId: VaultCliProfileId) => Effect.Effect<
      {
        readonly webCredential: {
          readonly id: VaultWebCredentialId;
          readonly username: string;
          readonly password: string | null;
          readonly totpSecret: string | null;
          readonly allowedAuthOrigins: ReadonlyArray<string>;
        } | null;
        readonly passkeys: ReadonlyArray<{
          readonly id: VaultPasskeyId;
          readonly rpId: string;
          readonly rpName?: string;
          readonly credentialIdB64Url: string;
          readonly userHandleB64Url?: string;
          readonly privateKeyPkcs8B64: string;
          readonly signCounter: number;
        }>;
      },
      VaultOperationError
    >;
    readonly saveRegisteredPasskeyInternal: (
      input: {
        readonly profileId: VaultCliProfileId;
        readonly rpId: string;
        readonly rpName?: string | undefined;
        readonly credentialIdB64Url: string;
        readonly userHandleB64Url?: string | undefined;
        readonly label?: string | undefined;
        readonly privateKeyPkcs8B64: string;
        readonly signCounter: number;
        readonly enrollmentSource: VaultPasskeyEnrollmentSource;
      },
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultPasskeyMetadata, VaultOperationError>;
    readonly updatePasskeySignCounterInternal: (
      input: {
        readonly id: VaultPasskeyId;
        readonly signCounter: number;
      },
      actor?: VaultActorContext,
    ) => Effect.Effect<void, VaultOperationError>;
    readonly recordSsoAuditInternal: (entry: {
      readonly actor: VaultAuditActor;
      readonly threadId?: string | undefined;
      readonly action: string;
      readonly targetName: string;
      readonly scope: string;
      readonly outcome: VaultAuditOutcome;
      readonly detail?: string | undefined;
    }) => Effect.Effect<void>;
    readonly runCli: (
      input: VaultRunCliInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultRunCommandResult, VaultOperationError>;
    readonly runWithSecrets: (
      input: VaultRunWithSecretsInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultRunCommandResult, VaultOperationError>;
    readonly updateShieldConfig: (
      input: VaultUpdateShieldConfigInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultShieldConfig, VaultOperationError>;
    readonly checkShieldPath: (
      input: VaultCheckShieldPathInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultCheckShieldPathResult, VaultOperationError>;
    readonly updateSudoConfig: (
      input: VaultUpdateSudoConfigInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultSudoConfig, VaultOperationError>;
    readonly setSudoPassword: (
      input: VaultSetSudoPasswordInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultSudoConfig, VaultOperationError>;
    readonly executeSudo: (
      input: VaultExecuteSudoInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultExecuteSudoResult, VaultOperationError>;
    readonly createGrant: (
      input: VaultCreateGrantInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultGrant, VaultOperationError>;
    readonly revokeGrant: (
      input: VaultRevokeGrantInput,
      actor?: VaultActorContext,
    ) => Effect.Effect<{ readonly revoked: boolean }, VaultOperationError>;
    readonly listAudit: (
      input: VaultListAuditInput,
    ) => Effect.Effect<VaultListAuditResult, VaultOperationError>;
    readonly rotateKey: (
      actor?: VaultActorContext,
    ) => Effect.Effect<VaultRotateKeyResult, VaultOperationError>;
    /** Resolves a `vault://<name>` or `vault://<scope>/<name>` reference for SecretResolver. */
    readonly resolveReference: (reference: string) => Effect.Effect<string | undefined>;
    /** Returns cached decrypted scrub targets for all stored vault secrets, API keys, and CLI credentials. */
    readonly getScrubTargets: () => Effect.Effect<ReadonlyArray<ScrubTarget>, VaultOperationError>;
    /** Scrubs text against all cached vault secret targets (raw, URL-encoded, base64, JSON-escaped). */
    readonly scrubText: (text: string) => Effect.Effect<ScrubResult, VaultOperationError>;
    /** Registers the agent CLI shim directory and syncs Vault CLI PATH shims for all configured profiles. */
    readonly syncCliShims: (shimDir: string) => Effect.Effect<ReadonlyArray<string>>;
  }
>()("harpia/vault/VaultService") {}

const make = Effect.gen(function* () {
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const taskFolderStore = yield* Effect.serviceOption(TaskFolderStore.TaskFolderStore);
  const ambientHttpClient = yield* Effect.serviceOption(HttpClient.HttpClient);
  const httpClient = Option.isSome(ambientHttpClient)
    ? ambientHttpClient.value
    : yield* Effect.provide(HttpClient.HttpClient, FetchHttpClient.layer);

  const ambientKeyring = yield* Effect.serviceOption(KeyringService);
  const keyring = Option.isSome(ambientKeyring) ? ambientKeyring.value : yield* KeyringService.make;

  const ambientSealedAudit = yield* Effect.serviceOption(SealedAuditService);
  const sealedAudit = Option.isSome(ambientSealedAudit)
    ? ambientSealedAudit.value
    : yield* SealedAuditService.make.pipe(Effect.provideService(KeyringService, keyring));

  const keyBackend = keyring.keyBackend;

  const lock = yield* Semaphore.make(1);

  // Cached decrypted scrub targets, invalidated whenever vault state is written.
  let cachedScrubTargets: ReadonlyArray<ScrubTarget> | null = null;
  let registeredShimDir: string | null = null;

  const stripVaultShimsFromEnv = (env: Record<string, string>): Record<string, string> => {
    const isWindows = path.sep === "\\";
    const next = stripAgentCliShimDirs(
      env,
      registeredShimDir ?? undefined,
      isWindows ? "win32" : "linux",
    );
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(next)) {
      if (value !== undefined) clean[key] = value;
    }
    return clean;
  };

  const syncCliShimsBestEffort = (
    cliProfiles: ReadonlyArray<StoredCliProfileRecord>,
  ): ReadonlyArray<string> => {
    if (registeredShimDir === null) return [];
    try {
      return syncVaultCliShims({
        shimDir: registeredShimDir,
        binaries: cliProfiles.map((entry) => entry.binary),
      });
    } catch {
      return [];
    }
  };

  // Ephemeral in-memory encrypted sudo session password (never persisted to disk).
  let sudoSession: {
    readonly envelope: VaultEncryptedEnvelope;
    readonly expiresAtMs: number;
  } | null = null;

  const activeSudoSession = Effect.fn("VaultService.activeSudoSession")(function* () {
    if (sudoSession === null) return null;
    const nowMs = yield* Clock.currentTimeMillis;
    if (nowMs >= sudoSession.expiresAtMs) {
      sudoSession = null;
      return null;
    }
    return sudoSession;
  });

  const formatIsoFromMs = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

  const nowIso = Effect.fn("VaultService.nowIso")(function* () {
    const ms = yield* Clock.currentTimeMillis;
    return formatIsoFromMs(ms);
  });

  const newId = (prefix: string) =>
    random.uuidV4().pipe(
      Effect.map((uuid) => `${prefix}_${uuid.replaceAll("-", "")}`),
      Effect.orDie,
    );

  const readStateUnlocked = Effect.fn("VaultService.readState")(function* () {
    const raw = yield* secretStore
      .get(STATE_STORE_NAME)
      .pipe(
        Effect.mapError((cause) =>
          vaultError("crypto_error", `Failed reading vault state: ${cause.message}`),
        ),
      );
    if (Option.isNone(raw)) return defaultState();
    const text = new TextDecoder().decode(raw.value);
    return yield* decodeVaultState(text).pipe(
      Effect.mapError((cause) =>
        vaultError("crypto_error", `Corrupted vault state: ${String(cause)}`),
      ),
    );
  });

  const writeStateUnlocked = Effect.fn("VaultService.writeState")(function* (
    state: StoredVaultState,
  ) {
    const encoded = yield* encodeVaultState(state).pipe(
      Effect.mapError((cause) =>
        vaultError("crypto_error", `Failed encoding vault state: ${String(cause)}`),
      ),
    );
    cachedScrubTargets = null;
    yield* secretStore
      .set(STATE_STORE_NAME, new TextEncoder().encode(encoded))
      .pipe(
        Effect.mapError((cause) =>
          vaultError("crypto_error", `Failed saving vault state: ${cause.message}`),
        ),
      );
    cachedScrubTargets = null;
  });

  const readWebAuthUnlocked = Effect.fn("VaultService.readWebAuth")(function* () {
    const raw = yield* secretStore
      .get(WEBAUTH_STORE_NAME)
      .pipe(
        Effect.mapError((cause) =>
          vaultError("crypto_error", `Failed reading vault webauth state: ${cause.message}`),
        ),
      );
    if (Option.isNone(raw)) return defaultWebAuthState();
    const text = new TextDecoder().decode(raw.value);
    return yield* decodeWebAuthState(text).pipe(
      Effect.mapError((cause) =>
        vaultError("crypto_error", `Corrupted vault webauth state: ${String(cause)}`),
      ),
    );
  });

  const writeWebAuthUnlocked = Effect.fn("VaultService.writeWebAuth")(function* (
    webAuth: StoredWebAuthState,
  ) {
    const encoded = yield* encodeWebAuthState(webAuth).pipe(
      Effect.mapError((cause) =>
        vaultError("crypto_error", `Failed encoding vault webauth state: ${String(cause)}`),
      ),
    );
    cachedScrubTargets = null;
    yield* secretStore
      .set(WEBAUTH_STORE_NAME, new TextEncoder().encode(encoded))
      .pipe(
        Effect.mapError((cause) =>
          vaultError("crypto_error", `Failed saving vault webauth state: ${cause.message}`),
        ),
      );
    cachedScrubTargets = null;
  });

  const readAuditUnlocked = Effect.fn("VaultService.readAudit")(function* () {
    const raw = yield* secretStore
      .get(AUDIT_STORE_NAME)
      .pipe(
        Effect.mapError((cause) =>
          vaultError("crypto_error", `Failed reading vault audit log: ${cause.message}`),
        ),
      );
    if (Option.isNone(raw)) return { v: 1 as const, entries: [] as ReadonlyArray<VaultAuditEntry> };
    const text = new TextDecoder().decode(raw.value);
    return yield* decodeAuditState(text).pipe(
      Effect.mapError((cause) =>
        vaultError("crypto_error", `Corrupted vault audit log: ${String(cause)}`),
      ),
    );
  });

  const appendAuditUnlocked = Effect.fn("VaultService.appendAudit")(function* (input: {
    readonly actor: VaultAuditActor;
    readonly threadId?: string | undefined;
    readonly action: string;
    readonly targetType: string;
    readonly targetName: string;
    readonly scope: string;
    readonly outcome: VaultAuditOutcome;
    readonly detail?: string | undefined;
  }) {
    const audit = yield* readAuditUnlocked();
    const prevHash = audit.entries.at(-1)?.entryHash ?? AUDIT_GENESIS_HASH;
    const id = VaultAuditEntryId.make(yield* newId("vaud"));
    const timestamp = yield* nowIso();
    const entryHash = computeAuditHash(
      prevHash,
      canonicalAuditPayload({
        id,
        timestamp,
        actor: input.actor,
        threadId: input.threadId,
        action: input.action,
        targetType: input.targetType,
        targetName: input.targetName,
        scope: input.scope,
        outcome: input.outcome,
        detail: input.detail,
      }),
    );
    const nextEntry: VaultAuditEntry = {
      id,
      timestamp,
      actor: input.actor,
      ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      action: input.action,
      targetType: input.targetType,
      targetName: input.targetName,
      scope: input.scope,
      outcome: input.outcome,
      ...(input.detail === undefined ? {} : { detail: input.detail }),
      prevHash,
      entryHash,
    };
    const nextEntries = [...audit.entries, nextEntry].slice(-MAX_AUDIT_ENTRIES);
    const encoded = yield* encodeAuditState({ v: 1, entries: nextEntries }).pipe(
      Effect.mapError((cause) =>
        vaultError("crypto_error", `Failed encoding audit log: ${String(cause)}`),
      ),
    );
    yield* secretStore
      .set(AUDIT_STORE_NAME, new TextEncoder().encode(encoded))
      .pipe(
        Effect.mapError((cause) =>
          vaultError("crypto_error", `Failed writing audit log: ${cause.message}`),
        ),
      );
    yield* sealedAudit.appendBestEffort({
      domain: "vault",
      actor: input.actor,
      threadId: input.threadId,
      action: input.action,
      targetType: input.targetType,
      targetName: input.targetName,
      outcome: input.outcome,
      detail: input.detail,
    });
    return nextEntry;
  });

  const appendAudit = (input: Parameters<typeof appendAuditUnlocked>[0]) =>
    lock.withPermit(appendAuditUnlocked(input)).pipe(Effect.ignoreCause({ log: true }));

  const decryptRecordValue = (
    envelope: VaultEncryptedEnvelope,
    aad: string,
  ): Effect.Effect<string, VaultOperationError> => keyring.decrypt(envelope, aad);

  const encryptRecordValue = (
    plaintext: string,
    aad: string,
  ): Effect.Effect<VaultEncryptedEnvelope, VaultOperationError> => keyring.encrypt(plaintext, aad);

  const normalizeFolderContext = Effect.fn("VaultService.normalizeFolderContext")(function* (
    folderPath: string | undefined,
  ) {
    if (folderPath === undefined || folderPath.trim().length === 0) return undefined;
    const resolved = path.resolve(folderPath);
    if (Option.isNone(taskFolderStore)) return resolved;
    const tf = yield* taskFolderStore.value
      .findContaining(resolved)
      .pipe(Effect.orElseSucceed(() => null));
    if (tf === null) return resolved;
    const normResolved = resolved.replaceAll("\\", "/");
    for (const repo of tf.repositories) {
      const normWt = path.resolve(repo.worktreePath).replaceAll("\\", "/");
      if (normResolved === normWt || normResolved.startsWith(`${normWt}/`)) {
        return path.resolve(repo.repositoryPath);
      }
    }
    return path.resolve(tf.projectRoot);
  });

  const toSecretMetadata = (record: StoredSecretRecord): VaultSecretMetadata => ({
    id: record.id,
    name: record.name as VaultSecretMetadata["name"],
    scope: record.scope,
    scopeKey: record.scopeKey,
    kind: record.kind,
    ...(record.description === undefined ? {} : { description: record.description }),
    maskedPreview: record.maskedPreview,
    approvalMode: record.approvalMode,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  });

  const toApiKeyMetadata = (record: StoredApiKeyRecord): VaultApiKeyMetadata => ({
    id: record.id,
    name: record.name as VaultApiKeyMetadata["name"],
    baseUrl: record.baseUrl,
    allowedHosts: record.allowedHosts,
    authType: record.authType,
    ...(record.headerName === undefined ? {} : { headerName: record.headerName }),
    ...(record.headerPrefix === undefined ? {} : { headerPrefix: record.headerPrefix }),
    ...(record.queryParam === undefined ? {} : { queryParam: record.queryParam }),
    ...(record.username === undefined ? {} : { username: record.username }),
    scope: record.scope,
    scopeKey: record.scopeKey,
    ...(record.description === undefined ? {} : { description: record.description }),
    maskedPreview: record.maskedPreview,
    approvalMode: record.approvalMode,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  });

  const toWebCredentialMetadata = (
    record: StoredWebCredentialRecord,
  ): VaultWebCredentialMetadata => ({
    id: record.id,
    profileId: record.profileId,
    username: record.username,
    hasPassword: record.passwordEnvelope !== null,
    hasTotp: record.totpSecretEnvelope !== null,
    allowedAuthOrigins: record.allowedAuthOrigins,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  });

  const toPasskeyMetadata = (record: StoredPasskeyRecord): VaultPasskeyMetadata => ({
    id: record.id,
    profileId: record.profileId,
    rpId: record.rpId,
    ...(record.rpName === undefined ? {} : { rpName: record.rpName }),
    credentialIdB64Url: record.credentialIdB64Url,
    ...(record.userHandleB64Url === undefined ? {} : { userHandleB64Url: record.userHandleB64Url }),
    ...(record.label === undefined ? {} : { label: record.label }),
    signCounter: record.signCounter,
    enrollmentSource: record.enrollmentSource,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
    revokedAt: record.revokedAt,
  });

  const toCliProfileMetadata = (
    record: StoredCliProfileRecord,
    webAuth?: StoredWebAuthState,
  ): VaultCliProfileMetadata => {
    const hasWebCredential =
      webAuth !== undefined
        ? webAuth.webCredentials.some((entry) => entry.profileId === record.id)
        : undefined;
    const passkeyCount =
      webAuth !== undefined
        ? webAuth.passkeys.filter(
            (entry) => entry.profileId === record.id && entry.revokedAt === null,
          ).length
        : undefined;
    return {
      id: record.id,
      name: record.name as VaultCliProfileMetadata["name"],
      provider: record.provider,
      binary: record.binary,
      envMapping: record.envMapping,
      inlineSecretKeys: Object.keys(record.inlineEnvelopes).toSorted(),
      allowedSubcommands: record.allowedSubcommands,
      extraArgs: record.extraArgs,
      ...(record.sso === undefined ? {} : { sso: record.sso }),
      ...(hasWebCredential === undefined ? {} : { hasWebCredential }),
      ...(passkeyCount === undefined ? {} : { passkeyCount }),
      scope: record.scope,
      scopeKey: record.scopeKey,
      ...(record.description === undefined ? {} : { description: record.description }),
      approvalMode: record.approvalMode,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  };

  const toSudoConfig = Effect.fn("VaultService.toSudoConfig")(function* (
    settings: StoredSudoSettings,
  ) {
    const active = yield* activeSudoSession();
    return {
      enabled: settings.enabled,
      sessionTtlSeconds: settings.sessionTtlSeconds,
      allowedCommands: settings.allowedCommands,
      requireApprovalForHighRisk: settings.requireApprovalForHighRisk,
      hasActiveSession: active !== null,
      sessionExpiresAt: active === null ? null : formatIsoFromMs(active.expiresAtMs),
    } satisfies VaultSudoConfig;
  });

  const consumeGrantUnlocked = Effect.fn("VaultService.consumeGrant")(function* (
    state: StoredVaultState,
    query: {
      readonly targetType: VaultGrantTargetType;
      readonly targetKey: string;
      readonly action: string;
      readonly threadId?: string | undefined;
    },
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const matchIndex = state.grants.findIndex((grant) => {
      if (grant.consumedAt !== null) return false;
      if (Date.parse(grant.expiresAt) <= nowMs) return false;
      if (grant.targetType !== query.targetType) return false;
      if (grant.targetKey !== query.targetKey && grant.targetKey !== "*") return false;
      if (grant.action !== query.action && grant.action !== "*") return false;
      if (grant.threadId !== undefined && grant.threadId !== query.threadId) return false;
      return true;
    });
    if (matchIndex === -1) return { granted: false, state } as const;
    const matched = state.grants[matchIndex]!;
    if (!matched.singleUse) return { granted: true, state } as const;
    const consumedAt = formatIsoFromMs(nowMs);
    const updatedGrants = state.grants.map((grant, idx) =>
      idx === matchIndex ? { ...grant, consumedAt } : grant,
    );
    const nextState: StoredVaultState = { ...state, grants: updatedGrants };
    yield* writeStateUnlocked(nextState);
    return { granted: true, state: nextState } as const;
  });

  const collectAllScrubTargets = Effect.fn("VaultService.collectAllScrubTargets")(function* (
    state: StoredVaultState,
    extra: ReadonlyArray<ScrubTarget> = [],
  ) {
    const targets: Array<ScrubTarget> = [...extra];
    for (const secret of state.secrets) {
      const value = yield* decryptRecordValue(
        secret.envelope,
        `harpia-vault:v1:secret:${secret.id}`,
      ).pipe(Effect.orElseSucceed(() => null));
      if (value !== null) targets.push({ name: secret.name, value });
    }
    for (const apiKey of state.apiKeys) {
      const value = yield* decryptRecordValue(
        apiKey.envelope,
        `harpia-vault:v1:api_key:${apiKey.id}`,
      ).pipe(Effect.orElseSucceed(() => null));
      if (value !== null) targets.push({ name: apiKey.name, value });
    }
    for (const profile of state.cliProfiles) {
      for (const [key, envelope] of Object.entries(profile.inlineEnvelopes)) {
        const value = yield* decryptRecordValue(
          envelope,
          `harpia-vault:v1:cli:${profile.id}:${key}`,
        ).pipe(Effect.orElseSucceed(() => null));
        if (value !== null) targets.push({ name: `${profile.name}.${key}`, value });
      }
    }
    // Include static decrypted web credential passwords and static TOTP secrets.
    // Rotating 6-digit TOTP codes and raw P-256 PKCS#8 private keys are intentionally excluded
    // from cachedScrubTargets to prevent 30s staleness and false-positive telemetry redactions.
    const webAuth = yield* readWebAuthUnlocked().pipe(Effect.orElseSucceed(defaultWebAuthState));
    const profileNamesById = new Map(state.cliProfiles.map((p) => [p.id, p.name] as const));
    for (const cred of webAuth.webCredentials) {
      const label = profileNamesById.get(cred.profileId) ?? cred.profileId;
      if (cred.passwordEnvelope !== null) {
        const password = yield* decryptRecordValue(
          cred.passwordEnvelope,
          `harpia-vault:v1:web_cred:${cred.id}:password`,
        ).pipe(Effect.orElseSucceed(() => null));
        if (password !== null) {
          targets.push({ name: `${label}.web_password`, value: password });
        }
      }
      if (cred.totpSecretEnvelope !== null) {
        const totpSecret = yield* decryptRecordValue(
          cred.totpSecretEnvelope,
          `harpia-vault:v1:web_cred:${cred.id}:totp`,
        ).pipe(Effect.orElseSucceed(() => null));
        if (totpSecret !== null) {
          targets.push({ name: `${label}.totp_secret`, value: totpSecret });
        }
      }
    }
    return targets;
  });

  const resolveScopedSecrets = Effect.fn("VaultService.resolveScopedSecrets")(function* (
    state: StoredVaultState,
    context: { readonly projectId?: string | undefined; readonly folderPath?: string | undefined },
  ) {
    const normalizedFolder = yield* normalizeFolderContext(context.folderPath);
    const resolvedContext = { projectId: context.projectId, folderPath: normalizedFolder };
    const winners = new Map<
      string,
      { readonly rank: number; readonly record: StoredSecretRecord }
    >();
    for (const record of state.secrets) {
      const rank = scopeRank(record, resolvedContext);
      if (rank < 0) continue;
      const existing = winners.get(record.name);
      if (existing === undefined || rank >= existing.rank) {
        winners.set(record.name, { rank, record });
      }
    }
    return winners;
  });

  const resolveScopedByName = <
    T extends {
      readonly name: string;
      readonly scope: VaultScope;
      readonly scopeKey: string | null;
    },
  >(
    records: ReadonlyArray<T>,
    name: string,
    context: { readonly projectId?: string | undefined; readonly folderPath?: string | undefined },
  ): T | null => {
    let best: { readonly rank: number; readonly record: T } | null = null;
    for (const record of records) {
      if (record.name !== name) continue;
      const rank = scopeRank(record, context);
      if (rank < 0) continue;
      if (best === null || rank >= best.rank) {
        best = { rank, record };
      }
    }
    return best?.record ?? null;
  };

  const getSnapshot: VaultService["Service"]["getSnapshot"] = Effect.fn("VaultService.getSnapshot")(
    function* () {
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const state = yield* readStateUnlocked();
          const webAuth = yield* readWebAuthUnlocked();
          const audit = yield* readAuditUnlocked();
          const nowMs = yield* Clock.currentTimeMillis;
          const activeGrants = state.grants.filter(
            (grant) => grant.consumedAt === null && Date.parse(grant.expiresAt) > nowMs,
          );
          const sudo = yield* toSudoConfig(state.sudo);
          const cryptoStatus = yield* keyring.getStatus();
          const sealedVerification = yield* sealedAudit.verify().pipe(
            Effect.orElseSucceed(() => ({
              valid: false,
              totalEntries: 0,
              verifiedEntries: 0,
              pqcSigned: false,
              hasCheckpoint: false,
              activeKeyId: cryptoStatus.activeKeyId,
              failureReason: "Sealed audit log could not be read or verified.",
            })),
          );
          return {
            keyBackend,
            crypto: cryptoStatus,
            secrets: state.secrets.map(toSecretMetadata),
            apiKeys: state.apiKeys.map(toApiKeyMetadata),
            cliProfiles: state.cliProfiles.map((record) => toCliProfileMetadata(record, webAuth)),
            webCredentials: webAuth.webCredentials.map(toWebCredentialMetadata),
            passkeys: webAuth.passkeys.map(toPasskeyMetadata),
            shield: state.shield,
            sudo,
            grants: activeGrants,
            audit: {
              totalEntries: audit.entries.length,
              chainValid: verifyAuditChain(audit.entries) && sealedVerification.valid,
              latestEntries: audit.entries.slice(-50).toReversed(),
            },
          } satisfies VaultSnapshot;
        }),
      );
    },
  );

  const getMcpStatus: VaultService["Service"]["getMcpStatus"] = Effect.fn(
    "VaultService.getMcpStatus",
  )(function* (context) {
    const normalizedFolder = yield* normalizeFolderContext(context.folderPath);
    const resolvedContext = { projectId: context.projectId, folderPath: normalizedFolder };
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const winners = yield* resolveScopedSecrets(state, resolvedContext);
        const apiKeyWinners = new Map<
          string,
          { readonly rank: number; readonly record: StoredApiKeyRecord }
        >();
        for (const entry of state.apiKeys) {
          const rank = scopeRank(entry, resolvedContext);
          if (rank < 0) continue;
          const prev = apiKeyWinners.get(entry.name);
          if (prev === undefined || rank >= prev.rank) {
            apiKeyWinners.set(entry.name, { rank, record: entry });
          }
        }
        const cliWinners = new Map<
          string,
          { readonly rank: number; readonly record: StoredCliProfileRecord }
        >();
        for (const entry of state.cliProfiles) {
          const rank = scopeRank(entry, resolvedContext);
          if (rank < 0) continue;
          const prev = cliWinners.get(entry.name);
          if (prev === undefined || rank >= prev.rank) {
            cliWinners.set(entry.name, { rank, record: entry });
          }
        }
        const sudoActive = (yield* activeSudoSession()) !== null;
        return {
          keyBackend,
          shieldMode: state.shield.mode,
          envSanitizationTier: state.shield.envSanitizationTier,
          sudoEnabled: state.sudo.enabled,
          sudoSessionActive: sudoActive,
          envSecrets: Array.from(winners.values())
            .map(({ record }) => ({
              name: record.name as VaultSecretMetadata["name"],
              scope: record.scope,
              scopeKey: record.scopeKey,
              maskedPreview: record.maskedPreview,
              approvalMode: record.approvalMode,
              ...(record.description === undefined ? {} : { description: record.description }),
            }))
            .toSorted((a, b) => a.name.localeCompare(b.name)),
          apiKeys: Array.from(apiKeyWinners.values())
            .map(({ record }) => ({
              name: record.name as VaultApiKeyMetadata["name"],
              baseUrl: record.baseUrl,
              allowedHosts: record.allowedHosts,
              authType: record.authType,
              scope: record.scope,
              approvalMode: record.approvalMode,
              ...(record.description === undefined ? {} : { description: record.description }),
            }))
            .toSorted((a, b) => a.name.localeCompare(b.name)),
          cliProfiles: Array.from(cliWinners.values())
            .map(({ record }) => ({
              name: record.name as VaultCliProfileMetadata["name"],
              provider: record.provider,
              binary: record.binary,
              allowedSubcommands: record.allowedSubcommands,
              scope: record.scope,
              approvalMode: record.approvalMode,
              ...(record.description === undefined ? {} : { description: record.description }),
            }))
            .toSorted((a, b) => a.name.localeCompare(b.name)),
        } satisfies VaultMcpStatusResult;
      }),
    );
  });

  const upsertSecret: VaultService["Service"]["upsertSecret"] = Effect.fn(
    "VaultService.upsertSecret",
  )(function* (input, actorCtx = { actor: "user" }) {
    const normalizedScopeKey = normalizeScopeKey(input.scope, input.scopeKey, path);
    if (input.scope !== "global" && normalizedScopeKey === null) {
      return yield* vaultError(
        "invalid_request",
        `Scope '${input.scope}' requires a non-empty scopeKey.`,
      );
    }
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const now = yield* nowIso();
        const existing =
          input.id !== undefined
            ? state.secrets.find((entry) => entry.id === input.id)
            : state.secrets.find(
                (entry) =>
                  entry.name === input.name &&
                  entry.scope === input.scope &&
                  entry.scopeKey === normalizedScopeKey,
              );
        if (existing === undefined && input.value === undefined) {
          return yield* vaultError(
            "invalid_request",
            `Secret '${input.name}' requires a value when creating.`,
          );
        }
        const id = existing?.id ?? VaultSecretId.make(yield* newId("vsec"));
        const envelope =
          input.value !== undefined
            ? yield* encryptRecordValue(input.value, `harpia-vault:v1:secret:${id}`)
            : existing!.envelope;
        const maskedPreview =
          input.value !== undefined ? maskSecretPreview(input.value) : existing!.maskedPreview;
        const nextRecord: StoredSecretRecord = {
          id,
          name: input.name,
          scope: input.scope,
          scopeKey: normalizedScopeKey,
          kind: input.kind ?? existing?.kind ?? "env",
          ...(input.description !== undefined
            ? input.description.trim().length > 0
              ? { description: input.description.trim() }
              : {}
            : existing?.description !== undefined
              ? { description: existing.description }
              : {}),
          maskedPreview,
          approvalMode: input.approvalMode ?? existing?.approvalMode ?? "auto",
          envelope,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        const secrets = existing
          ? state.secrets.map((entry) => (entry.id === id ? nextRecord : entry))
          : [...state.secrets, nextRecord];
        yield* writeStateUnlocked({ ...state, secrets });
        yield* appendAuditUnlocked({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: existing ? "secret.update" : "secret.create",
          targetType: "secret",
          targetName: nextRecord.name,
          scope: `${nextRecord.scope}${nextRecord.scopeKey ? `:${nextRecord.scopeKey}` : ""}`,
          outcome: "allowed",
        });
        return toSecretMetadata(nextRecord);
      }),
    );
  });

  const deleteSecret: VaultService["Service"]["deleteSecret"] = Effect.fn(
    "VaultService.deleteSecret",
  )(function* (input, actorCtx = { actor: "user" }) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const target = state.secrets.find((entry) => entry.id === input.id);
        if (target === undefined) return { deleted: false };
        yield* writeStateUnlocked({
          ...state,
          secrets: state.secrets.filter((entry) => entry.id !== input.id),
        });
        yield* appendAuditUnlocked({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: "secret.delete",
          targetType: "secret",
          targetName: target.name,
          scope: `${target.scope}${target.scopeKey ? `:${target.scopeKey}` : ""}`,
          outcome: "allowed",
        });
        return { deleted: true };
      }),
    );
  });

  const revealSecret: VaultService["Service"]["revealSecret"] = Effect.fn(
    "VaultService.revealSecret",
  )(function* (input, actorCtx = { actor: "user" }) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const target = state.secrets.find((entry) => entry.id === input.id);
        if (target === undefined) {
          return yield* vaultError("not_found", `Secret '${input.id}' was not found.`);
        }
        const value = yield* decryptRecordValue(
          target.envelope,
          `harpia-vault:v1:secret:${target.id}`,
        );
        yield* appendAuditUnlocked({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: "secret.reveal",
          targetType: "secret",
          targetName: target.name,
          scope: `${target.scope}${target.scopeKey ? `:${target.scopeKey}` : ""}`,
          outcome: "allowed",
        });
        return {
          id: target.id,
          name: target.name as VaultRevealSecretResult["name"],
          value,
        } satisfies VaultRevealSecretResult;
      }),
    );
  });

  const importDotEnv: VaultService["Service"]["importDotEnv"] = Effect.fn(
    "VaultService.importDotEnv",
  )(function* (input, actorCtx = { actor: "user" }) {
    const normalizedScopeKey = normalizeScopeKey(input.scope, input.scopeKey, path);
    if (input.scope !== "global" && normalizedScopeKey === null) {
      return yield* vaultError(
        "invalid_request",
        `Scope '${input.scope}' requires a non-empty scopeKey.`,
      );
    }
    const parsed = parseDotEnv(input.content);
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const now = yield* nowIso();
        const overwrite = input.overwrite ?? true;
        const approvalMode = input.approvalMode ?? "auto";
        const nextSecrets = [...state.secrets];
        let imported = 0;
        let updated = 0;
        let skipped = 0;

        for (const entry of parsed.entries) {
          const existingIndex = nextSecrets.findIndex(
            (candidate) =>
              candidate.name === entry.name &&
              candidate.scope === input.scope &&
              candidate.scopeKey === normalizedScopeKey,
          );
          if (existingIndex !== -1) {
            if (!overwrite) {
              skipped++;
              continue;
            }
            const existing = nextSecrets[existingIndex]!;
            const envelope = yield* encryptRecordValue(
              entry.value,
              `harpia-vault:v1:secret:${existing.id}`,
            );
            nextSecrets[existingIndex] = {
              ...existing,
              envelope,
              maskedPreview: maskSecretPreview(entry.value),
              approvalMode,
              updatedAt: now,
            };
            updated++;
          } else {
            const id = VaultSecretId.make(yield* newId("vsec"));
            const envelope = yield* encryptRecordValue(entry.value, `harpia-vault:v1:secret:${id}`);
            nextSecrets.push({
              id,
              name: entry.name,
              scope: input.scope,
              scopeKey: normalizedScopeKey,
              kind: "env",
              maskedPreview: maskSecretPreview(entry.value),
              approvalMode,
              envelope,
              createdAt: now,
              updatedAt: now,
            });
            imported++;
          }
        }

        yield* writeStateUnlocked({ ...state, secrets: nextSecrets });
        yield* appendAuditUnlocked({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: "secret.import_dotenv",
          targetType: "secret",
          targetName: `${imported} imported, ${updated} updated, ${skipped} skipped`,
          scope: `${input.scope}${normalizedScopeKey ? `:${normalizedScopeKey}` : ""}`,
          outcome: "allowed",
        });
        return {
          imported,
          updated,
          skipped,
          warnings: [...parsed.warnings],
        } satisfies VaultImportDotEnvResult;
      }),
    );
  });

  const upsertApiKey: VaultService["Service"]["upsertApiKey"] = Effect.fn(
    "VaultService.upsertApiKey",
  )(function* (input, actorCtx = { actor: "user" }) {
    const normalizedScopeKey = normalizeScopeKey(input.scope, input.scopeKey, path);
    if (input.scope !== "global" && normalizedScopeKey === null) {
      return yield* vaultError(
        "invalid_request",
        `Scope '${input.scope}' requires a non-empty scopeKey.`,
      );
    }
    const parsedBase = yield* Effect.try({
      try: () => parseAndValidateBaseUrl(input.baseUrl),
      catch: (cause) => vaultError("invalid_request", String(cause)),
    });
    const allowedHosts =
      input.allowedHosts && input.allowedHosts.length > 0
        ? input.allowedHosts.map((host) => host.trim().toLowerCase()).filter((h) => h.length > 0)
        : [parsedBase.hostname.toLowerCase()];

    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const now = yield* nowIso();
        const existing =
          input.id !== undefined
            ? state.apiKeys.find((entry) => entry.id === input.id)
            : state.apiKeys.find(
                (entry) =>
                  entry.name === input.name &&
                  entry.scope === input.scope &&
                  entry.scopeKey === normalizedScopeKey,
              );
        if (existing === undefined && input.secretValue === undefined) {
          return yield* vaultError(
            "invalid_request",
            `API key '${input.name}' requires a secret value.`,
          );
        }
        const id = existing?.id ?? VaultApiKeyId.make(yield* newId("vapi"));
        const envelope =
          input.secretValue !== undefined
            ? yield* encryptRecordValue(input.secretValue, `harpia-vault:v1:api_key:${id}`)
            : existing!.envelope;
        const maskedPreview =
          input.secretValue !== undefined
            ? maskSecretPreview(input.secretValue)
            : existing!.maskedPreview;
        const nextRecord: StoredApiKeyRecord = {
          id,
          name: input.name,
          baseUrl: parsedBase.toString().replace(/\/+$/, ""),
          allowedHosts,
          authType: input.authType,
          ...(input.headerName !== undefined
            ? { headerName: input.headerName }
            : existing?.headerName !== undefined
              ? { headerName: existing.headerName }
              : {}),
          ...(input.headerPrefix !== undefined
            ? { headerPrefix: input.headerPrefix }
            : existing?.headerPrefix !== undefined
              ? { headerPrefix: existing.headerPrefix }
              : {}),
          ...(input.queryParam !== undefined
            ? { queryParam: input.queryParam }
            : existing?.queryParam !== undefined
              ? { queryParam: existing.queryParam }
              : {}),
          ...(input.username !== undefined
            ? { username: input.username }
            : existing?.username !== undefined
              ? { username: existing.username }
              : {}),
          scope: input.scope,
          scopeKey: normalizedScopeKey,
          ...(input.description !== undefined
            ? input.description.trim().length > 0
              ? { description: input.description.trim() }
              : {}
            : existing?.description !== undefined
              ? { description: existing.description }
              : {}),
          maskedPreview,
          approvalMode: input.approvalMode ?? existing?.approvalMode ?? "auto",
          envelope,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        const apiKeys = existing
          ? state.apiKeys.map((entry) => (entry.id === id ? nextRecord : entry))
          : [...state.apiKeys, nextRecord];
        yield* writeStateUnlocked({ ...state, apiKeys });
        yield* appendAuditUnlocked({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: existing ? "api_key.update" : "api_key.create",
          targetType: "api_key",
          targetName: nextRecord.name,
          scope: `${nextRecord.scope}${nextRecord.scopeKey ? `:${nextRecord.scopeKey}` : ""}`,
          outcome: "allowed",
        });
        return toApiKeyMetadata(nextRecord);
      }),
    );
  });

  const deleteApiKey: VaultService["Service"]["deleteApiKey"] = Effect.fn(
    "VaultService.deleteApiKey",
  )(function* (input, actorCtx = { actor: "user" }) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const target = state.apiKeys.find((entry) => entry.id === input.id);
        if (target === undefined) return { deleted: false };
        yield* writeStateUnlocked({
          ...state,
          apiKeys: state.apiKeys.filter((entry) => entry.id !== input.id),
        });
        yield* appendAuditUnlocked({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: "api_key.delete",
          targetType: "api_key",
          targetName: target.name,
          scope: `${target.scope}${target.scopeKey ? `:${target.scopeKey}` : ""}`,
          outcome: "allowed",
        });
        return { deleted: true };
      }),
    );
  });

  const executeHttp: VaultService["Service"]["executeHttp"] = Effect.fn("VaultService.executeHttp")(
    function* (input, actorCtx = { actor: "agent" }) {
      const normalizedFolder = yield* normalizeFolderContext(input.folderPath);
      const prepared = yield* lock.withPermit(
        Effect.gen(function* () {
          const state = yield* readStateUnlocked();
          const apiKey = resolveScopedByName(state.apiKeys, input.apiKeyName, {
            projectId: input.projectId,
            folderPath: normalizedFolder,
          });
          if (apiKey === null) {
            yield* appendAuditUnlocked({
              actor: actorCtx.actor,
              threadId: actorCtx.threadId,
              action: "api_key.http",
              targetType: "api_key",
              targetName: input.apiKeyName,
              scope: input.projectId ?? "global",
              outcome: "denied",
              detail: "API key not found in scope.",
            });
            return yield* vaultError(
              "not_found",
              `API key '${input.apiKeyName}' was not found in scope.`,
            );
          }
          if (apiKey.approvalMode === "ask" && actorCtx.actor !== "user") {
            const grantCheck = yield* consumeGrantUnlocked(state, {
              targetType: "api_key",
              targetKey: apiKey.name,
              action: "http",
              threadId: actorCtx.threadId,
            });
            if (!grantCheck.granted) {
              yield* appendAuditUnlocked({
                actor: actorCtx.actor,
                threadId: actorCtx.threadId,
                action: "api_key.http",
                targetType: "api_key",
                targetName: apiKey.name,
                scope: apiKey.scope,
                outcome: "denied",
                detail: "Approval grant required.",
              });
              return yield* vaultError(
                "approval_required",
                `API key '${apiKey.name}' requires approval. Create a temporary grant in Settings -> Secrets.`,
              );
            }
          }
          const secretValue = yield* decryptRecordValue(
            apiKey.envelope,
            `harpia-vault:v1:api_key:${apiKey.id}`,
          );
          const scrubTargets = yield* collectAllScrubTargets(state, [
            { name: apiKey.name, value: secretValue },
          ]);
          return { apiKey, secretValue, scrubTargets };
        }),
      );

      const targetUrl = yield* Effect.try({
        try: () =>
          resolveGatewayUrl(prepared.apiKey.baseUrl, prepared.apiKey.allowedHosts, input.path),
        catch: (cause) =>
          vaultError("host_denied", cause instanceof Error ? cause.message : String(cause)),
      }).pipe(
        Effect.tapError((err) =>
          appendAudit({
            actor: actorCtx.actor,
            threadId: actorCtx.threadId,
            action: "api_key.http",
            targetType: "api_key",
            targetName: prepared.apiKey.name,
            scope: prepared.apiKey.scope,
            outcome: "denied",
            detail: err.detail,
          }),
        ),
      );

      const headers = new Headers();
      for (const [k, v] of Object.entries(input.headers ?? {})) {
        if (DISALLOWED_CALLER_HEADERS.has(k.toLowerCase())) continue;
        headers.set(k, v);
      }

      const activeScrubTargets = [...prepared.scrubTargets];
      if (prepared.apiKey.authType === "bearer") {
        headers.set(
          prepared.apiKey.headerName ?? "Authorization",
          `${prepared.apiKey.headerPrefix ?? "Bearer "}${prepared.secretValue}`,
        );
      } else if (prepared.apiKey.authType === "header") {
        headers.set(
          prepared.apiKey.headerName ?? "X-API-Key",
          `${prepared.apiKey.headerPrefix ?? ""}${prepared.secretValue}`,
        );
      } else if (prepared.apiKey.authType === "basic") {
        const basic = Buffer.from(
          `${prepared.apiKey.username ?? ""}:${prepared.secretValue}`,
          "utf8",
        ).toString("base64");
        headers.set("Authorization", `Basic ${basic}`);
        activeScrubTargets.push({ name: `${prepared.apiKey.name}:basic`, value: basic });
      } else if (prepared.apiKey.authType === "query") {
        targetUrl.searchParams.set(prepared.apiKey.queryParam ?? "api_key", prepared.secretValue);
      }

      const timeoutMs = input.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
      const baseRequest = HttpClientRequest.make(input.method)(targetUrl.toString()).pipe(
        HttpClientRequest.setHeaders(Object.fromEntries(headers.entries())),
      );
      const httpRequest =
        input.body !== undefined && input.method !== "GET" && input.method !== "HEAD"
          ? HttpClientRequest.bodyText(baseRequest, input.body)
          : baseRequest;

      // Manual redirects prevent forwarding injected auth headers to an untrusted redirect target.
      const response = yield* Effect.scoped(
        Effect.gen(function* () {
          const res = yield* httpClient
            .execute(httpRequest)
            .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
          const rawBytes = new Uint8Array(yield* res.arrayBuffer);
          const truncated = rawBytes.byteLength > MAX_OUTPUT_BYTES;
          const text = new TextDecoder().decode(
            truncated ? rawBytes.subarray(0, MAX_OUTPUT_BYTES) : rawBytes,
          );
          const respHeaders: Record<string, string> = {};
          for (const [key, val] of Object.entries(res.headers)) {
            if (typeof val === "string") respHeaders[key] = val;
          }
          return {
            status: res.status,
            statusText: "",
            headers: respHeaders,
            body: text,
            truncated,
          };
        }),
      ).pipe(
        Effect.timeoutOption(Duration.millis(timeoutMs)),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                vaultError(
                  "execution_failed",
                  `Gateway HTTP request timed out after ${timeoutMs}ms.`,
                ),
              ),
            onSome: Effect.succeed,
          }),
        ),
        Effect.mapError((cause) => {
          if (isVaultOperationError(cause)) {
            return vaultError(cause.code, scrubText(cause.detail, activeScrubTargets).text);
          }
          const rawMsg = cause instanceof Error ? cause.message : String(cause);
          return vaultError(
            "execution_failed",
            `Gateway HTTP request failed: ${scrubText(rawMsg, activeScrubTargets).text}`,
          );
        }),
        Effect.tapError((err) =>
          appendAudit({
            actor: actorCtx.actor,
            threadId: actorCtx.threadId,
            action: "api_key.http",
            targetType: "api_key",
            targetName: prepared.apiKey.name,
            scope: prepared.apiKey.scope,
            outcome: "error",
            detail: `${input.method} ${targetUrl.pathname}: ${err.detail}`,
          }),
        ),
      );

      let redactedCount = 0;
      const scrubbedBody = scrubText(response.body, activeScrubTargets);
      redactedCount += scrubbedBody.redactedCount;
      const scrubbedHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(response.headers)) {
        const scrubbed = scrubText(v, activeScrubTargets);
        scrubbedHeaders[k] = scrubbed.text;
        redactedCount += scrubbed.redactedCount;
      }

      yield* appendAudit({
        actor: actorCtx.actor,
        threadId: actorCtx.threadId,
        action: "api_key.http",
        targetType: "api_key",
        targetName: prepared.apiKey.name,
        scope: prepared.apiKey.scope,
        outcome: "allowed",
        detail: `${input.method} ${targetUrl.hostname}${targetUrl.pathname} -> ${response.status}`,
      });

      return {
        status: response.status,
        statusText: response.statusText,
        headers: scrubbedHeaders,
        body: scrubbedBody.text,
        truncated: response.truncated,
        redactedCount,
      } satisfies VaultExecuteHttpResult;
    },
  );

  const upsertCliProfile: VaultService["Service"]["upsertCliProfile"] = Effect.fn(
    "VaultService.upsertCliProfile",
  )(function* (input, actorCtx = { actor: "user" }) {
    const normalizedScopeKey = normalizeScopeKey(input.scope, input.scopeKey, path);
    if (input.scope !== "global" && normalizedScopeKey === null) {
      return yield* vaultError(
        "invalid_request",
        `Scope '${input.scope}' requires a non-empty scopeKey.`,
      );
    }
    const normalizedSso =
      input.sso !== undefined
        ? {
            ...input.sso,
            allowedAuthOrigins: yield* validateHttpsOrigins(input.sso.allowedAuthOrigins),
          }
        : undefined;
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const webAuth = yield* readWebAuthUnlocked();
        const now = yield* nowIso();
        const existing =
          input.id !== undefined
            ? state.cliProfiles.find((entry) => entry.id === input.id)
            : state.cliProfiles.find(
                (entry) =>
                  entry.name === input.name &&
                  entry.scope === input.scope &&
                  entry.scopeKey === normalizedScopeKey,
              );
        const id = existing?.id ?? VaultCliProfileId.make(yield* newId("vcli"));
        const inlineEnvelopes: Record<string, VaultEncryptedEnvelope> = {
          ...existing?.inlineEnvelopes,
        };
        for (const removeKey of input.removeInlineSecretKeys ?? []) {
          delete inlineEnvelopes[removeKey];
        }
        for (const [key, value] of Object.entries(input.inlineSecrets ?? {})) {
          inlineEnvelopes[key] = yield* encryptRecordValue(
            value,
            `harpia-vault:v1:cli:${id}:${key}`,
          );
        }
        const effectiveSso = normalizedSso ?? existing?.sso;
        const nextRecord: StoredCliProfileRecord = {
          id,
          name: input.name,
          provider: input.provider,
          binary: input.binary,
          envMapping: input.envMapping ?? existing?.envMapping ?? {},
          inlineEnvelopes,
          allowedSubcommands: input.allowedSubcommands ?? existing?.allowedSubcommands ?? [],
          extraArgs: input.extraArgs ?? existing?.extraArgs ?? [],
          ...(effectiveSso === undefined ? {} : { sso: effectiveSso }),
          scope: input.scope,
          scopeKey: normalizedScopeKey,
          ...(input.description !== undefined
            ? input.description.trim().length > 0
              ? { description: input.description.trim() }
              : {}
            : existing?.description !== undefined
              ? { description: existing.description }
              : {}),
          approvalMode: input.approvalMode ?? existing?.approvalMode ?? "auto",
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        const cliProfiles = existing
          ? state.cliProfiles.map((entry) => (entry.id === id ? nextRecord : entry))
          : [...state.cliProfiles, nextRecord];
        yield* writeStateUnlocked({ ...state, cliProfiles });
        syncCliShimsBestEffort(cliProfiles);
        yield* appendAuditUnlocked({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: existing ? "cli_profile.update" : "cli_profile.create",
          targetType: "cli_profile",
          targetName: nextRecord.name,
          scope: `${nextRecord.scope}${nextRecord.scopeKey ? `:${nextRecord.scopeKey}` : ""}`,
          outcome: "allowed",
        });
        return toCliProfileMetadata(nextRecord, webAuth);
      }),
    );
  });

  const deleteCliProfile: VaultService["Service"]["deleteCliProfile"] = Effect.fn(
    "VaultService.deleteCliProfile",
  )(function* (input, actorCtx = { actor: "user" }) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const target = state.cliProfiles.find((entry) => entry.id === input.id);
        if (target === undefined) return { deleted: false };
        const remainingCliProfiles = state.cliProfiles.filter((entry) => entry.id !== input.id);
        yield* writeStateUnlocked({
          ...state,
          cliProfiles: remainingCliProfiles,
        });
        syncCliShimsBestEffort(remainingCliProfiles);
        const webAuth = yield* readWebAuthUnlocked();
        const nextWebCredentials = webAuth.webCredentials.filter(
          (entry) => entry.profileId !== input.id,
        );
        const nextPasskeys = webAuth.passkeys.filter((entry) => entry.profileId !== input.id);
        if (
          nextWebCredentials.length !== webAuth.webCredentials.length ||
          nextPasskeys.length !== webAuth.passkeys.length
        ) {
          yield* writeWebAuthUnlocked({
            ...webAuth,
            webCredentials: nextWebCredentials,
            passkeys: nextPasskeys,
          });
        }
        yield* appendAuditUnlocked({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: "cli_profile.delete",
          targetType: "cli_profile",
          targetName: target.name,
          scope: `${target.scope}${target.scopeKey ? `:${target.scopeKey}` : ""}`,
          outcome: "allowed",
        });
        return { deleted: true };
      }),
    );
  });

  const upsertWebCredential: VaultService["Service"]["upsertWebCredential"] = Effect.fn(
    "VaultService.upsertWebCredential",
  )(function* (input, actorCtx = { actor: "user" }) {
    const allowedAuthOrigins = yield* validateHttpsOrigins(input.allowedAuthOrigins);
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const profile = state.cliProfiles.find((entry) => entry.id === input.profileId);
        if (profile === undefined) {
          return yield* vaultError("not_found", `CLI profile '${input.profileId}' was not found.`);
        }
        const webAuth = yield* readWebAuthUnlocked();
        const now = yield* nowIso();
        const existing = webAuth.webCredentials.find(
          (entry) => entry.profileId === input.profileId,
        );
        const id = existing?.id ?? VaultWebCredentialId.make(yield* newId("vwcr"));
        const passwordAad = `harpia-vault:v1:web_cred:${id}:password`;
        const totpAad = `harpia-vault:v1:web_cred:${id}:totp`;

        const passwordEnvelope =
          input.password !== undefined
            ? input.password.length > 0
              ? yield* encryptRecordValue(input.password, passwordAad)
              : null
            : (existing?.passwordEnvelope ?? null);

        const totpSecretEnvelope =
          input.totpSecret !== undefined
            ? input.totpSecret !== null && input.totpSecret.trim().length > 0
              ? yield* encryptRecordValue(input.totpSecret.trim(), totpAad)
              : null
            : (existing?.totpSecretEnvelope ?? null);

        const nextRecord: StoredWebCredentialRecord = {
          id,
          profileId: input.profileId,
          username: input.username,
          passwordEnvelope,
          totpSecretEnvelope,
          allowedAuthOrigins,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        const webCredentials = existing
          ? webAuth.webCredentials.map((entry) => (entry.id === id ? nextRecord : entry))
          : [...webAuth.webCredentials, nextRecord];
        yield* writeWebAuthUnlocked({ ...webAuth, webCredentials });
        yield* appendAuditUnlocked({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: "web_credential.upsert",
          targetType: "web_credential",
          targetName: profile.name,
          scope: `${profile.scope}${profile.scopeKey ? `:${profile.scopeKey}` : ""}`,
          outcome: "allowed",
          detail: `origins=${allowedAuthOrigins.length} hasPassword=${passwordEnvelope !== null} hasTotp=${totpSecretEnvelope !== null}`,
        });
        return toWebCredentialMetadata(nextRecord);
      }),
    );
  });

  const deleteWebCredential: VaultService["Service"]["deleteWebCredential"] = Effect.fn(
    "VaultService.deleteWebCredential",
  )(function* (input, actorCtx = { actor: "user" }) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const webAuth = yield* readWebAuthUnlocked();
        const existing = webAuth.webCredentials.find(
          (entry) => entry.profileId === input.profileId,
        );
        if (existing === undefined) return;
        const profile = state.cliProfiles.find((entry) => entry.id === input.profileId);
        yield* writeWebAuthUnlocked({
          ...webAuth,
          webCredentials: webAuth.webCredentials.filter(
            (entry) => entry.profileId !== input.profileId,
          ),
        });
        yield* appendAuditUnlocked({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: "web_credential.delete",
          targetType: "web_credential",
          targetName: profile?.name ?? input.profileId,
          scope: profile
            ? `${profile.scope}${profile.scopeKey ? `:${profile.scopeKey}` : ""}`
            : "global",
          outcome: "allowed",
        });
      }),
    );
  });

  const revokePasskey: VaultService["Service"]["revokePasskey"] = Effect.fn(
    "VaultService.revokePasskey",
  )(function* (input, actorCtx = { actor: "user" }) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const webAuth = yield* readWebAuthUnlocked();
        const existing = webAuth.passkeys.find((entry) => entry.id === input.id);
        if (existing === undefined) {
          return yield* vaultError("not_found", `Passkey '${input.id}' was not found.`);
        }
        const now = yield* nowIso();
        const nextRecord: StoredPasskeyRecord = {
          ...existing,
          revokedAt: existing.revokedAt ?? now,
        };
        yield* writeWebAuthUnlocked({
          ...webAuth,
          passkeys: webAuth.passkeys.map((entry) => (entry.id === input.id ? nextRecord : entry)),
        });
        const profile = state.cliProfiles.find((entry) => entry.id === existing.profileId);
        yield* appendAuditUnlocked({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: "passkey.revoke",
          targetType: "passkey",
          targetName: existing.rpId,
          scope: profile
            ? `${profile.scope}${profile.scopeKey ? `:${profile.scopeKey}` : ""}`
            : "global",
          outcome: "allowed",
          detail: `id=${existing.id}`,
        });
        return toPasskeyMetadata(nextRecord);
      }),
    );
  });

  const deletePasskey: VaultService["Service"]["deletePasskey"] = Effect.fn(
    "VaultService.deletePasskey",
  )(function* (input, actorCtx = { actor: "user" }) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const webAuth = yield* readWebAuthUnlocked();
        const existing = webAuth.passkeys.find((entry) => entry.id === input.id);
        if (existing === undefined) return;
        yield* writeWebAuthUnlocked({
          ...webAuth,
          passkeys: webAuth.passkeys.filter((entry) => entry.id !== input.id),
        });
        const profile = state.cliProfiles.find((entry) => entry.id === existing.profileId);
        yield* appendAuditUnlocked({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: "passkey.delete",
          targetType: "passkey",
          targetName: existing.rpId,
          scope: profile
            ? `${profile.scope}${profile.scopeKey ? `:${profile.scopeKey}` : ""}`
            : "global",
          outcome: "allowed",
          detail: `id=${existing.id}`,
        });
      }),
    );
  });

  const resolveCliProfileForSso: VaultService["Service"]["resolveCliProfileForSso"] = Effect.fn(
    "VaultService.resolveCliProfileForSso",
  )(function* (input, actorCtx = { actor: "agent" }) {
    if (input.profileId === undefined && input.profileName === undefined) {
      return yield* vaultError(
        "invalid_request",
        "Either profileId or profileName is required to resolve a CLI profile for SSO.",
      );
    }
    const normalizedFolder = yield* normalizeFolderContext(input.folderPath ?? input.cwd);
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const profile =
          input.profileId !== undefined
            ? (state.cliProfiles.find((entry) => entry.id === input.profileId) ?? null)
            : resolveScopedByName(state.cliProfiles, input.profileName!, {
                projectId: input.projectId,
                folderPath: normalizedFolder,
              });
        if (profile === null) {
          const targetLabel = input.profileName ?? input.profileId ?? "unknown";
          yield* appendAuditUnlocked({
            actor: actorCtx.actor,
            threadId: actorCtx.threadId,
            action: "cli.sso_resolve",
            targetType: "cli_profile",
            targetName: targetLabel,
            scope: input.projectId ?? "global",
            outcome: "denied",
            detail: "CLI profile not found in scope.",
          });
          return yield* vaultError(
            "not_found",
            `CLI profile '${targetLabel}' was not found in scope.`,
          );
        }
        if (input.args !== undefined && profile.allowedSubcommands.length > 0) {
          const subcommand = input.args.find((arg) => !arg.startsWith("-"));
          if (subcommand === undefined || !profile.allowedSubcommands.includes(subcommand)) {
            yield* appendAuditUnlocked({
              actor: actorCtx.actor,
              threadId: actorCtx.threadId,
              action: "cli.sso_resolve",
              targetType: "cli_profile",
              targetName: profile.name,
              scope: profile.scope,
              outcome: "denied",
              detail: `Subcommand '${subcommand ?? "(none)"}' not in allowlist.`,
            });
            return yield* vaultError(
              "invalid_request",
              `Subcommand '${subcommand ?? "(none)"}' is not allowed for CLI profile '${profile.name}'. Allowed: ${profile.allowedSubcommands.join(", ")}.`,
            );
          }
        }
        if (profile.approvalMode === "ask" && actorCtx.actor !== "user") {
          const grantCheck = yield* consumeGrantUnlocked(state, {
            targetType: "cli_profile",
            targetKey: profile.name,
            action: "run",
            threadId: actorCtx.threadId,
          });
          if (!grantCheck.granted) {
            yield* appendAuditUnlocked({
              actor: actorCtx.actor,
              threadId: actorCtx.threadId,
              action: "cli.sso_resolve",
              targetType: "cli_profile",
              targetName: profile.name,
              scope: profile.scope,
              outcome: "denied",
              detail: "Approval grant required.",
            });
            return yield* vaultError(
              "approval_required",
              `CLI profile '${profile.name}' requires approval. Create a temporary grant in Settings -> Secrets.`,
            );
          }
        }
        const scopedSecrets = yield* resolveScopedSecrets(state, {
          projectId: input.projectId,
          folderPath: normalizedFolder,
        });
        const childEnv = stripVaultShimsFromEnv(
          sanitizeChildEnv(process.env, state.shield.envSanitizationTier),
        );
        const injectedTargets: Array<ScrubTarget> = [];

        for (const [envVar, secretRef] of Object.entries(profile.envMapping)) {
          const secretEntry = scopedSecrets.get(secretRef);
          if (secretEntry !== undefined) {
            const val = yield* decryptRecordValue(
              secretEntry.record.envelope,
              `harpia-vault:v1:secret:${secretEntry.record.id}`,
            );
            childEnv[envVar] = val;
            injectedTargets.push({ name: envVar, value: val });
          }
        }
        for (const [envVar, envelope] of Object.entries(profile.inlineEnvelopes)) {
          const val = yield* decryptRecordValue(
            envelope,
            `harpia-vault:v1:cli:${profile.id}:${envVar}`,
          );
          childEnv[envVar] = val;
          injectedTargets.push({ name: envVar, value: val });
        }
        const scrubTargets = yield* collectAllScrubTargets(state, injectedTargets);
        const webAuth = yield* readWebAuthUnlocked();
        const webCred =
          webAuth.webCredentials.find((entry) => entry.profileId === profile.id) ?? null;
        const hasActivePasskey = webAuth.passkeys.some(
          (entry) => entry.profileId === profile.id && entry.revokedAt === null,
        );
        const originSet = new Set<string>([
          ...(profile.sso?.allowedAuthOrigins ?? []),
          ...(webCred?.allowedAuthOrigins ?? []),
        ]);
        return {
          profile: toCliProfileMetadata(profile, webAuth),
          childEnv,
          scrubTargets,
          hasWebCredential: webCred !== null,
          hasActivePasskey,
          allowedAuthOrigins: Array.from(originSet),
        };
      }),
    );
  });

  const resolveWebAuthMaterialInternal: VaultService["Service"]["resolveWebAuthMaterialInternal"] =
    Effect.fn("VaultService.resolveWebAuthMaterialInternal")(function* (profileId) {
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const webAuth = yield* readWebAuthUnlocked();
          const cred = webAuth.webCredentials.find((entry) => entry.profileId === profileId);
          let webCredential: {
            readonly id: VaultWebCredentialId;
            readonly username: string;
            readonly password: string | null;
            readonly totpSecret: string | null;
            readonly allowedAuthOrigins: ReadonlyArray<string>;
          } | null = null;
          if (cred !== undefined) {
            const password =
              cred.passwordEnvelope !== null
                ? yield* decryptRecordValue(
                    cred.passwordEnvelope,
                    `harpia-vault:v1:web_cred:${cred.id}:password`,
                  )
                : null;
            const totpSecret =
              cred.totpSecretEnvelope !== null
                ? yield* decryptRecordValue(
                    cred.totpSecretEnvelope,
                    `harpia-vault:v1:web_cred:${cred.id}:totp`,
                  )
                : null;
            webCredential = {
              id: cred.id,
              username: cred.username,
              password,
              totpSecret,
              allowedAuthOrigins: cred.allowedAuthOrigins,
            };
          }
          const passkeys: Array<{
            readonly id: VaultPasskeyId;
            readonly rpId: string;
            readonly rpName?: string;
            readonly credentialIdB64Url: string;
            readonly userHandleB64Url?: string;
            readonly privateKeyPkcs8B64: string;
            readonly signCounter: number;
          }> = [];
          for (const entry of webAuth.passkeys) {
            if (entry.profileId !== profileId || entry.revokedAt !== null) continue;
            const privateKeyPkcs8B64 = yield* decryptRecordValue(
              entry.privateKeyEnvelope,
              `harpia-vault:v1:passkey:${entry.id}`,
            );
            passkeys.push({
              id: entry.id,
              rpId: entry.rpId,
              ...(entry.rpName === undefined ? {} : { rpName: entry.rpName }),
              credentialIdB64Url: entry.credentialIdB64Url,
              ...(entry.userHandleB64Url === undefined
                ? {}
                : { userHandleB64Url: entry.userHandleB64Url }),
              privateKeyPkcs8B64,
              signCounter: entry.signCounter,
            });
          }
          return { webCredential, passkeys };
        }),
      );
    });

  const saveRegisteredPasskeyInternal: VaultService["Service"]["saveRegisteredPasskeyInternal"] =
    Effect.fn("VaultService.saveRegisteredPasskeyInternal")(function* (
      input,
      actorCtx = { actor: "user" },
    ) {
      if (!Number.isInteger(input.signCounter) || input.signCounter < 0) {
        return yield* vaultError(
          "invalid_request",
          "Passkey signCounter must be a non-negative integer.",
        );
      }
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const state = yield* readStateUnlocked();
          const profile = state.cliProfiles.find((entry) => entry.id === input.profileId);
          if (profile === undefined) {
            return yield* vaultError(
              "not_found",
              `CLI profile '${input.profileId}' was not found.`,
            );
          }
          const webAuth = yield* readWebAuthUnlocked();
          const now = yield* nowIso();
          const id = VaultPasskeyId.make(yield* newId("vpk"));
          const privateKeyEnvelope = yield* encryptRecordValue(
            input.privateKeyPkcs8B64,
            `harpia-vault:v1:passkey:${id}`,
          );
          const nextRecord: StoredPasskeyRecord = {
            id,
            profileId: input.profileId,
            rpId: input.rpId,
            ...(input.rpName === undefined ? {} : { rpName: input.rpName }),
            credentialIdB64Url: input.credentialIdB64Url,
            ...(input.userHandleB64Url === undefined
              ? {}
              : { userHandleB64Url: input.userHandleB64Url }),
            ...(input.label === undefined ? {} : { label: input.label }),
            privateKeyEnvelope,
            signCounter: input.signCounter,
            enrollmentSource: input.enrollmentSource,
            createdAt: now,
            lastUsedAt: null,
            revokedAt: null,
          };
          yield* writeWebAuthUnlocked({
            ...webAuth,
            passkeys: [...webAuth.passkeys, nextRecord],
          });
          yield* appendAuditUnlocked({
            actor: actorCtx.actor,
            threadId: actorCtx.threadId,
            action: "passkey.register_complete",
            targetType: "passkey",
            targetName: input.rpId,
            scope: `${profile.scope}${profile.scopeKey ? `:${profile.scopeKey}` : ""}`,
            outcome: "allowed",
            detail: `id=${id} source=${input.enrollmentSource}`,
          });
          return toPasskeyMetadata(nextRecord);
        }),
      );
    });

  const updatePasskeySignCounterInternal: VaultService["Service"]["updatePasskeySignCounterInternal"] =
    Effect.fn("VaultService.updatePasskeySignCounterInternal")(function* (
      input,
      actorCtx = { actor: "user" },
    ) {
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const state = yield* readStateUnlocked();
          const webAuth = yield* readWebAuthUnlocked();
          const existing = webAuth.passkeys.find((entry) => entry.id === input.id);
          if (existing === undefined) {
            return yield* vaultError("not_found", `Passkey '${input.id}' was not found.`);
          }
          if (!Number.isInteger(input.signCounter) || input.signCounter <= existing.signCounter) {
            return yield* vaultError(
              "invalid_request",
              `Passkey signCounter must increase monotonically (current=${existing.signCounter}, received=${input.signCounter}).`,
            );
          }
          const now = yield* nowIso();
          const nextRecord: StoredPasskeyRecord = {
            ...existing,
            signCounter: input.signCounter,
            lastUsedAt: now,
          };
          yield* writeWebAuthUnlocked({
            ...webAuth,
            passkeys: webAuth.passkeys.map((entry) => (entry.id === input.id ? nextRecord : entry)),
          });
          const profile = state.cliProfiles.find((entry) => entry.id === existing.profileId);
          yield* appendAuditUnlocked({
            actor: actorCtx.actor,
            threadId: actorCtx.threadId,
            action: "passkey.use",
            targetType: "passkey",
            targetName: existing.rpId,
            scope: profile
              ? `${profile.scope}${profile.scopeKey ? `:${profile.scopeKey}` : ""}`
              : "global",
            outcome: "allowed",
            detail: `id=${existing.id} signCounter=${input.signCounter}`,
          });
        }),
      );
    });

  const recordSsoAuditInternal: VaultService["Service"]["recordSsoAuditInternal"] = Effect.fn(
    "VaultService.recordSsoAuditInternal",
  )(function* (entry) {
    yield* appendAudit({
      actor: entry.actor,
      threadId: entry.threadId,
      action: entry.action,
      targetType: "sso",
      targetName: entry.targetName,
      scope: entry.scope,
      outcome: entry.outcome,
      detail: entry.detail,
    });
  });

  const runCli: VaultService["Service"]["runCli"] = Effect.fn("VaultService.runCli")(function* (
    input,
    actorCtx = { actor: "agent" },
  ) {
    const normalizedFolder = yield* normalizeFolderContext(input.folderPath ?? input.cwd);
    const prepared = yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const profile = resolveScopedByName(state.cliProfiles, input.profileName, {
          projectId: input.projectId,
          folderPath: normalizedFolder,
        });
        if (profile === null) {
          yield* appendAuditUnlocked({
            actor: actorCtx.actor,
            threadId: actorCtx.threadId,
            action: "cli.run",
            targetType: "cli_profile",
            targetName: input.profileName,
            scope: input.projectId ?? "global",
            outcome: "denied",
            detail: "CLI profile not found in scope.",
          });
          return yield* vaultError(
            "not_found",
            `CLI profile '${input.profileName}' was not found in scope.`,
          );
        }
        if (profile.allowedSubcommands.length > 0) {
          const subcommand = input.args.find((arg) => !arg.startsWith("-"));
          if (subcommand === undefined || !profile.allowedSubcommands.includes(subcommand)) {
            yield* appendAuditUnlocked({
              actor: actorCtx.actor,
              threadId: actorCtx.threadId,
              action: "cli.run",
              targetType: "cli_profile",
              targetName: profile.name,
              scope: profile.scope,
              outcome: "denied",
              detail: `Subcommand '${subcommand ?? "(none)"}' not in allowlist.`,
            });
            return yield* vaultError(
              "invalid_request",
              `Subcommand '${subcommand ?? "(none)"}' is not allowed for CLI profile '${profile.name}'. Allowed: ${profile.allowedSubcommands.join(", ")}.`,
            );
          }
        }
        if (profile.approvalMode === "ask" && actorCtx.actor !== "user") {
          const grantCheck = yield* consumeGrantUnlocked(state, {
            targetType: "cli_profile",
            targetKey: profile.name,
            action: "run",
            threadId: actorCtx.threadId,
          });
          if (!grantCheck.granted) {
            yield* appendAuditUnlocked({
              actor: actorCtx.actor,
              threadId: actorCtx.threadId,
              action: "cli.run",
              targetType: "cli_profile",
              targetName: profile.name,
              scope: profile.scope,
              outcome: "denied",
              detail: "Approval grant required.",
            });
            return yield* vaultError(
              "approval_required",
              `CLI profile '${profile.name}' requires approval. Create a temporary grant in Settings -> Secrets.`,
            );
          }
        }
        const scopedSecrets = yield* resolveScopedSecrets(state, {
          projectId: input.projectId,
          folderPath: normalizedFolder,
        });
        const childEnv = stripVaultShimsFromEnv(
          sanitizeChildEnv(process.env, state.shield.envSanitizationTier),
        );
        const injectedTargets: Array<ScrubTarget> = [];

        for (const [envVar, secretRef] of Object.entries(profile.envMapping)) {
          const secretEntry = scopedSecrets.get(secretRef);
          if (secretEntry !== undefined) {
            const val = yield* decryptRecordValue(
              secretEntry.record.envelope,
              `harpia-vault:v1:secret:${secretEntry.record.id}`,
            );
            childEnv[envVar] = val;
            injectedTargets.push({ name: envVar, value: val });
          }
        }
        for (const [envVar, envelope] of Object.entries(profile.inlineEnvelopes)) {
          const val = yield* decryptRecordValue(
            envelope,
            `harpia-vault:v1:cli:${profile.id}:${envVar}`,
          );
          childEnv[envVar] = val;
          injectedTargets.push({ name: envVar, value: val });
        }
        const scrubTargets = yield* collectAllScrubTargets(state, injectedTargets);
        return { profile, childEnv, scrubTargets };
      }),
    );

    const result = yield* spawnProcess({
      command: prepared.profile.binary,
      args: [...prepared.profile.extraArgs, ...input.args],
      cwd: input.cwd,
      env: prepared.childEnv,
      timeoutMs: input.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    });

    const scrubbedStdout = scrubText(result.stdout, prepared.scrubTargets);
    const scrubbedStderr = scrubText(result.stderr, prepared.scrubTargets);
    const redactedCount = scrubbedStdout.redactedCount + scrubbedStderr.redactedCount;

    yield* appendAudit({
      actor: actorCtx.actor,
      threadId: actorCtx.threadId,
      action: "cli.run",
      targetType: "cli_profile",
      targetName: prepared.profile.name,
      scope: prepared.profile.scope,
      outcome: result.exitCode === 0 && !result.timedOut ? "allowed" : "error",
      detail: `${prepared.profile.binary} ${input.args.slice(0, 3).join(" ")} (exit=${result.exitCode}, redacted=${redactedCount})`,
    });

    return {
      exitCode: result.exitCode,
      stdout: scrubbedStdout.text,
      stderr: scrubbedStderr.text,
      timedOut: result.timedOut,
      redactedCount,
    } satisfies VaultRunCommandResult;
  });

  const runWithSecrets: VaultService["Service"]["runWithSecrets"] = Effect.fn(
    "VaultService.runWithSecrets",
  )(function* (input, actorCtx = { actor: "agent" }) {
    const normalizedFolder = yield* normalizeFolderContext(input.folderPath ?? input.cwd);
    const prepared = yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const scopedSecrets = yield* resolveScopedSecrets(state, {
          projectId: input.projectId,
          folderPath: normalizedFolder,
        });
        const selectedEntries =
          input.secretNames !== undefined && input.secretNames.length > 0
            ? input.secretNames.flatMap((name) => {
                const entry = scopedSecrets.get(name);
                return entry === undefined ? [] : [entry.record];
              })
            : Array.from(scopedSecrets.values())
                .map(({ record }) => record)
                .filter((record) => record.kind === "env");

        let currentState = state;
        for (const record of selectedEntries) {
          if (record.approvalMode === "ask" && actorCtx.actor !== "user") {
            const grantCheck = yield* consumeGrantUnlocked(currentState, {
              targetType: "secret",
              targetKey: record.name,
              action: "run",
              threadId: actorCtx.threadId,
            });
            currentState = grantCheck.state;
            if (!grantCheck.granted) {
              yield* appendAuditUnlocked({
                actor: actorCtx.actor,
                threadId: actorCtx.threadId,
                action: "secret.run",
                targetType: "secret",
                targetName: record.name,
                scope: record.scope,
                outcome: "denied",
                detail: "Approval grant required.",
              });
              return yield* vaultError(
                "approval_required",
                `Secret '${record.name}' requires approval before injecting into a command.`,
              );
            }
          }
        }

        const childEnv = stripVaultShimsFromEnv(
          sanitizeChildEnv(process.env, state.shield.envSanitizationTier),
        );
        const injectedTargets: Array<ScrubTarget> = [];
        for (const record of selectedEntries) {
          const val = yield* decryptRecordValue(
            record.envelope,
            `harpia-vault:v1:secret:${record.id}`,
          );
          childEnv[record.name] = val;
          injectedTargets.push({ name: record.name, value: val });
        }
        const scrubTargets = yield* collectAllScrubTargets(state, injectedTargets);
        return {
          childEnv,
          scrubTargets,
          injectedNames: selectedEntries.map((record) => record.name),
        };
      }),
    );

    const result = yield* spawnProcess({
      command: input.command,
      args: input.args,
      cwd: input.cwd,
      env: prepared.childEnv,
      timeoutMs: input.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    });

    const scrubbedStdout = scrubText(result.stdout, prepared.scrubTargets);
    const scrubbedStderr = scrubText(result.stderr, prepared.scrubTargets);
    const redactedCount = scrubbedStdout.redactedCount + scrubbedStderr.redactedCount;

    yield* appendAudit({
      actor: actorCtx.actor,
      threadId: actorCtx.threadId,
      action: "secret.run",
      targetType: "secret",
      targetName: prepared.injectedNames.join(",") || "(none)",
      scope: input.projectId ?? "global",
      outcome: result.exitCode === 0 && !result.timedOut ? "allowed" : "error",
      detail: `${input.command} (exit=${result.exitCode}, redacted=${redactedCount})`,
    });

    return {
      exitCode: result.exitCode,
      stdout: scrubbedStdout.text,
      stderr: scrubbedStderr.text,
      timedOut: result.timedOut,
      redactedCount,
    } satisfies VaultRunCommandResult;
  });

  const updateShieldConfig: VaultService["Service"]["updateShieldConfig"] = Effect.fn(
    "VaultService.updateShieldConfig",
  )(function* (input, actorCtx = { actor: "user" }) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const nextShield: VaultShieldConfig = {
          mode: input.mode ?? state.shield.mode,
          envSanitizationTier: input.envSanitizationTier ?? state.shield.envSanitizationTier,
          blockDotEnvReads: input.blockDotEnvReads ?? state.shield.blockDotEnvReads,
          blockSshKeyReads: input.blockSshKeyReads ?? state.shield.blockSshKeyReads,
          protectedPatterns: input.protectedPatterns ?? state.shield.protectedPatterns,
        };
        yield* writeStateUnlocked({ ...state, shield: nextShield });
        yield* appendAuditUnlocked({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: "shield.update",
          targetType: "shield",
          targetName: nextShield.mode,
          scope: "global",
          outcome: "allowed",
          detail: `sanitization=${nextShield.envSanitizationTier}`,
        });
        return nextShield;
      }),
    );
  });

  const checkShieldPath: VaultService["Service"]["checkShieldPath"] = Effect.fn(
    "VaultService.checkShieldPath",
  )(function* (input, actorCtx = { actor: "agent" }) {
    const resolvedTarget = path.resolve(input.targetPath);
    const realTarget = yield* fileSystem
      .realPath(resolvedTarget)
      .pipe(Effect.orElseSucceed(() => resolvedTarget));
    const shield = yield* lock.withPermit(Effect.map(readStateUnlocked(), (state) => state.shield));
    const probe = yield* evaluateShieldPath({
      targetPath: input.targetPath,
      operation: input.operation,
      config: shield,
      hasActiveGrant: false,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

    let result: VaultCheckShieldPathResult = probe;
    if (!probe.allowed && probe.matchedRule !== null) {
      const hasGrant = yield* lock.withPermit(
        Effect.gen(function* () {
          const state = yield* readStateUnlocked();
          const threadId = input.threadId ?? actorCtx.threadId;
          const byResolved = yield* consumeGrantUnlocked(state, {
            targetType: "shield_path",
            targetKey: resolvedTarget,
            action: input.operation,
            threadId,
          });
          if (byResolved.granted) return true;
          if (realTarget !== resolvedTarget) {
            const byReal = yield* consumeGrantUnlocked(state, {
              targetType: "shield_path",
              targetKey: realTarget,
              action: input.operation,
              threadId,
            });
            return byReal.granted;
          }
          return false;
        }),
      );
      if (hasGrant) {
        result = {
          allowed: true,
          matchedRule: probe.matchedRule,
          reason: "Allowed via active temporary vault grant.",
          mode: probe.mode,
        };
      }
    }

    if (!result.allowed || result.matchedRule !== null) {
      yield* appendAudit({
        actor: actorCtx.actor,
        threadId: input.threadId ?? actorCtx.threadId,
        action: `shield.${input.operation}`,
        targetType: "shield_path",
        targetName: input.targetPath,
        scope: "global",
        outcome: result.allowed ? "approved" : "denied",
        detail: result.matchedRule ?? undefined,
      });
    }
    return result;
  });

  const updateSudoConfig: VaultService["Service"]["updateSudoConfig"] = Effect.fn(
    "VaultService.updateSudoConfig",
  )(function* (input, actorCtx = { actor: "user" }) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        const nextSudo: StoredSudoSettings = {
          enabled: input.enabled ?? state.sudo.enabled,
          sessionTtlSeconds: input.sessionTtlSeconds ?? state.sudo.sessionTtlSeconds,
          allowedCommands: input.allowedCommands ?? state.sudo.allowedCommands,
          requireApprovalForHighRisk:
            input.requireApprovalForHighRisk ?? state.sudo.requireApprovalForHighRisk,
        };
        if (!nextSudo.enabled) {
          sudoSession = null;
        }
        yield* writeStateUnlocked({ ...state, sudo: nextSudo });
        yield* appendAuditUnlocked({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: "sudo.config_update",
          targetType: "sudo",
          targetName: nextSudo.enabled ? "enabled" : "disabled",
          scope: "global",
          outcome: "allowed",
        });
        return yield* toSudoConfig(nextSudo);
      }),
    );
  });

  const setSudoPassword: VaultService["Service"]["setSudoPassword"] = Effect.fn(
    "VaultService.setSudoPassword",
  )(function* (input, actorCtx = { actor: "user" }) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        if (input.password === null || input.password.length === 0) {
          sudoSession = null;
          yield* appendAuditUnlocked({
            actor: actorCtx.actor,
            threadId: actorCtx.threadId,
            action: "sudo.session_lock",
            targetType: "sudo",
            targetName: "session",
            scope: "global",
            outcome: "allowed",
          });
          return yield* toSudoConfig(state.sudo);
        }
        const ttlSeconds = input.ttlSeconds ?? state.sudo.sessionTtlSeconds;
        const nowMs = yield* Clock.currentTimeMillis;
        const envelope = yield* encryptRecordValue(input.password, "harpia-vault:v1:sudo:session");
        sudoSession = {
          envelope,
          expiresAtMs: nowMs + ttlSeconds * 1000,
        };
        yield* appendAuditUnlocked({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: "sudo.session_unlock",
          targetType: "sudo",
          targetName: "session",
          scope: "global",
          outcome: "allowed",
          detail: `ttl=${ttlSeconds}s`,
        });
        return yield* toSudoConfig(state.sudo);
      }),
    );
  });

  const executeSudo: VaultService["Service"]["executeSudo"] = Effect.fn("VaultService.executeSudo")(
    function* (input, actorCtx = { actor: "agent" }) {
      const classification = classifySudoCommand(input.command, input.args);
      if (classification.blockedReason !== null) {
        yield* appendAudit({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: "sudo.execute",
          targetType: "sudo",
          targetName: input.command,
          scope: "global",
          outcome: "denied",
          detail: classification.blockedReason,
        });
        return yield* vaultError("sudo_blocked", classification.blockedReason);
      }

      const prepared = yield* lock.withPermit(
        Effect.gen(function* () {
          const state = yield* readStateUnlocked();
          if (!state.sudo.enabled) {
            return yield* vaultError(
              "sudo_blocked",
              "Managed Sudo is disabled. Enable it in Settings -> Secrets.",
            );
          }
          if (
            state.sudo.allowedCommands.length > 0 &&
            !state.sudo.allowedCommands.includes(input.command)
          ) {
            return yield* vaultError(
              "sudo_blocked",
              `Command '${input.command}' is not in the Managed Sudo allowlist.`,
            );
          }
          if (
            state.sudo.requireApprovalForHighRisk &&
            classification.commandClass === "system_modify" &&
            actorCtx.actor !== "user"
          ) {
            const grantCheck = yield* consumeGrantUnlocked(state, {
              targetType: "sudo",
              targetKey: input.command,
              action: "execute",
              threadId: actorCtx.threadId,
            });
            if (!grantCheck.granted) {
              return yield* vaultError(
                "approval_required",
                `High-risk sudo command '${input.command}' requires a temporary grant in Settings -> Secrets.`,
              );
            }
          }
          const session = yield* activeSudoSession();
          if (session === null) {
            return yield* vaultError(
              "sudo_locked",
              "Managed Sudo session is locked or expired. Unlock it in Settings -> Secrets.",
            );
          }
          const password = yield* decryptRecordValue(
            session.envelope,
            "harpia-vault:v1:sudo:session",
          );
          const childEnv = stripVaultShimsFromEnv(
            sanitizeChildEnv(process.env, state.shield.envSanitizationTier),
          );
          const scrubTargets = yield* collectAllScrubTargets(state, [
            { name: "SUDO_PASSWORD", value: password },
          ]);
          return { password, childEnv, scrubTargets };
        }),
      );

      const passwordBuf = Buffer.from(`${prepared.password}\n`, "utf8");
      const result = yield* spawnProcess({
        command: "sudo",
        args: ["-S", "-p", "", "--", input.command, ...input.args],
        cwd: input.cwd,
        env: prepared.childEnv,
        timeoutMs: input.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
        stdinData: passwordBuf.toString("utf8"),
      }).pipe(Effect.ensuring(Effect.sync(() => zeroize(passwordBuf))));

      const scrubbedStdout = scrubText(result.stdout, prepared.scrubTargets);
      const scrubbedStderr = scrubText(result.stderr, prepared.scrubTargets);
      const redactedCount = scrubbedStdout.redactedCount + scrubbedStderr.redactedCount;

      yield* appendAudit({
        actor: actorCtx.actor,
        threadId: actorCtx.threadId,
        action: "sudo.execute",
        targetType: "sudo",
        targetName: input.command,
        scope: "global",
        outcome: result.exitCode === 0 && !result.timedOut ? "allowed" : "error",
        detail: `class=${classification.commandClass} exit=${result.exitCode}`,
      });

      return {
        exitCode: result.exitCode,
        stdout: scrubbedStdout.text,
        stderr: scrubbedStderr.text,
        timedOut: result.timedOut,
        commandClass: classification.commandClass,
        redactedCount,
      } satisfies VaultExecuteSudoResult;
    },
  );

  const createGrant: VaultService["Service"]["createGrant"] = Effect.fn("VaultService.createGrant")(
    function* (input, actorCtx = { actor: "user" }) {
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const state = yield* readStateUnlocked();
          const nowMs = yield* Clock.currentTimeMillis;
          const ttlSeconds = input.ttlSeconds ?? 300;
          const grant: StoredGrantRecord = {
            id: VaultGrantId.make(yield* newId("vgrt")),
            ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
            targetType: input.targetType,
            targetKey:
              input.targetType === "shield_path" && input.targetKey !== "*"
                ? path.resolve(input.targetKey)
                : input.targetKey,
            action: input.action,
            singleUse: input.singleUse ?? true,
            createdAt: formatIsoFromMs(nowMs),
            expiresAt: formatIsoFromMs(nowMs + ttlSeconds * 1000),
            consumedAt: null,
          };
          const liveGrants = state.grants.filter(
            (existing) => existing.consumedAt === null && Date.parse(existing.expiresAt) > nowMs,
          );
          yield* writeStateUnlocked({ ...state, grants: [...liveGrants, grant] });
          yield* appendAuditUnlocked({
            actor: actorCtx.actor,
            threadId: actorCtx.threadId,
            action: "grant.create",
            targetType: grant.targetType,
            targetName: grant.targetKey,
            scope: grant.threadId ?? "global",
            outcome: "approved",
            detail: `action=${grant.action} ttl=${ttlSeconds}s singleUse=${grant.singleUse}`,
          });
          return grant satisfies VaultGrant;
        }),
      );
    },
  );

  const revokeGrant: VaultService["Service"]["revokeGrant"] = Effect.fn("VaultService.revokeGrant")(
    function* (input, actorCtx = { actor: "user" }) {
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const state = yield* readStateUnlocked();
          const target = state.grants.find((entry) => entry.id === input.id);
          if (target === undefined) return { revoked: false };
          yield* writeStateUnlocked({
            ...state,
            grants: state.grants.filter((entry) => entry.id !== input.id),
          });
          yield* appendAuditUnlocked({
            actor: actorCtx.actor,
            threadId: actorCtx.threadId,
            action: "grant.revoke",
            targetType: target.targetType,
            targetName: target.targetKey,
            scope: target.threadId ?? "global",
            outcome: "allowed",
          });
          return { revoked: true };
        }),
      );
    },
  );

  const listAudit: VaultService["Service"]["listAudit"] = Effect.fn("VaultService.listAudit")(
    function* (input) {
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const audit = yield* readAuditUnlocked();
          const limit = input.limit ?? 100;
          const sealedOk = yield* sealedAudit.verify().pipe(
            Effect.map((v) => v.valid),
            Effect.orElseSucceed(() => false),
          );
          return {
            totalEntries: audit.entries.length,
            chainValid: verifyAuditChain(audit.entries) && sealedOk,
            entries: audit.entries.slice(-limit).toReversed(),
          } satisfies VaultListAuditResult;
        }),
      );
    },
  );

  const resolveReference: VaultService["Service"]["resolveReference"] = Effect.fn(
    "VaultService.resolveReference",
  )(function* (reference) {
    const trimmed = reference.trim();
    if (!trimmed.startsWith("vault://")) return undefined;
    const body = trimmed.slice("vault://".length);
    const parts = body.split("/").filter((segment) => segment.length > 0);
    if (parts.length === 0) return undefined;
    return yield* lock
      .withPermit(
        Effect.gen(function* () {
          const state = yield* readStateUnlocked();
          if (parts.length === 1) {
            const match = state.secrets.find(
              (entry) => entry.scope === "global" && entry.name === parts[0],
            );
            if (match === undefined) return undefined;
            return yield* decryptRecordValue(match.envelope, `harpia-vault:v1:secret:${match.id}`);
          }
          const scope = parts[0];
          const name = parts.at(-1)!;
          const scopeKey = parts.length > 2 ? parts.slice(1, -1).join("/") : null;
          const match = state.secrets.find(
            (entry) =>
              entry.scope === scope &&
              entry.name === name &&
              (scope === "global" || entry.scopeKey === scopeKey),
          );
          if (match === undefined) return undefined;
          return yield* decryptRecordValue(match.envelope, `harpia-vault:v1:secret:${match.id}`);
        }),
      )
      .pipe(Effect.orElseSucceed(() => undefined));
  });

  const rotateKey: VaultService["Service"]["rotateKey"] = Effect.fn("VaultService.rotateKey")(
    function* (actor) {
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const previousStateRaw = yield* secretStore
            .get(STATE_STORE_NAME)
            .pipe(
              Effect.mapError((cause) =>
                vaultError("crypto_error", `Failed reading vault state: ${cause.message}`),
              ),
            );
          const previousWebAuthRaw = yield* secretStore
            .get(WEBAUTH_STORE_NAME)
            .pipe(
              Effect.mapError((cause) =>
                vaultError("crypto_error", `Failed reading vault webauth state: ${cause.message}`),
              ),
            );
          const state = yield* readStateUnlocked();
          const webAuth = yield* readWebAuthUnlocked();
          const rotated = yield* keyring.rotateKey();
          let reencryptedCount = 0;

          const nextSecrets: Array<StoredSecretRecord> = [];
          for (const secret of state.secrets) {
            const aad = `harpia-vault:v1:secret:${secret.id}`;
            const plain = yield* decryptRecordValue(secret.envelope, aad);
            const nextEnvelope = yield* encryptRecordValue(plain, aad);
            nextSecrets.push({ ...secret, envelope: nextEnvelope, updatedAt: rotated.rotatedAt });
            reencryptedCount += 1;
          }

          const nextApiKeys: Array<StoredApiKeyRecord> = [];
          for (const apiKey of state.apiKeys) {
            const aad = `harpia-vault:v1:api_key:${apiKey.id}`;
            const plain = yield* decryptRecordValue(apiKey.envelope, aad);
            const nextEnvelope = yield* encryptRecordValue(plain, aad);
            nextApiKeys.push({ ...apiKey, envelope: nextEnvelope, updatedAt: rotated.rotatedAt });
            reencryptedCount += 1;
          }

          const nextCliProfiles: Array<StoredCliProfileRecord> = [];
          for (const profile of state.cliProfiles) {
            const nextInline: Record<string, VaultEncryptedEnvelope> = {};
            for (const [k, env] of Object.entries(profile.inlineEnvelopes)) {
              const aad = `harpia-vault:v1:cli:${profile.id}:${k}`;
              const plain = yield* decryptRecordValue(env, aad);
              nextInline[k] = yield* encryptRecordValue(plain, aad);
              reencryptedCount += 1;
            }
            nextCliProfiles.push({
              ...profile,
              inlineEnvelopes: nextInline,
              updatedAt: rotated.rotatedAt,
            });
          }

          const nextWebCredentials: Array<StoredWebCredentialRecord> = [];
          for (const cred of webAuth.webCredentials) {
            const passwordAad = `harpia-vault:v1:web_cred:${cred.id}:password`;
            const totpAad = `harpia-vault:v1:web_cred:${cred.id}:totp`;
            let nextPasswordEnvelope = cred.passwordEnvelope;
            if (cred.passwordEnvelope !== null) {
              const plain = yield* decryptRecordValue(cred.passwordEnvelope, passwordAad);
              nextPasswordEnvelope = yield* encryptRecordValue(plain, passwordAad);
              reencryptedCount += 1;
            }
            let nextTotpEnvelope = cred.totpSecretEnvelope;
            if (cred.totpSecretEnvelope !== null) {
              const plain = yield* decryptRecordValue(cred.totpSecretEnvelope, totpAad);
              nextTotpEnvelope = yield* encryptRecordValue(plain, totpAad);
              reencryptedCount += 1;
            }
            nextWebCredentials.push({
              ...cred,
              passwordEnvelope: nextPasswordEnvelope,
              totpSecretEnvelope: nextTotpEnvelope,
              updatedAt: rotated.rotatedAt,
            });
          }

          const nextPasskeys: Array<StoredPasskeyRecord> = [];
          for (const pk of webAuth.passkeys) {
            const aad = `harpia-vault:v1:passkey:${pk.id}`;
            const plain = yield* decryptRecordValue(pk.privateKeyEnvelope, aad);
            const nextEnvelope = yield* encryptRecordValue(plain, aad);
            nextPasskeys.push({
              ...pk,
              privateKeyEnvelope: nextEnvelope,
            });
            reencryptedCount += 1;
          }

          yield* writeStateUnlocked({
            ...state,
            secrets: nextSecrets,
            apiKeys: nextApiKeys,
            cliProfiles: nextCliProfiles,
          });

          const shouldWriteWebAuth =
            Option.isSome(previousWebAuthRaw) ||
            nextWebCredentials.length > 0 ||
            nextPasskeys.length > 0;
          if (shouldWriteWebAuth) {
            yield* writeWebAuthUnlocked({
              ...webAuth,
              webCredentials: nextWebCredentials,
              passkeys: nextPasskeys,
            }).pipe(
              Effect.catch((writeErr) =>
                Effect.gen(function* () {
                  if (Option.isSome(previousStateRaw)) {
                    yield* secretStore
                      .set(STATE_STORE_NAME, previousStateRaw.value)
                      .pipe(Effect.ignore);
                  } else {
                    yield* secretStore.remove(STATE_STORE_NAME).pipe(Effect.ignore);
                  }
                  cachedScrubTargets = null;
                  return yield* writeErr;
                }),
              ),
            );
          }

          yield* appendAuditUnlocked({
            actor: actor?.actor ?? "user",
            threadId: actor?.threadId,
            action: "vault.key.rotated",
            targetType: "keyring",
            targetName: rotated.newKeyId,
            scope: "global",
            outcome: "allowed",
            detail: `Rotated from ${rotated.previousKeyId} to ${rotated.newKeyId} (${reencryptedCount} records re-encrypted with ${rotated.suite})`,
          });

          return {
            previousKeyId: rotated.previousKeyId,
            newKeyId: rotated.newKeyId,
            reencryptedCount,
            suite: rotated.suite,
            rotatedAt: rotated.rotatedAt,
          } satisfies VaultRotateKeyResult;
        }),
      );
    },
  );

  const getScrubTargets: VaultService["Service"]["getScrubTargets"] = Effect.fn(
    "VaultService.getScrubTargets",
  )(function* () {
    if (cachedScrubTargets !== null) {
      return cachedScrubTargets;
    }
    return yield* lock.withPermit(
      Effect.gen(function* () {
        if (cachedScrubTargets !== null) {
          return cachedScrubTargets;
        }
        const state = yield* readStateUnlocked();
        const targets = yield* collectAllScrubTargets(state);
        cachedScrubTargets = targets;
        return targets;
      }),
    );
  });

  const scrubTextWithVault: VaultService["Service"]["scrubText"] = Effect.fn(
    "VaultService.scrubText",
  )(function* (text) {
    if (text.length === 0) {
      return { text, redactedCount: 0 } satisfies ScrubResult;
    }
    const targets = yield* getScrubTargets();
    return scrubText(text, targets);
  });

  const discoverLocalClis: VaultService["Service"]["discoverLocalClis"] = Effect.fn(
    "VaultService.discoverLocalClis",
  )(function* () {
    const existingProfiles = yield* lock.withPermit(
      Effect.gen(function* () {
        const state = yield* readStateUnlocked();
        return state.cliProfiles.map((record) => toCliProfileMetadata(record));
      }),
    );
    return yield* discoverLocalClisFromHost({ existingProfiles }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  });

  const previewTotpCode: VaultService["Service"]["previewTotpCode"] = Effect.fn(
    "VaultService.previewTotpCode",
  )(function* (input, actorCtx = { actor: "user" }) {
    const nowMs = yield* Clock.currentTimeMillis;
    const totpSecret = yield* lock.withPermit(
      Effect.gen(function* () {
        const webAuth = yield* readWebAuthUnlocked();
        const cred = webAuth.webCredentials.find((entry) => entry.profileId === input.profileId);
        if (cred === undefined || cred.totpSecretEnvelope === null) {
          return yield* vaultError(
            "not_found",
            "No Authenticator app 2FA key is saved for this CLI profile.",
          );
        }
        const secret = yield* decryptRecordValue(
          cred.totpSecretEnvelope,
          `harpia-vault:v1:web_cred:${cred.id}:totp`,
        );
        yield* appendAuditUnlocked({
          actor: actorCtx.actor,
          threadId: actorCtx.threadId,
          action: "web_credential.totp_preview",
          targetType: "cli_profile",
          targetName: input.profileId,
          scope: "global",
          outcome: "allowed",
          detail: "Generated 6-digit TOTP preview code",
        });
        return secret;
      }),
    );

    const periodSeconds = 30;
    const code = yield* Effect.try({
      try: () => generateTotp(totpSecret, { nowMs, periodSeconds }),
      catch: (err) =>
        vaultError(
          "invalid_request",
          `Invalid saved Authenticator key: ${err instanceof Error ? err.message : String(err)}`,
        ),
    });
    const elapsedSeconds = Math.floor(nowMs / 1000) % periodSeconds;
    const expiresInSeconds = Math.max(1, periodSeconds - elapsedSeconds);
    return {
      code,
      expiresInSeconds,
      periodSeconds,
    };
  });

  return VaultService.of({
    keyBackend,
    getSnapshot,
    getMcpStatus,
    upsertSecret,
    deleteSecret,
    revealSecret,
    importDotEnv,
    upsertApiKey,
    deleteApiKey,
    executeHttp,
    upsertCliProfile,
    deleteCliProfile,
    discoverLocalClis,
    previewTotpCode,
    upsertWebCredential,
    deleteWebCredential,
    revokePasskey,
    deletePasskey,
    resolveCliProfileForSso,
    resolveWebAuthMaterialInternal,
    saveRegisteredPasskeyInternal,
    updatePasskeySignCounterInternal,
    recordSsoAuditInternal,
    runCli,
    runWithSecrets,
    updateShieldConfig,
    checkShieldPath,
    updateSudoConfig,
    setSudoPassword,
    executeSudo,
    createGrant,
    revokeGrant,
    listAudit,
    rotateKey,
    resolveReference,
    getScrubTargets,
    scrubText: scrubTextWithVault,
    syncCliShims: Effect.fn("VaultService.syncCliShims")(function* (shimDir: string) {
      return yield* lock
        .withPermit(
          Effect.gen(function* () {
            registeredShimDir = shimDir;
            const state = yield* readStateUnlocked();
            return syncCliShimsBestEffort(state.cliProfiles);
          }),
        )
        .pipe(Effect.orElseSucceed(() => []));
    }),
  });
});

export const layer: Layer.Layer<
  VaultService,
  VaultOperationError,
  | ServerSecretStore.ServerSecretStore
  | SecureRandom.SecureRandom
  | Path.Path
  | FileSystem.FileSystem
> = Layer.effect(VaultService, make);
