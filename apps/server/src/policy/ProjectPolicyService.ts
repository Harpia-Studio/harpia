import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  HybridSignature,
  PeerGuardConfig,
  PolicyApprovalId,
  PolicyApprovalRequest,
  PolicyAuditEntry,
  PolicyAuditId,
  type PolicyDecideApprovalInput,
  type PolicyDeleteRuleInput,
  type PolicyEvaluateActionInput,
  type PolicyEvaluationResult,
  type PolicyGuardHookEntry,
  type PolicyGuardHookInput,
  type PolicyGuardHookKind,
  type PolicyGuardHookRepoStatus,
  type PolicyGuardHookStatus,
  type PolicyIntegrityStatus,
  PolicyRule,
  PolicyRuleId,
  type PolicySnapshot,
  type PolicyUpdatePeerGuardInput,
  type PolicyUpsertRuleInput,
  ProjectPolicyError,
  SecuritySigningAlgorithm,
} from "@harpia/contracts";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { expandHomePath } from "../os-jank.ts";
import { KeyringService } from "../security/KeyringService.ts";
import { SealedAuditService } from "../security/SealedAuditService.ts";
import { DEFAULT_PEER_GUARD_CONFIG, evaluateProjectPolicy } from "./ProjectPolicyEngine.ts";

const STORE_KEY = "project-policy-v1";
const APPROVAL_TTL_MS = 15 * 60 * 1000;
const MAX_APPROVALS = 100;
const MAX_AUDIT_ENTRIES = 200;

export const HARPIA_POLICY_GUARD_HOOK_MARKER = "# HARPIA-POLICY-GUARD-HOOK-V1";
export const HARPIA_POLICY_GUARD_BLOCK_BEGIN = "# BEGIN HARPIA-POLICY-GUARD-V1";
export const HARPIA_POLICY_GUARD_BLOCK_END = "# END HARPIA-POLICY-GUARD-V1";
const HARPIA_POLICY_GUARD_SHIM_MARKER = "# HARPIA-POLICY-GUARD-SHIM-V1";
const HARPIA_MANAGED_HOOKS_DIRNAME = "harpia-hooks";
const HARPIA_ORIGINAL_HOOKS_PATH_CONFIG = "harpia.originalHooksPath";

export const ALL_GUARD_HOOK_KINDS: readonly PolicyGuardHookKind[] = [
  "pre-push",
  "pre-commit",
  "post-merge",
];

const POSIX_SHELL_SHEBANG_RE =
  /^#!\s*(?:\/(?:usr\/)?bin\/(?:sh|bash)|\/usr\/bin\/env\s+(?:sh|bash))(?:\s+.*)?$/;

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const GUARD_HOOK_BLOCKS: Readonly<Record<PolicyGuardHookKind, string>> = {
  "pre-push": [
    HARPIA_POLICY_GUARD_BLOCK_BEGIN,
    HARPIA_POLICY_GUARD_HOOK_MARKER,
    "# Managed by Harpia Project Policy & Guardrails.",
    "# Blocks destructive non-fast-forward (force) pushes while allowing normal pushes.",
    "# Set HARPIA_ALLOW_PROTECTED_PUSH=1 to intentionally bypass for a single push.",
    'if [ "${HARPIA_ALLOW_PROTECTED_PUSH:-0}" != "1" ]; then',
    '  _harpia_stdin="$(mktemp)"',
    "  trap 'rm -f \"$_harpia_stdin\"' EXIT",
    '  cat > "$_harpia_stdin"',
    "  while read -r local_ref local_sha remote_ref remote_sha; do",
    '    if [ "$remote_sha" != "0000000000000000000000000000000000000000" ] && [ -n "$remote_sha" ] && [ -n "$local_sha" ]; then',
    '      if ! git merge-base --is-ancestor "$remote_sha" "$local_sha" 2>/dev/null; then',
    '        echo "Harpia Policy Guard: non-fast-forward (force) push to $remote_ref is blocked. Set HARPIA_ALLOW_PROTECTED_PUSH=1 to override." >&2',
    "        exit 1",
    "      fi",
    "    fi",
    '  done < "$_harpia_stdin"',
    '  exec < "$_harpia_stdin"',
    "fi",
    HARPIA_POLICY_GUARD_BLOCK_END,
  ].join("\n"),
  "pre-commit": [
    HARPIA_POLICY_GUARD_BLOCK_BEGIN,
    HARPIA_POLICY_GUARD_HOOK_MARKER,
    "# Managed by Harpia Project Policy & Guardrails.",
    "# Blocks AI agent commits in the primary checkout so agents work in isolated worktrees.",
    "# Set HARPIA_ALLOW_PROTECTED_COMMIT=1 to intentionally bypass for a single commit.",
    'if [ "${HARPIA_ALLOW_PROTECTED_COMMIT:-0}" != "1" ] && [ "${HARPIA_AGENT_SESSION:-0}" = "1" ]; then',
    '  _harpia_git_dir="$(git rev-parse --git-dir 2>/dev/null || true)"',
    '  _harpia_common_dir="$(git rev-parse --git-common-dir 2>/dev/null || true)"',
    "  _harpia_is_primary=0",
    '  if [ -n "$_harpia_git_dir" ] && [ -n "$_harpia_common_dir" ]; then',
    '    _harpia_git_abs="$(cd "$_harpia_git_dir" 2>/dev/null && pwd -P || true)"',
    '    _harpia_common_abs="$(cd "$_harpia_common_dir" 2>/dev/null && pwd -P || true)"',
    '    if [ -n "$_harpia_git_abs" ] && [ "$_harpia_git_abs" = "$_harpia_common_abs" ]; then',
    "      _harpia_is_primary=1",
    "    fi",
    "  fi",
    '  if [ "$_harpia_is_primary" = "1" ]; then',
    '    echo "Harpia Policy Guard: agent commits in the primary checkout are blocked. Move to an isolated worktree using harpia_worktree_handoff and land with harpia_worktree_land, or set HARPIA_ALLOW_PROTECTED_COMMIT=1 to override." >&2',
    "    exit 1",
    "  fi",
    "fi",
    HARPIA_POLICY_GUARD_BLOCK_END,
  ].join("\n"),
  "post-merge": [
    HARPIA_POLICY_GUARD_BLOCK_BEGIN,
    HARPIA_POLICY_GUARD_HOOK_MARKER,
    "# Managed by Harpia Project Policy & Guardrails.",
    "if command -v harpia >/dev/null 2>&1; then",
    "  (harpia policy cleanup-sweep </dev/null >/dev/null 2>&1 &)",
    "elif command -v harpia >/dev/null 2>&1; then",
    "  (harpia policy cleanup-sweep </dev/null >/dev/null 2>&1 &)",
    "fi",
    ":",
    HARPIA_POLICY_GUARD_BLOCK_END,
  ].join("\n"),
};

function renderStandaloneHook(kind: PolicyGuardHookKind): string {
  return `#!/bin/sh\n${GUARD_HOOK_BLOCKS[kind]}\nexit 0\n`;
}

type WrapperOriginalHookTarget =
  | { readonly kind: "relative"; readonly hooksPath: string; readonly hookName: string }
  | { readonly kind: "absolute"; readonly hookPath: string };

function renderWrapperOriginalLines(target: WrapperOriginalHookTarget): ReadonlyArray<string> {
  if (target.kind === "relative") {
    const normalizedHooksPath = target.hooksPath.replaceAll("\\", "/").replace(/\/+$/, "");
    const relPath =
      normalizedHooksPath.length > 0
        ? `${normalizedHooksPath}/${target.hookName}`
        : target.hookName;
    return [
      '_harpia_top="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"',
      `_harpia_orig="\${_harpia_top%/}/"${shellSingleQuote(relPath)}`,
    ];
  }
  return [`_harpia_orig=${shellSingleQuote(target.hookPath)}`];
}

function renderWrapperChainedHook(
  kind: PolicyGuardHookKind,
  originalHook: WrapperOriginalHookTarget,
): string {
  return [
    "#!/bin/sh",
    GUARD_HOOK_BLOCKS[kind],
    ...renderWrapperOriginalLines(originalHook),
    'if [ -x "$_harpia_orig" ]; then',
    '  "$_harpia_orig" "$@"',
    "  exit $?",
    "fi",
    "exit 0",
    "",
  ].join("\n");
}

function renderPassThroughShim(originalHook: WrapperOriginalHookTarget): string {
  return [
    "#!/bin/sh",
    HARPIA_POLICY_GUARD_SHIM_MARKER,
    ...renderWrapperOriginalLines(originalHook),
    'if [ -x "$_harpia_orig" ]; then',
    '  "$_harpia_orig" "$@"',
    "  exit $?",
    "fi",
    "exit 0",
    "",
  ].join("\n");
}

