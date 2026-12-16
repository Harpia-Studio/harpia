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

export const T3_POLICY_GUARD_HOOK_MARKER = "# HARPIA-POLICY-GUARD-HOOK-V1";
export const HARPIA_POLICY_GUARD_BLOCK_BEGIN = "# BEGIN HARPIA-POLICY-GUARD-V1";
export const HARPIA_POLICY_GUARD_BLOCK_END = "# END HARPIA-POLICY-GUARD-V1";

export const ALL_GUARD_HOOK_KINDS: readonly PolicyGuardHookKind[] = [
  "pre-push",
  "pre-commit",
  "post-merge",
];

const POSIX_SHELL_SHEBANG_RE =
  /^#!\s*(?:\/(?:usr\/)?bin\/(?:sh|bash)|\/usr\/bin\/env\s+(?:sh|bash))(?:\s+.*)?$/;

const GUARD_HOOK_BLOCKS: Readonly<Record<PolicyGuardHookKind, string>> = {
  "pre-push": [
    HARPIA_POLICY_GUARD_BLOCK_BEGIN,
    T3_POLICY_GUARD_HOOK_MARKER,
    "# Managed by Harpia Project Policy & Guardrails.",
    "# Set T3_ALLOW_PROTECTED_PUSH=1 to intentionally bypass for a single push.",
    'if [ "${T3_ALLOW_PROTECTED_PUSH:-0}" != "1" ]; then',
    '  _harpia_stdin="$(mktemp)"',
    "  trap 'rm -f \"$_harpia_stdin\"' EXIT",
    '  cat > "$_harpia_stdin"',
    "  while read -r local_ref local_sha remote_ref remote_sha; do",
    '    case "$remote_ref" in',
    "      refs/heads/main|refs/heads/master)",
    '        echo "Harpia Policy Guard: direct push to protected branch $remote_ref is blocked. Set T3_ALLOW_PROTECTED_PUSH=1 to override." >&2',
    "        exit 1",
    "        ;;",
    "    esac",
    '    if [ "$remote_sha" != "0000000000000000000000000000000000000000" ] && [ -n "$remote_sha" ] && [ -n "$local_sha" ]; then',
    '      if ! git merge-base --is-ancestor "$remote_sha" "$local_sha" 2>/dev/null; then',
    '        echo "Harpia Policy Guard: non-fast-forward (force) push to $remote_ref is blocked. Set T3_ALLOW_PROTECTED_PUSH=1 to override." >&2',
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
    T3_POLICY_GUARD_HOOK_MARKER,
    "# Managed by Harpia Project Policy & Guardrails.",
    "# Set T3_ALLOW_PROTECTED_COMMIT=1 to intentionally bypass for a single commit.",
    'if [ "${T3_ALLOW_PROTECTED_COMMIT:-0}" != "1" ]; then',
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
    '    _harpia_branch="$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)"',
    '    case "$_harpia_branch" in',
    "      main|master)",
    '        echo "Harpia Policy Guard: direct commit to protected branch $_harpia_branch in the primary checkout is blocked. Use harpia_worktree_handoff and harpia_worktree_land, or set T3_ALLOW_PROTECTED_COMMIT=1 to override." >&2',
    "        exit 1",
    "        ;;",
    "    esac",
    '    if [ "${HARPIA_AGENT_SESSION:-0}" = "1" ]; then',
    '      echo "Harpia Policy Guard: agent commits in the primary checkout are blocked. Move to an isolated worktree using harpia_worktree_handoff and land with harpia_worktree_land, or set T3_ALLOW_PROTECTED_COMMIT=1 to override." >&2',
    "      exit 1",
    "    fi",
    "  fi",
    "fi",
    HARPIA_POLICY_GUARD_BLOCK_END,
  ].join("\n"),
  "post-merge": [
    HARPIA_POLICY_GUARD_BLOCK_BEGIN,
    T3_POLICY_GUARD_HOOK_MARKER,
    "# Managed by Harpia Project Policy & Guardrails.",
    "if command -v t3 >/dev/null 2>&1; then",
    "  (t3 policy cleanup-sweep </dev/null >/dev/null 2>&1 &)",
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
): { readonly managedByT3: boolean; readonly upToDate: boolean } {
  if (rawBytes.includes(0)) {
    return { managedByT3: false, upToDate: false };
  }
  const text = new TextDecoder().decode(rawBytes);
  const expectedBlock = GUARD_HOOK_BLOCKS[kind];
  const beginIdx = text.indexOf(HARPIA_POLICY_GUARD_BLOCK_BEGIN);
  const endIdx = beginIdx >= 0 ? text.indexOf(HARPIA_POLICY_GUARD_BLOCK_END, beginIdx) : -1;
  if (beginIdx >= 0 && endIdx > beginIdx) {
    const existingBlock = text.slice(beginIdx, endIdx + HARPIA_POLICY_GUARD_BLOCK_END.length);
    return {
      managedByT3: true,
      upToDate: existingBlock === expectedBlock && !text.includes("\r"),
    };
  }
  if (text.includes(T3_POLICY_GUARD_HOOK_MARKER)) {
    return { managedByT3: true, upToDate: false };
  }
  return { managedByT3: false, upToDate: false };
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
  if (normalizedText.includes(T3_POLICY_GUARD_HOOK_MARKER)) {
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

  const readConfiguredHooksPath = Effect.fn("ProjectPolicyService.readConfiguredHooksPath")(
    function* (resolvedRepo: string, gitConfigDir: string) {
      if (Option.isSome(spawnerOption)) {
        const fromGit = yield* Effect.scoped(
          Effect.gen(function* () {
            const child = yield* spawnerOption.value.spawn(
              ChildProcess.make("git", ["-C", resolvedRepo, "config", "--get", "core.hooksPath"], {
                stdin: "ignore",
                stdout: "pipe",
                stderr: "ignore",
              }),
            );
            const [stdout, exitCode] = yield* Effect.all(
              [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
              { concurrency: 2 },
            );
            const trimmed = stdout.trim();
            return exitCode === 0 && trimmed.length > 0 ? trimmed : null;
          }),
        ).pipe(Effect.orElseSucceed(() => null));
        if (fromGit !== null) {
          return fromGit;
        }
      }
      const configPath = path.join(gitConfigDir, "config");
      const configText = yield* fs.readFileString(configPath).pipe(Effect.orElseSucceed(() => ""));
      return configText.length > 0 ? parseCoreHooksPathFromGitConfig(configText) : null;
    },
  );

  const resolveGitHooksDir = Effect.fn("ProjectPolicyService.resolveGitHooksDir")(function* (
    repoPath: string,
  ) {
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

    const configuredHooksPath = yield* readConfiguredHooksPath(resolvedRepo, gitConfigDir);
    if (configuredHooksPath !== null) {
      const expanded = configuredHooksPath.startsWith("~")
        ? yield* expandHomePath(configuredHooksPath).pipe(
            Effect.provideService(Path.Path, path),
            Effect.orElseSucceed(() => configuredHooksPath),
          )
        : configuredHooksPath;
      return path.resolve(resolvedRepo, expanded);
    }
    return defaultHooksDir;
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
              managedByT3: false,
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
            managedByT3: inspection.managedByT3,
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
      managedByT3: targetEntries.every((entry) => entry.managedByT3),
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
      managedByT3: targetEntries.every((entry) => entry.managedByT3),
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
    managedByT3: repositories.every((repo) => repo.managedByT3),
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
        readonly hooksDir: string;
      }> = [];
      for (const candidate of candidatePaths) {
        const hooksDir = yield* resolveGitHooksDir(candidate).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (hooksDir !== null) {
          discovered.push({
            name: path.basename(candidate),
            repoPath: candidate,
            hooksDir,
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
    const hooksDir = yield* resolveGitHooksDir(resolvedRepo);
    if (hooksDir !== null) {
      const hooks = yield* inspectAllGuardHooks(hooksDir);
      return buildHookStatus(resolvedRepo, hooks, targetHooks);
    }

    const childRepos = yield* discoverMultiRootGitRepos(resolvedRepo, input.repoPaths);
    if (childRepos.length > 0) {
      const repositories = yield* Effect.forEach(childRepos, (repo) =>
        Effect.map(inspectAllGuardHooks(repo.hooksDir), (hooks) =>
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
      managedByT3: false,
      upToDate: false,
    } satisfies PolicyGuardHookStatus;
  });

  const installGuardHook = Effect.fn("ProjectPolicyService.installGuardHook")(function* (
    input: PolicyGuardHookInput,
  ) {
    const resolvedRepo = path.resolve(input.repoPath);
    const targetHooks =
      input.hooks && input.hooks.length > 0
        ? Array.from(new Set(input.hooks))
        : ALL_GUARD_HOOK_KINDS;

    const planWritesForRepo = Effect.fn("ProjectPolicyService.planWritesForRepo")(function* (
      repoName: string | null,
      repoHooksDir: string,
    ) {
      const planned: Array<{
        readonly kind: PolicyGuardHookKind;
        readonly hookPath: string;
        readonly content: string;
      }> = [];
      for (const kind of targetHooks) {
        const hookPath = path.join(repoHooksDir, kind);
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
        planned.push({ kind, hookPath, content: rendered.content });
      }
      return planned;
    });

    const applyPlannedWrites = Effect.fn("ProjectPolicyService.applyPlannedWrites")(function* (
      repoHooksDir: string,
      plannedWrites: ReadonlyArray<{
        readonly kind: PolicyGuardHookKind;
        readonly hookPath: string;
        readonly content: string;
      }>,
    ) {
      yield* fs.makeDirectory(repoHooksDir, { recursive: true }).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to create git hooks directory", {
            hooksDir: repoHooksDir,
            cause,
          }),
        ),
        Effect.mapError(
          (cause) =>
            new ProjectPolicyError({
              code: "storage_error",
              detail: `Unable to create hooks directory ${repoHooksDir}: ${cause.message}`,
            }),
        ),
      );
      for (const write of plannedWrites) {
        yield* fs.writeFileString(write.hookPath, write.content).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Failed to write policy guard hook", {
              hookPath: write.hookPath,
              kind: write.kind,
              cause,
            }),
          ),
          Effect.mapError(
            (cause) =>
              new ProjectPolicyError({
                code: "storage_error",
                detail: `Unable to write ${write.kind} hook at ${write.hookPath}: ${cause.message}`,
              }),
          ),
        );
        yield* fs.chmod(write.hookPath, 0o755).pipe(Effect.ignore);
      }
    });

    const hooksDir = yield* resolveGitHooksDir(resolvedRepo);
    if (hooksDir !== null) {
      const plannedWrites = yield* planWritesForRepo(null, hooksDir);
      yield* applyPlannedWrites(hooksDir, plannedWrites);
      yield* sealedAudit.appendBestEffort({
        domain: "policy",
        actor: "user",
        action: "policy.guard_hook.installed",
        targetType: "git_hook",
        targetName: resolvedRepo,
        outcome: "allowed",
        detail: `Installed ${targetHooks.join(", ")} guard hooks in ${hooksDir}`,
      });

      const hooks = yield* inspectAllGuardHooks(hooksDir);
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
      Effect.map(planWritesForRepo(repo.name, repo.hooksDir), (plannedWrites) => ({
        repo,
        plannedWrites,
      })),
    );
    for (const { repo, plannedWrites } of plannedByRepo) {
      yield* applyPlannedWrites(repo.hooksDir, plannedWrites);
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

    const repositories = yield* Effect.forEach(childRepos, (repo) =>
      Effect.map(inspectAllGuardHooks(repo.hooksDir), (hooks) =>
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
  });
});

export const layer = Layer.effect(ProjectPolicyService, make);