function stripManagedBlockFromHook(
  rawBytes: Uint8Array,
):
  | { readonly action: "unchanged" }
  | { readonly action: "delete" }
  | { readonly action: "write"; readonly content: string } {
  if (rawBytes.includes(0)) {
    return { action: "unchanged" };
  }
  const normalizedText = new TextDecoder().decode(rawBytes).replaceAll("\r\n", "\n");
  const beginIdx = normalizedText.indexOf(HARPIA_POLICY_GUARD_BLOCK_BEGIN);
  const endIdx =
    beginIdx >= 0 ? normalizedText.indexOf(HARPIA_POLICY_GUARD_BLOCK_END, beginIdx) : -1;
  if (beginIdx < 0 || endIdx <= beginIdx) {
    if (normalizedText.includes(HARPIA_POLICY_GUARD_HOOK_MARKER)) {
      return { action: "delete" };
    }
    return { action: "unchanged" };
  }
  const afterEnd = endIdx + HARPIA_POLICY_GUARD_BLOCK_END.length;
  const trailingStart = normalizedText[afterEnd] === "\n" ? afterEnd + 1 : afterEnd;
  const stripped = normalizedText.slice(0, beginIdx) + normalizedText.slice(trailingStart);
  const meaningfulLines = stripped
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) => line.length > 0 && !line.startsWith("#!") && line !== "exit 0" && line !== ":",
    );
  if (meaningfulLines.length === 0) {
    return { action: "delete" };
  }
  return {
    action: "write",
    content: stripped.endsWith("\n") ? stripped : `${stripped}\n`,
  };
}

function parseCoreHooksPathFromGitConfig(configText: string): string | null {
  let inCoreSection = false;
  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) {
      continue;
    }
    if (line.startsWith("[")) {
      inCoreSection = /^\[core\]$/i.test(line);
      continue;
    }
    if (!inCoreSection) {
      continue;
    }
    const match = /^hookspath\s*=\s*(.+)$/i.exec(line);
    if (match?.[1]) {
      const value = match[1]
        .trim()
        .replace(/^"(.*)"$/, "$1")
        .trim();
      if (value.length > 0) {
        return value;
      }
    }
  }
  return null;
}

function inspectHookBytes(
  rawBytes: Uint8Array,
  kind: PolicyGuardHookKind,
): { readonly managedByHarpia: boolean; readonly upToDate: boolean } {
  if (rawBytes.includes(0)) {
    return { managedByHarpia: false, upToDate: false };
  }
  const text = new TextDecoder().decode(rawBytes);
  const expectedBlock = GUARD_HOOK_BLOCKS[kind];
  const beginIdx = text.indexOf(HARPIA_POLICY_GUARD_BLOCK_BEGIN);
  const endIdx = beginIdx >= 0 ? text.indexOf(HARPIA_POLICY_GUARD_BLOCK_END, beginIdx) : -1;
  if (beginIdx >= 0 && endIdx > beginIdx) {
    const existingBlock = text.slice(beginIdx, endIdx + HARPIA_POLICY_GUARD_BLOCK_END.length);
    return {
      managedByHarpia: true,
      upToDate: existingBlock === expectedBlock && !text.includes("\r"),
    };
  }
  if (text.includes(HARPIA_POLICY_GUARD_HOOK_MARKER)) {
    return { managedByHarpia: true, upToDate: false };
  }
  return { managedByHarpia: false, upToDate: false };
}

function buildInstalledHookContent(input: {
  readonly kind: PolicyGuardHookKind;
  readonly hookPath: string;
  readonly existingBytes: Uint8Array | null;
  readonly force: boolean;
}):
  | { readonly ok: true; readonly content: string }
  | { readonly ok: false; readonly detail: string } {
  const { kind, hookPath, existingBytes, force } = input;
  if (existingBytes === null || force) {
    return { ok: true, content: renderStandaloneHook(kind) };
  }
  if (existingBytes.includes(0)) {
    return {
      ok: false,
      detail: `An existing binary ${kind} hook already exists at ${hookPath}. Pass force=true to overwrite it.`,
    };
  }
  const normalizedText = new TextDecoder().decode(existingBytes).replaceAll("\r\n", "\n");
  const expectedBlock = GUARD_HOOK_BLOCKS[kind];
  const beginIdx = normalizedText.indexOf(HARPIA_POLICY_GUARD_BLOCK_BEGIN);
  const endIdx =
    beginIdx >= 0 ? normalizedText.indexOf(HARPIA_POLICY_GUARD_BLOCK_END, beginIdx) : -1;
  if (beginIdx >= 0 && endIdx > beginIdx) {
    const updated =
      normalizedText.slice(0, beginIdx) +
      expectedBlock +
      normalizedText.slice(endIdx + HARPIA_POLICY_GUARD_BLOCK_END.length);
    return {
      ok: true,
      content: updated.endsWith("\n") ? updated : `${updated}\n`,
    };
  }
  if (normalizedText.includes(HARPIA_POLICY_GUARD_HOOK_MARKER)) {
    return { ok: true, content: renderStandaloneHook(kind) };
  }
  const newlineIdx = normalizedText.indexOf("\n");
  const firstLine = (newlineIdx >= 0 ? normalizedText.slice(0, newlineIdx) : normalizedText).trim();
  if (!POSIX_SHELL_SHEBANG_RE.test(firstLine)) {
    return {
      ok: false,
      detail: `An existing non-POSIX ${kind} hook already exists at ${hookPath}. Pass force=true to overwrite it.`,
    };
  }
  const rest = newlineIdx >= 0 ? normalizedText.slice(newlineIdx + 1) : "";
  const chained = `${firstLine}\n${expectedBlock}\n${rest}`;
  return {
    ok: true,
    content: chained.endsWith("\n") ? chained : `${chained}\n`,
  };
}

const PersistedApproval = Schema.Struct({
  ...PolicyApprovalRequest.fields,
  consumed: Schema.Boolean,
});
type PersistedApproval = typeof PersistedApproval.Type;

const PersistedPolicyState = Schema.Struct({
  version: Schema.Literal(1),
  rules: Schema.Array(PolicyRule),
  peerGuard: PeerGuardConfig,
  approvals: Schema.Array(PersistedApproval),
  audit: Schema.Array(PolicyAuditEntry),
});
type PersistedPolicyState = typeof PersistedPolicyState.Type;

const SignedPolicyEnvelope = Schema.Struct({
  v: Schema.Literal(2),
  payload: Schema.String,
  keyId: Schema.String,
  signingAlg: SecuritySigningAlgorithm,
  signature: HybridSignature,
});
type SignedPolicyEnvelope = typeof SignedPolicyEnvelope.Type;

const decodeSignedEnvelope = Schema.decodeUnknownEffect(
  Schema.fromJsonString(SignedPolicyEnvelope),
);
const encodeSignedEnvelope = Schema.encodeEffect(Schema.fromJsonString(SignedPolicyEnvelope));

const decodePersistedState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedPolicyState),
);
const encodePersistedState = Schema.encodeEffect(Schema.fromJsonString(PersistedPolicyState));

const EMPTY_STATE: PersistedPolicyState = {
  version: 1,
  rules: [],
  peerGuard: DEFAULT_PEER_GUARD_CONFIG,
  approvals: [],
  audit: [],
};

const isoFromMillis = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

const parseMillisOrZero = (iso: string): number => {
  const parsed = DateTime.make(iso);
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : 0;
};

const toPublicApproval = (approval: PersistedApproval): PolicyApprovalRequest => ({
  id: approval.id,
  actionKind: approval.actionKind,
  target: approval.target,
  ...(approval.detail === undefined ? {} : { detail: approval.detail }),
  projectId: approval.projectId,
  threadId: approval.threadId,
  actor: approval.actor,
  status: approval.status,
  singleUse: approval.singleUse,
  createdAt: approval.createdAt,
  expiresAt: approval.expiresAt,
  decidedAt: approval.decidedAt,
  decidedBy: approval.decidedBy,
});

const expireStaleApprovals = (
  approvals: readonly PersistedApproval[],
  nowMs: number,
): readonly PersistedApproval[] =>
  approvals.map((entry) => {
    if (entry.status === "pending" && parseMillisOrZero(entry.expiresAt) <= nowMs) {
      return { ...entry, status: "expired" as const };
    }
    return entry;
  });

const buildSnapshot = (
  state: PersistedPolicyState,
  nowMs: number,
  integrity: PolicyIntegrityStatus,
): PolicySnapshot => {
  const refreshed = expireStaleApprovals(state.approvals, nowMs);
  const pendingApprovals = refreshed
    .filter((item) => item.status === "pending")
    .map(toPublicApproval);
  const recentApprovals = refreshed
    .filter((item) => item.status !== "pending")
    .slice(0, 30)
    .map(toPublicApproval);

  return {
    rules: state.rules,
    peerGuard: state.peerGuard,
    pendingApprovals,
    recentApprovals,
    recentAudit: state.audit.slice(0, 50),
    integrity,
  };
};

export interface ProjectPolicyServiceShape {
  readonly getSnapshot: () => Effect.Effect<PolicySnapshot, ProjectPolicyError>;
  readonly upsertRule: (
    input: PolicyUpsertRuleInput,
  ) => Effect.Effect<PolicySnapshot, ProjectPolicyError>;
  readonly deleteRule: (
    input: PolicyDeleteRuleInput,
  ) => Effect.Effect<PolicySnapshot, ProjectPolicyError>;
  readonly updatePeerGuard: (
    input: PolicyUpdatePeerGuardInput,
  ) => Effect.Effect<PolicySnapshot, ProjectPolicyError>;
  readonly evaluateAction: (
    input: PolicyEvaluateActionInput,
  ) => Effect.Effect<PolicyEvaluationResult, ProjectPolicyError>;
  readonly decideApproval: (
    input: PolicyDecideApprovalInput,
    decidedBy?: string,
  ) => Effect.Effect<PolicySnapshot, ProjectPolicyError>;
  readonly checkGuardHook: (
    input: PolicyGuardHookInput,
  ) => Effect.Effect<PolicyGuardHookStatus, ProjectPolicyError>;
  readonly installGuardHook: (
    input: PolicyGuardHookInput,
  ) => Effect.Effect<PolicyGuardHookStatus, ProjectPolicyError>;
  readonly uninstallGuardHook: (
    input: PolicyGuardHookInput,
  ) => Effect.Effect<PolicyGuardHookStatus, ProjectPolicyError>;
}

export class ProjectPolicyService extends Context.Service<
  ProjectPolicyService,
  ProjectPolicyServiceShape
>()("harpia/policy/ProjectPolicyService") {}

const make = Effect.gen(function* () {
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const spawnerOption = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const lock = Semaphore.makeUnsafe(1);

  const ambientKeyring = yield* Effect.serviceOption(KeyringService);
  const keyring = Option.isSome(ambientKeyring)
    ? ambientKeyring.value
    : yield* KeyringService.make.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectPolicyError({
              code: "storage_error",
              detail: `Unable to initialize security keyring: ${cause.message}`,
            }),
        ),
      );

  const ambientSealedAudit = yield* Effect.serviceOption(SealedAuditService);
  const sealedAudit = Option.isSome(ambientSealedAudit)
    ? ambientSealedAudit.value
    : yield* SealedAuditService.make.pipe(Effect.provideService(KeyringService, keyring));

  const readStateWithIntegrity = Effect.fn("ProjectPolicyService.readState")(function* () {
    const raw = yield* secretStore.get(STORE_KEY).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectPolicyError({
            code: "storage_error",
            detail: `Unable to read policy state: ${cause.message}`,
          }),
      ),
    );
    if (Option.isNone(raw)) {
      const status = yield* keyring.getStatus().pipe(Effect.orElseSucceed(() => null));
      return {
        state: EMPTY_STATE,
        integrity: {
          signed: true,
          valid: true,
          keyId: status?.activeKeyId ?? null,
          signingAlg: status?.signingAlgorithm ?? null,
        } satisfies PolicyIntegrityStatus,
      };
    }
    const text = new TextDecoder().decode(raw.value);
    const signedAttempt = yield* decodeSignedEnvelope(text).pipe(Effect.option);
    if (Option.isSome(signedAttempt)) {
      const env = signedAttempt.value;
      const sigOk = yield* keyring
        .verify(env.keyId, "policy-state", env.payload, env.signingAlg, env.signature)
        .pipe(Effect.orElseSucceed(() => false));
      if (!sigOk) {
        const reason =
          "Policy state hybrid signature verification failed (possible disk tampering).";
        yield* sealedAudit.appendBestEffort({
          domain: "policy",
          actor: "system",
          action: "policy.integrity.tampered",
          targetType: "policy_state",
          targetName: STORE_KEY,
          outcome: "denied",
          detail: reason,
        });
        return {
          state: EMPTY_STATE,
          integrity: {
            signed: true,
            valid: false,
            keyId: env.keyId,
            signingAlg: env.signingAlg,
            tamperedReason: reason,
          } satisfies PolicyIntegrityStatus,
        };
      }
      const state = yield* decodePersistedState(env.payload).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectPolicyError({
              code: "storage_error",
              detail: `Signed project policy payload is corrupted: ${String(cause)}`,
            }),
        ),
      );
      return {
        state,
        integrity: {
          signed: true,
          valid: true,
          keyId: env.keyId,
          signingAlg: env.signingAlg,
        } satisfies PolicyIntegrityStatus,
      };
    }

    const legacyState = yield* decodePersistedState(text).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Corrupted project policy state in secret store", { cause }),
      ),
      Effect.mapError(
        (cause) =>
          new ProjectPolicyError({
            code: "storage_error",
            detail: `Stored project policy state is corrupted: ${String(cause)}`,
          }),
      ),
    );
    const unsignedReason =
      "Stored project policy state is unsigned (possible downgrade or tampering).";
    yield* sealedAudit.appendBestEffort({
      domain: "policy",
      actor: "system",
      action: "policy.integrity.unsigned",
      targetType: "policy_state",
      targetName: STORE_KEY,
      outcome: "denied",
      detail: unsignedReason,
    });
    return {
      state: legacyState,
      integrity: {
        signed: false,
        valid: false,
        keyId: null,
        signingAlg: null,
        tamperedReason: unsignedReason,
      } satisfies PolicyIntegrityStatus,
    };
  });

  const writeState = Effect.fn("ProjectPolicyService.writeState")(function* (
    state: PersistedPolicyState,
  ) {
    const serialized = yield* encodePersistedState(state).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Failed to serialize project policy state", { cause }),
      ),
      Effect.mapError(
        (cause) =>
          new ProjectPolicyError({
            code: "storage_error",
            detail: `Unable to serialize project policy state: ${String(cause)}`,
          }),
      ),
    );
    const signed = yield* keyring.sign("policy-state", serialized).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectPolicyError({
            code: "storage_error",
            detail: `Unable to sign project policy state: ${cause.message}`,
          }),
      ),
    );
    const envelope: SignedPolicyEnvelope = {
      v: 2,
      payload: serialized,
      keyId: signed.keyId,
      signingAlg: signed.signingAlg,
      signature: signed.signature,
    };
    const encodedEnvelope = yield* encodeSignedEnvelope(envelope).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectPolicyError({
            code: "storage_error",
            detail: `Unable to encode signed policy envelope: ${String(cause)}`,
          }),
      ),
    );
    yield* secretStore.set(STORE_KEY, new TextEncoder().encode(encodedEnvelope)).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectPolicyError({
            code: "storage_error",
            detail: `Unable to persist policy state: ${cause.message}`,
          }),
      ),
    );
    return {
      signed: true,
      valid: true,
      keyId: signed.keyId,
      signingAlg: signed.signingAlg,
    } satisfies PolicyIntegrityStatus;
  });

  const runGitCommand = Effect.fn("ProjectPolicyService.runGitCommand")(function* (
    resolvedRepo: string,
    args: ReadonlyArray<string>,
  ) {
    if (Option.isNone(spawnerOption)) {
      return null;
    }
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawnerOption.value.spawn(
          ChildProcess.make("git", ["-C", resolvedRepo, ...args], {
            stdin: "ignore",
            stdout: "pipe",
            stderr: "ignore",
          }),
        );
        const [stdout, exitCode] = yield* Effect.all(
          [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
          { concurrency: 2 },
        );
        return { exitCode, stdout };
      }),
    ).pipe(Effect.orElseSucceed(() => null));
  });

  const readGitConfigValue = Effect.fn("ProjectPolicyService.readGitConfigValue")(function* (
    resolvedRepo: string,
    key: string,
  ) {
    const result = yield* runGitCommand(resolvedRepo, ["config", "--get", key]);
    if (result === null || result.exitCode !== 0) {
      return null;
    }
    const trimmed = result.stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  });

  const readConfiguredHooksPath = Effect.fn("ProjectPolicyService.readConfiguredHooksPath")(
    function* (resolvedRepo: string, gitConfigDir: string) {
      const fromGit = yield* readGitConfigValue(resolvedRepo, "core.hooksPath");
      if (fromGit !== null) {
        return fromGit;
      }
      const configPath = path.join(gitConfigDir, "config");
      const configText = yield* fs.readFileString(configPath).pipe(Effect.orElseSucceed(() => ""));
      return configText.length > 0 ? parseCoreHooksPathFromGitConfig(configText) : null;
    },
  );

  const expandConfiguredHooksDir = Effect.fn("ProjectPolicyService.expandConfiguredHooksDir")(
    function* (resolvedRepo: string, rawHooksPath: string) {
      const expanded = rawHooksPath.startsWith("~")
        ? yield* expandHomePath(rawHooksPath).pipe(
            Effect.provideService(Path.Path, path),
            Effect.orElseSucceed(() => rawHooksPath),
          )
        : rawHooksPath;
      return path.resolve(resolvedRepo, expanded);
    },
  );

  const canonicalizePath = Effect.fn("ProjectPolicyService.canonicalizePath")(function* (
    targetPath: string,
  ) {
    const resolved = path.resolve(targetPath);
    const direct = yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => null));
    if (direct !== null) {
      return direct;
    }
    let cursor = resolved;
    const missingSegments: Array<string> = [];
    for (let parent = path.dirname(cursor); parent !== cursor; parent = path.dirname(cursor)) {
      missingSegments.unshift(path.basename(cursor));
      cursor = parent;
      const ancestorReal = yield* fs.realPath(cursor).pipe(Effect.orElseSucceed(() => null));
      if (ancestorReal !== null) {
        return path.join(ancestorReal, ...missingSegments);
      }
    }
    return resolved;
  });

  const hasTrackedFilesInHooksDir = Effect.fn("ProjectPolicyService.hasTrackedFilesInHooksDir")(
    function* (resolvedRepo: string, resolvedHooksDir: string, gitCommonDir: string) {
      const [canonicalRepo, canonicalHooksDir, canonicalGitCommonDir] = yield* Effect.all([
        canonicalizePath(resolvedRepo),
        canonicalizePath(resolvedHooksDir),
        canonicalizePath(gitCommonDir),
      ]);
      if (
        canonicalHooksDir === canonicalGitCommonDir ||
        canonicalHooksDir.startsWith(`${canonicalGitCommonDir}${path.sep}`)
      ) {
        return false;
      }
      const candidateRoots = [canonicalRepo];
      if (path.basename(canonicalGitCommonDir) === ".git") {
        const primaryRoot = path.dirname(canonicalGitCommonDir);
        if (primaryRoot !== canonicalRepo) {
          candidateRoots.push(primaryRoot);
        }
      }
      for (const candidateRoot of candidateRoots) {
        const relative = path.relative(candidateRoot, canonicalHooksDir);
        if (relative.length === 0 || relative.startsWith("..") || path.isAbsolute(relative)) {
          continue;
        }
        const result = yield* runGitCommand(candidateRoot, ["ls-files", "--", relative]);
        if (result !== null && result.exitCode === 0 && result.stdout.trim().length > 0) {
          return true;
        }
      }
      return false;
    },
  );

  interface ResolvedGitHookTarget {
    readonly resolvedRepo: string;
    readonly gitCommonDir: string;
    readonly hooksDir: string;
    readonly managedWrapperDir: string;
    readonly usesManagedWrapper: boolean;
    readonly shouldWrapTrackedHooksDir: boolean;
    readonly configuredHooksPath: string | null;
    readonly originalHooksPath: string | null;
    readonly originalHooksDir: string | null;
  }

  const resolveGitHookTarget = Effect.fn("ProjectPolicyService.resolveGitHookTarget")(function* (
    repoPath: string,
  ): Effect.fn.Return<ResolvedGitHookTarget | null, ProjectPolicyError> {
    const resolvedRepo = path.resolve(repoPath);
    const dotGitPath = path.join(resolvedRepo, ".git");
    const exists = yield* fs.exists(dotGitPath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return null;
    }
    const stat = yield* fs.stat(dotGitPath).pipe(
      Effect.tapError((cause) =>
        Effect.logDebug("Failed to stat .git path", { dotGitPath, cause }),
      ),
      Effect.mapError(
        (cause) =>
          new ProjectPolicyError({
            code: "storage_error",
            detail: `Unable to inspect ${dotGitPath}: ${cause.message}`,
          }),
      ),
    );
    let defaultHooksDir: string;
    let gitConfigDir: string;
    if (stat.type === "Directory") {
      defaultHooksDir = path.join(dotGitPath, "hooks");
      gitConfigDir = dotGitPath;
    } else {
      // Worktrees store a `.git` pointer file with `gitdir: <path>`.
      const pointer = yield* fs.readFileString(dotGitPath).pipe(
        Effect.tapError((cause) =>
          Effect.logDebug("Failed to read .git pointer file", { dotGitPath, cause }),
        ),
        Effect.mapError(
          (cause) =>
            new ProjectPolicyError({
              code: "storage_error",
              detail: `Unable to read ${dotGitPath}: ${cause.message}`,
            }),
        ),
      );
      const firstLine = pointer.split(/\r?\n/, 1)[0]?.trim() ?? "";
      if (!firstLine.startsWith("gitdir:")) {
        return null;
      }
      const gitDirRaw = firstLine.slice("gitdir:".length).trim();
      const gitDir = path.resolve(resolvedRepo, gitDirRaw);
      const hasHead = yield* fs
        .exists(path.join(gitDir, "HEAD"))
        .pipe(Effect.orElseSucceed(() => false));
      if (!hasHead) {
        return null;
      }
      defaultHooksDir = path.join(gitDir, "hooks");
      gitConfigDir = gitDir;
      const commonDirFile = path.join(gitDir, "commondir");
      if (yield* fs.exists(commonDirFile).pipe(Effect.orElseSucceed(() => false))) {
        const commonRaw = (yield* fs
          .readFileString(commonDirFile)
          .pipe(Effect.orElseSucceed(() => ""))).trim();
        if (commonRaw.length > 0) {
          const commonDir = path.resolve(gitDir, commonRaw);
          const commonHasHead = yield* fs
            .exists(path.join(commonDir, "HEAD"))
            .pipe(Effect.orElseSucceed(() => false));
          const commonHasObjects = yield* fs
            .exists(path.join(commonDir, "objects"))
            .pipe(Effect.orElseSucceed(() => false));
          if (!commonHasHead && !commonHasObjects) {
            return null;
          }
          defaultHooksDir = path.join(commonDir, "hooks");
          gitConfigDir = commonDir;
        }
      }
    }

    const managedWrapperDir = path.join(gitConfigDir, HARPIA_MANAGED_HOOKS_DIRNAME);
    const configuredHooksPath = yield* readConfiguredHooksPath(resolvedRepo, gitConfigDir);
    const hooksDir =
      configuredHooksPath !== null
        ? yield* expandConfiguredHooksDir(resolvedRepo, configuredHooksPath)
        : defaultHooksDir;
    const [canonicalHooksDir, canonicalManagedWrapperDir] = yield* Effect.all([
      canonicalizePath(hooksDir),
      canonicalizePath(managedWrapperDir),
    ]);
    const usesManagedWrapper = canonicalHooksDir === canonicalManagedWrapperDir;
    const originalHooksPath = yield* readGitConfigValue(
      resolvedRepo,
      HARPIA_ORIGINAL_HOOKS_PATH_CONFIG,
    );
    const originalHooksDir =
      originalHooksPath !== null
        ? yield* expandConfiguredHooksDir(resolvedRepo, originalHooksPath)
        : usesManagedWrapper
          ? null
          : configuredHooksPath !== null
            ? hooksDir
            : null;
    // Never write into a Git-tracked hooks directory (e.g. `.githooks`) because doing so dirties
    // `git status`. Route tracked hook dirs through `<gitCommonDir>/harpia-hooks` instead.
    const shouldWrapTrackedHooksDir =
      !usesManagedWrapper &&
      configuredHooksPath !== null &&
      (yield* hasTrackedFilesInHooksDir(resolvedRepo, hooksDir, gitConfigDir));

    return {
      resolvedRepo,
      gitCommonDir: gitConfigDir,
      hooksDir,
      managedWrapperDir,
      usesManagedWrapper,
      shouldWrapTrackedHooksDir,
      configuredHooksPath,
      originalHooksPath,
      originalHooksDir,
    };
  });

  const getSnapshot = Effect.fn("ProjectPolicyService.getSnapshot")(function* () {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const { state, integrity } = yield* readStateWithIntegrity();
        const nowMs = yield* Clock.currentTimeMillis;
        return buildSnapshot(state, nowMs, integrity);
      }),
    );
  });

  const upsertRule = Effect.fn("ProjectPolicyService.upsertRule")(function* (
    input: PolicyUpsertRuleInput,
  ) {
    const scopeKey = input.scope === "project" ? input.scopeKey?.trim() || null : null;
    if (input.scope === "project" && scopeKey === null) {
      return yield* new ProjectPolicyError({
        code: "invalid_request",
        detail: "Project-scoped policy rules require a project ID.",
      });
    }

    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const { state, integrity: currentIntegrity } = yield* readStateWithIntegrity();
        if (!currentIntegrity.valid) {
          return yield* new ProjectPolicyError({
            code: "integrity_error",
            detail:
              currentIntegrity.tamperedReason ??
              "Policy state integrity check failed. Refusing to mutate tampered policy.",
          });
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const nowIso = isoFromMillis(nowMs);
        const existingIndex =
          input.id === undefined ? -1 : state.rules.findIndex((rule) => rule.id === input.id);
        const ruleId =
          input.id ?? PolicyRuleId.make(`rule-${yield* random.uuidV4().pipe(Effect.orDie)}`);

        const nextRule: PolicyRule = {
          id: ruleId,
          name: input.name,
          scope: input.scope,
          scopeKey,
          actionKind: input.actionKind,
          pattern: input.pattern,
          decision: input.decision,
          enabled: input.enabled ?? true,
          priority: input.priority ?? 100,
          ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
          createdAt: existingIndex >= 0 ? state.rules[existingIndex]!.createdAt : nowIso,
          updatedAt: nowIso,
        };

        const nextRules =
          existingIndex >= 0
            ? state.rules.map((rule, idx) => (idx === existingIndex ? nextRule : rule))
            : [nextRule, ...state.rules];

        const nextState: PersistedPolicyState = {
          ...state,
          rules: nextRules,
        };
        const integrity = yield* writeState(nextState);
        yield* sealedAudit.appendBestEffort({
          domain: "policy",
          actor: "user",
          action: "policy.rule.upserted",
          targetType: nextRule.actionKind,
          targetName: nextRule.name,
          outcome: "allowed",
          detail: `${nextRule.scope} ${nextRule.decision} pattern="${nextRule.pattern}"`,
        });
        return buildSnapshot(nextState, nowMs, integrity);
      }),
    );
  });

  const deleteRule = Effect.fn("ProjectPolicyService.deleteRule")(function* (
    input: PolicyDeleteRuleInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const { state, integrity: currentIntegrity } = yield* readStateWithIntegrity();
        if (!currentIntegrity.valid) {
          return yield* new ProjectPolicyError({
            code: "integrity_error",
            detail:
              currentIntegrity.tamperedReason ??
              "Policy state integrity check failed. Refusing to mutate tampered policy.",
          });
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const existingRule = state.rules.find((rule) => rule.id === input.id);
        if (!existingRule) {
          return yield* new ProjectPolicyError({
            code: "not_found",
            detail: `Policy rule "${input.id}" was not found.`,
          });
        }
        const nextState: PersistedPolicyState = {
          ...state,
          rules: state.rules.filter((rule) => rule.id !== input.id),
        };
        const integrity = yield* writeState(nextState);
        yield* sealedAudit.appendBestEffort({
          domain: "policy",
          actor: "user",
          action: "policy.rule.deleted",
          targetType: existingRule.actionKind,
          targetName: existingRule.name,
          outcome: "allowed",
          detail: `Deleted rule ${existingRule.id}`,
        });
        return buildSnapshot(nextState, nowMs, integrity);
      }),
    );
  });

  const updatePeerGuard = Effect.fn("ProjectPolicyService.updatePeerGuard")(function* (
    input: PolicyUpdatePeerGuardInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const { state, integrity: currentIntegrity } = yield* readStateWithIntegrity();
        if (!currentIntegrity.valid) {
          return yield* new ProjectPolicyError({
            code: "integrity_error",
            detail:
              currentIntegrity.tamperedReason ??
              "Policy state integrity check failed. Refusing to mutate tampered policy.",
          });
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const nextPrefixes =
          input.protectedSettingPrefixes === undefined
            ? state.peerGuard.protectedSettingPrefixes
            : Array.from(
                new Set(
                  input.protectedSettingPrefixes
                    .map((prefix) => prefix.trim())
                    .filter((prefix) => prefix.length > 0),
                ),
              );

        const nextPeerGuard: PeerGuardConfig = {
          enabled: input.enabled ?? state.peerGuard.enabled,
          blockPrivilegeEscalation:
            input.blockPrivilegeEscalation ?? state.peerGuard.blockPrivilegeEscalation,
          blockDestructiveGitDelegation:
            input.blockDestructiveGitDelegation ?? state.peerGuard.blockDestructiveGitDelegation,
          requireApprovalForRemotePeer:
            input.requireApprovalForRemotePeer ?? state.peerGuard.requireApprovalForRemotePeer,
          protectedSettingPrefixes:
            nextPrefixes.length > 0
              ? nextPrefixes
              : DEFAULT_PEER_GUARD_CONFIG.protectedSettingPrefixes,
        };

        const nextState: PersistedPolicyState = {
          ...state,
          peerGuard: nextPeerGuard,
        };
        const integrity = yield* writeState(nextState);
        yield* sealedAudit.appendBestEffort({
          domain: "policy",
          actor: "user",
          action: "policy.peer_guard.updated",
          targetType: "peer_guard",
          targetName: "peer_guard",
          outcome: "allowed",
          detail: `enabled=${String(nextPeerGuard.enabled)} remoteApproval=${String(nextPeerGuard.requireApprovalForRemotePeer)}`,
        });
        return buildSnapshot(nextState, nowMs, integrity);
      }),
    );
  });

  const evaluateAction = Effect.fn("ProjectPolicyService.evaluateAction")(function* (
    input: PolicyEvaluateActionInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const { state, integrity } = yield* readStateWithIntegrity();
        if (!integrity.valid) {
          return {
            decision: "deny",
            matchedRuleId: null,
            matchedRuleName: "Integrity Guard",
            reason:
              integrity.tamperedReason ??
              "Policy state integrity check failed. Review and re-seal policy before allowing actions.",
            approvalId: null,
            approvedByGrant: false,
          } satisfies PolicyEvaluationResult;
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const nowIso = isoFromMillis(nowMs);
        const actor = input.actor ?? "agent";
        const projectId = input.projectId ?? null;
        const threadId = input.threadId ?? null;
        let approvals = expireStaleApprovals(state.approvals, nowMs);

        const evaluation = evaluateProjectPolicy({
          rules: state.rules,
          peerGuard: state.peerGuard,
          context: {
            actionKind: input.actionKind,
            target: input.target,
            detail: input.detail,
            projectId: input.projectId,
            actor,
            callerRuntimeMode: input.callerRuntimeMode,
            requestedRuntimeMode: input.requestedRuntimeMode,
            isRemotePeer: input.isRemotePeer,
            isPrimaryCheckout: input.isPrimaryCheckout,
            currentBranch: input.currentBranch,
          },
        });

        let finalDecision = evaluation.decision;
        let finalReason = evaluation.reason;
        let approvalId: PolicyApprovalId | null = null;
        let approvedByGrant = false;

        // Re-validation invariant: hard `deny` can never be bypassed by a prior approval grant.
        if (evaluation.decision === "ask") {
          const matchingGrantIdx = approvals.findIndex(
            (entry) =>
              entry.status === "approved" &&
              !entry.consumed &&
              parseMillisOrZero(entry.expiresAt) > nowMs &&
              entry.actionKind === input.actionKind &&
              entry.target === input.target &&
              entry.projectId === projectId,
          );

          if (matchingGrantIdx >= 0) {
            const grant = approvals[matchingGrantIdx]!;
            approvalId = grant.id;
            approvedByGrant = true;
            finalDecision = "allow";
            finalReason = `Approved by user grant ${grant.id}.`;
            if (grant.singleUse) {
              approvals = approvals.map((entry, idx) =>
                idx === matchingGrantIdx ? { ...entry, consumed: true } : entry,
              );
            }
          } else if (input.queueApprovalOnAsk !== false) {
            const existingPending = approvals.find(
              (entry) =>
                entry.status === "pending" &&
                entry.actionKind === input.actionKind &&
                entry.target === input.target &&
                entry.projectId === projectId,
            );
            if (existingPending !== undefined) {
              approvalId = existingPending.id;
            } else {
              const newId = PolicyApprovalId.make(
                `appr-${yield* random.uuidV4().pipe(Effect.orDie)}`,
              );
              const nextApproval: PersistedApproval = {
                id: newId,
                actionKind: input.actionKind,
                target: input.target,
                ...(input.detail === undefined ? {} : { detail: input.detail }),
                projectId,
                threadId,
                actor,
                status: "pending",
                singleUse: true,
                createdAt: nowIso,
                expiresAt: isoFromMillis(nowMs + APPROVAL_TTL_MS),
                decidedAt: null,
                decidedBy: null,
                consumed: false,
              };
              approvalId = newId;
              approvals = [nextApproval, ...approvals].slice(0, MAX_APPROVALS);
            }
          }
        }

        const auditEntry: PolicyAuditEntry = {
          id: PolicyAuditId.make(`audit-${yield* random.uuidV4().pipe(Effect.orDie)}`),
          timestamp: nowIso,
          actor,
          actionKind: input.actionKind,
          target: input.target,
          projectId,
          threadId,
          decision: finalDecision,
          matchedRuleName: evaluation.matchedRuleName,
          reason: finalReason,
        };

        const nextState: PersistedPolicyState = {
          ...state,
          approvals,
          audit: [auditEntry, ...state.audit].slice(0, MAX_AUDIT_ENTRIES),
        };
        yield* writeState(nextState);
        yield* sealedAudit.appendBestEffort({
          domain: "policy",
          actor,
          threadId: threadId ?? undefined,
          action: "policy.action.evaluated",
          targetType: input.actionKind,
          targetName: input.target,
          outcome:
            finalDecision === "allow" ? (approvedByGrant ? "approved" : "allowed") : "denied",
          detail: finalReason,
        });

        return {
          decision: finalDecision,
          matchedRuleId: evaluation.matchedRuleId,
          matchedRuleName: evaluation.matchedRuleName,
          reason: finalReason,
          approvalId,
          approvedByGrant,
        } satisfies PolicyEvaluationResult;
      }),
    );
  });

  const decideApproval = Effect.fn("ProjectPolicyService.decideApproval")(function* (
    input: PolicyDecideApprovalInput,
    decidedBy = "user",
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const { state, integrity: currentIntegrity } = yield* readStateWithIntegrity();
        if (!currentIntegrity.valid) {
          return yield* new ProjectPolicyError({
            code: "integrity_error",
            detail:
              currentIntegrity.tamperedReason ??
              "Policy state integrity check failed. Refusing to mutate tampered policy.",
          });
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const nowIso = isoFromMillis(nowMs);
        const refreshed = expireStaleApprovals(state.approvals, nowMs);
        const targetIdx = refreshed.findIndex((item) => item.id === input.id);
        if (targetIdx < 0) {
          return yield* new ProjectPolicyError({
            code: "not_found",
            detail: `Policy approval request "${input.id}" was not found.`,
          });
        }
        const existing = refreshed[targetIdx]!;
        if (existing.status !== "pending") {
          return yield* new ProjectPolicyError({
            code: "invalid_request",
            detail: `Policy approval request "${input.id}" is already ${existing.status}.`,
          });
        }

        const updatedApproval: PersistedApproval = {
          ...existing,
          status: input.decision,
          decidedAt: nowIso,
          decidedBy,
          // Extend grant window from decision time so the agent has a clean window to retry.
          expiresAt:
            input.decision === "approved"
              ? isoFromMillis(nowMs + APPROVAL_TTL_MS)
              : existing.expiresAt,
        };

        const nextApprovals = refreshed.map((item, idx) =>
          idx === targetIdx ? updatedApproval : item,
        );
        const auditEntry: PolicyAuditEntry = {
          id: PolicyAuditId.make(`audit-${yield* random.uuidV4().pipe(Effect.orDie)}`),
          timestamp: nowIso,
          actor: "user",
          actionKind: existing.actionKind,
          target: existing.target,
          projectId: existing.projectId,
          threadId: existing.threadId,
          decision: input.decision === "approved" ? "allow" : "deny",
          matchedRuleName: "Approval Queue",
          reason:
            input.decision === "approved"
              ? `${decidedBy} approved request ${existing.id}.`
              : `${decidedBy} denied request ${existing.id}.`,
        };

        const nextState: PersistedPolicyState = {
          ...state,
          approvals: nextApprovals,
          audit: [auditEntry, ...state.audit].slice(0, MAX_AUDIT_ENTRIES),
        };
        const integrity = yield* writeState(nextState);
        yield* sealedAudit.appendBestEffort({
          domain: "policy",
          actor: decidedBy,
          threadId: existing.threadId ?? undefined,
          action: "policy.approval.decided",
          targetType: existing.actionKind,
          targetName: existing.target,
          outcome: input.decision === "approved" ? "approved" : "denied",
          detail: auditEntry.reason,
        });
        return buildSnapshot(nextState, nowMs, integrity);
      }),
    );
  });

  const inspectAllGuardHooks = Effect.fn("ProjectPolicyService.inspectAllGuardHooks")(function* (
    hooksDir: string,
  ) {
    const entries = yield* Effect.forEach(ALL_GUARD_HOOK_KINDS, (kind) =>
      Effect.gen(function* () {
        const hookPath = path.join(hooksDir, kind);
        const exists = yield* fs.exists(hookPath).pipe(Effect.orElseSucceed(() => false));
        if (!exists) {
          return [
            kind,
            {
              hookPath,
              installed: false,
              managedByHarpia: false,
              upToDate: false,
            } satisfies PolicyGuardHookEntry,
          ] as const;
        }
        const rawBytes = yield* fs
          .readFile(hookPath)
          .pipe(Effect.orElseSucceed(() => new Uint8Array()));
        const inspection = inspectHookBytes(rawBytes, kind);
        return [
          kind,
          {
            hookPath,
            installed: true,
            managedByHarpia: inspection.managedByHarpia,
            upToDate: inspection.upToDate,
          } satisfies PolicyGuardHookEntry,
        ] as const;
      }),
    );
    return Object.fromEntries(entries) as Record<PolicyGuardHookKind, PolicyGuardHookEntry>;
  });

  const buildHookStatus = (
    resolvedRepo: string,
    hooks: Record<PolicyGuardHookKind, PolicyGuardHookEntry>,
    targetHooks: readonly PolicyGuardHookKind[],
  ): PolicyGuardHookStatus => {
    const targetEntries = targetHooks.map((kind) => hooks[kind]);
    const primaryKind = targetHooks.includes("pre-push") ? "pre-push" : targetHooks[0]!;
    return {
      repoPath: resolvedRepo,
      isGitRepo: true,
      hookPath: hooks[primaryKind].hookPath,
      installed: targetEntries.some((entry) => entry.installed),
      managedByHarpia: targetEntries.every((entry) => entry.managedByHarpia),
      upToDate: targetEntries.every((entry) => entry.upToDate),
      hooks,
    };
  };

  const buildRepoHookStatus = (
    name: string,
    repoPath: string,
    hooks: Record<PolicyGuardHookKind, PolicyGuardHookEntry>,
    targetHooks: readonly PolicyGuardHookKind[],
  ): PolicyGuardHookRepoStatus => {
    const targetEntries = targetHooks.map((kind) => hooks[kind]);
    const primaryKind = targetHooks.includes("pre-push") ? "pre-push" : targetHooks[0]!;
    return {
      name,
      repoPath,
      hookPath: hooks[primaryKind].hookPath,
      installed: targetEntries.some((entry) => entry.installed),
      managedByHarpia: targetEntries.every((entry) => entry.managedByHarpia),
      upToDate: targetEntries.every((entry) => entry.upToDate),
      hooks,
    };
  };

  const buildMultiRootHookStatus = (
    resolvedRepo: string,
    repositories: ReadonlyArray<PolicyGuardHookRepoStatus>,
  ): PolicyGuardHookStatus => ({
    repoPath: resolvedRepo,
    isGitRepo: true,
    isMultiRoot: true,
    hookPath: null,
    installed: repositories.some((repo) => repo.installed),
    managedByHarpia: repositories.every((repo) => repo.managedByHarpia),
    upToDate: repositories.every((repo) => repo.upToDate),
    repositories,
  });

  const discoverMultiRootGitRepos = Effect.fn("ProjectPolicyService.discoverMultiRootGitRepos")(
    function* (resolvedRoot: string, explicitRepoPaths?: ReadonlyArray<string>) {
      const candidatePaths = new Set<string>();
      if (explicitRepoPaths) {
        for (const rawPath of explicitRepoPaths) {
          const trimmed = rawPath.trim();
          if (trimmed.length > 0) {
            candidatePaths.add(path.resolve(resolvedRoot, trimmed));
          }
        }
      }

      const entries = yield* fs
        .readDirectory(resolvedRoot)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      for (const entry of entries) {
        if (entry === ".git" || entry === "node_modules" || entry.startsWith(".")) {
          continue;
        }
        const candidate = path.resolve(resolvedRoot, entry);
        const stat = yield* fs.stat(candidate).pipe(Effect.orElseSucceed(() => null));
        if (stat?.type === "Directory") {
          candidatePaths.add(candidate);
        }
      }

      const discovered: Array<{
        readonly name: string;
        readonly repoPath: string;
        readonly target: ResolvedGitHookTarget;
      }> = [];
      for (const candidate of candidatePaths) {
        const target = yield* resolveGitHookTarget(candidate).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (target !== null) {
          discovered.push({
            name: path.basename(candidate),
            repoPath: candidate,
            target,
          });
        }
      }
      discovered.sort((left, right) => {
        const byName = left.name.localeCompare(right.name);
        return byName !== 0 ? byName : left.repoPath.localeCompare(right.repoPath);
      });
      return discovered;
    },
  );

  const checkGuardHook = Effect.fn("ProjectPolicyService.checkGuardHook")(function* (
    input: PolicyGuardHookInput,
  ) {
    const resolvedRepo = path.resolve(input.repoPath);
    const targetHooks =
      input.hooks && input.hooks.length > 0
        ? Array.from(new Set(input.hooks))
        : ALL_GUARD_HOOK_KINDS;
    const hookTarget = yield* resolveGitHookTarget(resolvedRepo);
    if (hookTarget !== null) {
      const hooks = yield* inspectAllGuardHooks(hookTarget.hooksDir);
      return buildHookStatus(resolvedRepo, hooks, targetHooks);
    }

    const childRepos = yield* discoverMultiRootGitRepos(resolvedRepo, input.repoPaths);
    if (childRepos.length > 0) {
      const repositories = yield* Effect.forEach(childRepos, (repo) =>
        Effect.map(inspectAllGuardHooks(repo.target.hooksDir), (hooks) =>
          buildRepoHookStatus(repo.name, repo.repoPath, hooks, targetHooks),
        ),
      );
      return buildMultiRootHookStatus(resolvedRepo, repositories);
    }

    return {
      repoPath: resolvedRepo,
      isGitRepo: false,
      hookPath: null,
      installed: false,
      managedByHarpia: false,
      upToDate: false,
    } satisfies PolicyGuardHookStatus;
  });

  const resolveWrapperOriginalHookTarget = (
    hookTarget: ResolvedGitHookTarget,
    hookName: string,
  ): WrapperOriginalHookTarget | null => {
    if (hookTarget.originalHooksDir === null) {
      return null;
    }
    const rawOriginalHooksPath = hookTarget.usesManagedWrapper
      ? hookTarget.originalHooksPath
      : hookTarget.configuredHooksPath;
    if (
      rawOriginalHooksPath !== null &&
      !rawOriginalHooksPath.startsWith("~") &&
      !path.isAbsolute(rawOriginalHooksPath)
    ) {
      return { kind: "relative", hooksPath: rawOriginalHooksPath, hookName };
    }
    return { kind: "absolute", hookPath: path.join(hookTarget.originalHooksDir, hookName) };
  };

  const stripManagedHooksInDir = Effect.fn("ProjectPolicyService.stripManagedHooksInDir")(
    function* (hooksDir: string, kinds: readonly PolicyGuardHookKind[]) {
      for (const kind of kinds) {
        const hookPath = path.join(hooksDir, kind);
        const exists = yield* fs.exists(hookPath).pipe(Effect.orElseSucceed(() => false));
        if (!exists) {
          continue;
        }
        const rawBytes = yield* fs
          .readFile(hookPath)
          .pipe(Effect.orElseSucceed(() => new Uint8Array()));
        const stripped = stripManagedBlockFromHook(rawBytes);
        if (stripped.action === "delete") {
          yield* fs.remove(hookPath, { force: true }).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectPolicyError({
                  code: "storage_error",
                  detail: `Unable to remove ${kind} hook at ${hookPath}: ${cause.message}`,
                }),
            ),
          );
        } else if (stripped.action === "write") {
          yield* fs.writeFileString(hookPath, stripped.content).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectPolicyError({
                  code: "storage_error",
                  detail: `Unable to update ${kind} hook at ${hookPath}: ${cause.message}`,
                }),
            ),
          );
          yield* fs.chmod(hookPath, 0o755).pipe(Effect.ignore);
        }
      }
    },
  );

  const installGuardHook = Effect.fn("ProjectPolicyService.installGuardHook")(function* (
    input: PolicyGuardHookInput,
  ) {
    const resolvedRepo = path.resolve(input.repoPath);
    const targetHooks =
      input.hooks && input.hooks.length > 0
        ? Array.from(new Set(input.hooks))
        : ALL_GUARD_HOOK_KINDS;

    interface PlannedRepoInstall {
      readonly targetDir: string;
      readonly switchToWrapper?: {
        readonly repoPath: string;
        readonly originalHooksPath: string;
        readonly originalHooksDir: string;
        readonly wrapperDir: string;
      };
      readonly writes: ReadonlyArray<{
        readonly name: string;
        readonly hookPath: string;
        readonly content: string;
      }>;
    }

    const planWritesForRepo = Effect.fn("ProjectPolicyService.planWritesForRepo")(function* (
      repoName: string | null,
      hookTarget: ResolvedGitHookTarget,
    ): Effect.fn.Return<PlannedRepoInstall, ProjectPolicyError> {
      const useWrapper = hookTarget.usesManagedWrapper || hookTarget.shouldWrapTrackedHooksDir;
      if (useWrapper) {
        const wrapperDir = hookTarget.managedWrapperDir;
        const originalDir = hookTarget.originalHooksDir;
        const planned: Array<{
          readonly name: string;
          readonly hookPath: string;
          readonly content: string;
        }> = [];
        const targetSet = new Set<string>(targetHooks);
        for (const kind of targetHooks) {
          const hookPath = path.join(wrapperDir, kind);
          const originalTarget = resolveWrapperOriginalHookTarget(hookTarget, kind);
          const content =
            originalTarget !== null
              ? renderWrapperChainedHook(kind, originalTarget)
              : renderStandaloneHook(kind);
          planned.push({ name: kind, hookPath, content });
        }
        if (originalDir !== null) {
          const originalEntries = yield* fs
            .readDirectory(originalDir)
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
          for (const entry of originalEntries) {
            if (targetSet.has(entry) || entry.startsWith(".")) {
              continue;
            }
            const originalFile = path.join(originalDir, entry);
            const stat = yield* fs.stat(originalFile).pipe(Effect.orElseSucceed(() => null));
            if (stat?.type !== "File") {
              continue;
            }
            if (
              hookTarget.shouldWrapTrackedHooksDir &&
              (ALL_GUARD_HOOK_KINDS as ReadonlyArray<string>).includes(entry)
            ) {
              const rawBytes = yield* fs
                .readFile(originalFile)
                .pipe(Effect.orElseSucceed(() => new Uint8Array()));
              if (stripManagedBlockFromHook(rawBytes).action === "delete") {
                continue;
              }
            }
            const shimPath = path.join(wrapperDir, entry);
            const existingShim = yield* fs
              .readFileString(shimPath)
              .pipe(Effect.orElseSucceed(() => null));
            if (existingShim !== null && existingShim.includes(HARPIA_POLICY_GUARD_HOOK_MARKER)) {
              continue;
            }
            const originalTarget = resolveWrapperOriginalHookTarget(hookTarget, entry);
            if (originalTarget === null) {
              continue;
            }
            planned.push({
              name: entry,
              hookPath: shimPath,
              content: renderPassThroughShim(originalTarget),
            });
          }
        }
        return {
          targetDir: wrapperDir,
          ...(hookTarget.shouldWrapTrackedHooksDir && hookTarget.configuredHooksPath !== null
            ? {
                switchToWrapper: {
                  repoPath: hookTarget.resolvedRepo,
                  originalHooksPath: hookTarget.configuredHooksPath,
                  originalHooksDir: hookTarget.originalHooksDir ?? hookTarget.hooksDir,
                  wrapperDir,
                },
              }
            : {}),
          writes: planned,
        };
      }

      const planned: Array<{
        readonly name: string;
        readonly hookPath: string;
        readonly content: string;
      }> = [];
      for (const kind of targetHooks) {
        const hookPath = path.join(hookTarget.hooksDir, kind);
        const exists = yield* fs.exists(hookPath).pipe(Effect.orElseSucceed(() => false));
        const existingBytes = exists
          ? yield* fs.readFile(hookPath).pipe(Effect.orElseSucceed(() => new Uint8Array()))
          : null;
        const rendered = buildInstalledHookContent({
          kind,
          hookPath,
          existingBytes,
          force: input.force === true,
        });
        if (!rendered.ok) {
          return yield* new ProjectPolicyError({
            code: "hook_conflict",
            detail: repoName ? `[${repoName}] ${rendered.detail}` : rendered.detail,
          });
        }
        planned.push({ name: kind, hookPath, content: rendered.content });
      }
      return { targetDir: hookTarget.hooksDir, writes: planned };
    });

    const applyPlannedInstall = Effect.fn("ProjectPolicyService.applyPlannedInstall")(function* (
      plan: PlannedRepoInstall,
    ) {
      yield* fs.makeDirectory(plan.targetDir, { recursive: true }).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to create git hooks directory", {
            hooksDir: plan.targetDir,
            cause,
          }),
        ),
        Effect.mapError(
          (cause) =>
            new ProjectPolicyError({
              code: "storage_error",
              detail: `Unable to create hooks directory ${plan.targetDir}: ${cause.message}`,
            }),
        ),
      );
      for (const write of plan.writes) {
        yield* fs.writeFileString(write.hookPath, write.content).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Failed to write policy guard hook", {
              hookPath: write.hookPath,
              kind: write.name,
              cause,
            }),
          ),
          Effect.mapError(
            (cause) =>
              new ProjectPolicyError({
                code: "storage_error",
                detail: `Unable to write ${write.name} hook at ${write.hookPath}: ${cause.message}`,
              }),
          ),
        );
        yield* fs.chmod(write.hookPath, 0o755).pipe(Effect.ignore);
      }
      if (plan.switchToWrapper !== undefined) {
        const { repoPath, originalHooksPath, originalHooksDir, wrapperDir } = plan.switchToWrapper;
        const saveOrig = yield* runGitCommand(repoPath, [
          "config",
          "--local",
          HARPIA_ORIGINAL_HOOKS_PATH_CONFIG,
          originalHooksPath,
        ]);
        if (saveOrig === null || saveOrig.exitCode !== 0) {
          return yield* new ProjectPolicyError({
            code: "storage_error",
            detail: `Unable to save ${HARPIA_ORIGINAL_HOOKS_PATH_CONFIG} in ${repoPath}.`,
          });
        }
        const setHooksPath = yield* runGitCommand(repoPath, [
          "config",
          "--local",
          "core.hooksPath",
          wrapperDir,
        ]);
        if (setHooksPath === null || setHooksPath.exitCode !== 0) {
          return yield* new ProjectPolicyError({
            code: "storage_error",
            detail: `Unable to point core.hooksPath to ${wrapperDir} in ${repoPath}.`,
          });
        }
        yield* stripManagedHooksInDir(originalHooksDir, ALL_GUARD_HOOK_KINDS);
      }
    });

    const hookTarget = yield* resolveGitHookTarget(resolvedRepo);
    if (hookTarget !== null) {
      const plan = yield* planWritesForRepo(null, hookTarget);
      yield* applyPlannedInstall(plan);
      yield* sealedAudit.appendBestEffort({
        domain: "policy",
        actor: "user",
        action: "policy.guard_hook.installed",
        targetType: "git_hook",
        targetName: resolvedRepo,
        outcome: "allowed",
        detail: `Installed ${targetHooks.join(", ")} guard hooks in ${plan.targetDir}`,
      });

      const hooks = yield* inspectAllGuardHooks(plan.targetDir);
      return buildHookStatus(resolvedRepo, hooks, targetHooks);
    }

    const childRepos = yield* discoverMultiRootGitRepos(resolvedRepo, input.repoPaths);
    if (childRepos.length === 0) {
      return yield* new ProjectPolicyError({
        code: "invalid_request",
        detail: `"${resolvedRepo}" is not a Git repository and contains no Git repositories.`,
      });
    }

    // Preflight all child repositories before mutating any hook file on disk.
    const plannedByRepo = yield* Effect.forEach(childRepos, (repo) =>
      Effect.map(planWritesForRepo(repo.name, repo.target), (plan) => ({
        repo,
        plan,
      })),
    );
    for (const { plan } of plannedByRepo) {
      yield* applyPlannedInstall(plan);
    }

    yield* sealedAudit.appendBestEffort({
      domain: "policy",
      actor: "user",
      action: "policy.guard_hook.installed",
      targetType: "git_hook",
      targetName: resolvedRepo,
      outcome: "allowed",
      detail: `Installed ${targetHooks.join(", ")} guard hooks across ${childRepos.length} repositories in ${resolvedRepo}`,
    });

    const repositories = yield* Effect.forEach(plannedByRepo, ({ repo, plan }) =>
      Effect.map(inspectAllGuardHooks(plan.targetDir), (hooks) =>
        buildRepoHookStatus(repo.name, repo.repoPath, hooks, targetHooks),
      ),
    );
    return buildMultiRootHookStatus(resolvedRepo, repositories);
  });

  const uninstallGuardHook = Effect.fn("ProjectPolicyService.uninstallGuardHook")(function* (
    input: PolicyGuardHookInput,
  ) {
    const resolvedRepo = path.resolve(input.repoPath);
    const targetHooks =
      input.hooks && input.hooks.length > 0
        ? Array.from(new Set(input.hooks))
        : ALL_GUARD_HOOK_KINDS;

    const uninstallFromRepo = Effect.fn("ProjectPolicyService.uninstallFromRepo")(function* (
      hookTarget: ResolvedGitHookTarget,
    ) {
      if (hookTarget.usesManagedWrapper) {
        const targetHookSet = new Set<string>(targetHooks);
        const existingEntries = yield* fs
          .readDirectory(hookTarget.managedWrapperDir)
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
        let hasRemainingManagedHooks = false;
        for (const entry of existingEntries) {
          if (targetHookSet.has(entry)) continue;
          const entryText = yield* fs
            .readFileString(path.join(hookTarget.managedWrapperDir, entry))
            .pipe(Effect.orElseSucceed(() => ""));
          if (entryText.includes(HARPIA_POLICY_GUARD_HOOK_MARKER)) {
            hasRemainingManagedHooks = true;
            break;
          }
        }
        if (!hasRemainingManagedHooks) {
          const restoreResult =
            hookTarget.originalHooksPath !== null
              ? yield* runGitCommand(hookTarget.resolvedRepo, [
                  "config",
                  "--local",
                  "core.hooksPath",
                  hookTarget.originalHooksPath,
                ])
              : yield* runGitCommand(hookTarget.resolvedRepo, [
                  "config",
                  "--local",
                  "--unset",
                  "core.hooksPath",
                ]);
          if (restoreResult === null || restoreResult.exitCode !== 0) {
            return yield* new ProjectPolicyError({
              code: "storage_error",
              detail:
                hookTarget.originalHooksPath !== null
                  ? `Unable to restore core.hooksPath to ${hookTarget.originalHooksPath} in ${hookTarget.resolvedRepo}.`
                  : `Unable to unset core.hooksPath in ${hookTarget.resolvedRepo}.`,
            });
          }
          yield* runGitCommand(hookTarget.resolvedRepo, [
            "config",
            "--local",
            "--unset",
            HARPIA_ORIGINAL_HOOKS_PATH_CONFIG,
          ]);
          yield* fs
            .remove(hookTarget.managedWrapperDir, { recursive: true, force: true })
            .pipe(Effect.ignore);
        } else {
          for (const kind of targetHooks) {
            const hookPath = path.join(hookTarget.managedWrapperDir, kind);
            if (hookTarget.originalHooksDir !== null) {
              const origFile = path.join(hookTarget.originalHooksDir, kind);
              const origExists = yield* fs.exists(origFile).pipe(Effect.orElseSucceed(() => false));
              const originalTarget = origExists
                ? resolveWrapperOriginalHookTarget(hookTarget, kind)
                : null;
              if (originalTarget !== null) {
                yield* fs
                  .writeFileString(hookPath, renderPassThroughShim(originalTarget))
                  .pipe(Effect.ignore);
                yield* fs.chmod(hookPath, 0o755).pipe(Effect.ignore);
                continue;
              }
            }
            yield* fs.remove(hookPath, { force: true }).pipe(Effect.ignore);
          }
        }
        const refreshed = yield* resolveGitHookTarget(hookTarget.resolvedRepo);
        return refreshed?.hooksDir ?? hookTarget.hooksDir;
      }

      yield* stripManagedHooksInDir(hookTarget.hooksDir, targetHooks);
      return hookTarget.hooksDir;
    });

    const hookTarget = yield* resolveGitHookTarget(resolvedRepo);
    if (hookTarget !== null) {
      const currentHooksDir = yield* uninstallFromRepo(hookTarget);
      yield* sealedAudit.appendBestEffort({
        domain: "policy",
        actor: "user",
        action: "policy.guard_hook.uninstalled",
        targetType: "git_hook",
        targetName: resolvedRepo,
        outcome: "allowed",
        detail: `Removed ${targetHooks.join(", ")} guard hooks in ${resolvedRepo}`,
      });
      const hooks = yield* inspectAllGuardHooks(currentHooksDir);
      return buildHookStatus(resolvedRepo, hooks, targetHooks);
    }

    const childRepos = yield* discoverMultiRootGitRepos(resolvedRepo, input.repoPaths);
    if (childRepos.length === 0) {
      return yield* new ProjectPolicyError({
        code: "invalid_request",
        detail: `"${resolvedRepo}" is not a Git repository and contains no Git repositories.`,
      });
    }

    const refreshedDirs = yield* Effect.forEach(childRepos, (repo) =>
      Effect.map(uninstallFromRepo(repo.target), (hooksDir) => ({ repo, hooksDir })),
    );

    yield* sealedAudit.appendBestEffort({
      domain: "policy",
      actor: "user",
      action: "policy.guard_hook.uninstalled",
      targetType: "git_hook",
      targetName: resolvedRepo,
      outcome: "allowed",
      detail: `Removed ${targetHooks.join(", ")} guard hooks across ${childRepos.length} repositories in ${resolvedRepo}`,
    });

    const repositories = yield* Effect.forEach(refreshedDirs, ({ repo, hooksDir }) =>
      Effect.map(inspectAllGuardHooks(hooksDir), (hooks) =>
        buildRepoHookStatus(repo.name, repo.repoPath, hooks, targetHooks),
      ),
    );
    return buildMultiRootHookStatus(resolvedRepo, repositories);
  });

  return ProjectPolicyService.of({
    getSnapshot,
    upsertRule,
    deleteRule,
    updatePeerGuard,
    evaluateAction,
    decideApproval,
    checkGuardHook,
    installGuardHook,
    uninstallGuardHook,
  });
});

export const layer = Layer.effect(ProjectPolicyService, make);
