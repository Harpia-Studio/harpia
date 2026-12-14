// oxlint-disable effecttsgo/node-builtin-import -- Audit entry IDs use Node's crypto.randomUUID.
import * as NodeCrypto from "node:crypto";
import {
  SealedAuditBundle,
  SealedAuditCheckpoint,
  SealedAuditEntry,
  VaultOperationError,
  type SealedAuditDomain,
  type SealedAuditOutcome,
  type SealedAuditVerification,
} from "@harpia/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  computeKeyedAuditHash,
  verifyHybrid,
  zeroizeBuffer,
  type SerializedHybridPublicKey,
} from "./HarpiaCrypto.ts";
import { KeyringService } from "./KeyringService.ts";

const SEALED_AUDIT_STORE_NAME = "harpia-sealed-audit-v1";
const AUDIT_GENESIS_HASH = "0".repeat(64);
const DEFAULT_MAX_SEALED_ENTRIES = 5000;

const StoredSealedAuditState = Schema.Struct({
  v: Schema.Literal(1),
  nextSeq: Schema.Int,
  checkpoint: Schema.NullOr(SealedAuditCheckpoint),
  entries: Schema.Array(SealedAuditEntry),
});
type StoredSealedAuditState = typeof StoredSealedAuditState.Type;

const decodeAuditState = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredSealedAuditState));
const encodeAuditState = Schema.encodeUnknownEffect(Schema.fromJsonString(StoredSealedAuditState));

export interface AppendSealedAuditInput {
  readonly domain: SealedAuditDomain;
  readonly actor: string;
  readonly sessionId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly action: string;
  readonly targetType: string;
  readonly targetName: string;
  readonly outcome: SealedAuditOutcome;
  readonly detail?: string | undefined;
}

function canonicalAuditPayload(input: {
  readonly seq: number;
  readonly id: string;
  readonly timestamp: string;
  readonly domain: SealedAuditDomain;
  readonly actor: string;
  readonly sessionId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly action: string;
  readonly targetType: string;
  readonly targetName: string;
  readonly outcome: SealedAuditOutcome;
  readonly detail?: string | undefined;
}): string {
  return JSON.stringify([
    input.seq,
    input.id,
    input.timestamp,
    input.domain,
    input.actor,
    input.sessionId ?? "",
    input.threadId ?? "",
    input.action,
    input.targetType,
    input.targetName,
    input.outcome,
    input.detail ?? "",
  ]);
}

function canonicalCheckpointPayload(input: {
  readonly firstSeq: number;
  readonly anchorPrevHash: string;
  readonly anchorHash: string;
  readonly createdAt: string;
}): string {
  return JSON.stringify([input.firstSeq, input.anchorPrevHash, input.anchorHash, input.createdAt]);
}

function signedEntryPayload(prevHash: string, entryHash: string, canonical: string): string {
  return JSON.stringify([prevHash, entryHash, canonical]);
}

/**
 * Offline verifier for exported SealedAuditBundles using only public keys.
 * Verifies checkpoint signatures, monotonic sequence numbers, prevHash links,
 * and hybrid Ed25519 + ML-DSA-65 signatures on every entry.
 */
export function verifySealedAuditBundle(bundle: SealedAuditBundle): {
  readonly valid: boolean;
  readonly verifiedEntries: number;
  readonly failureReason?: string;
} {
  const keysById = new Map<string, SerializedHybridPublicKey>();
  for (const key of bundle.publicKeys) {
    keysById.set(key.keyId, key);
  }

  let expectedPrevHash = AUDIT_GENESIS_HASH;
  let expectedSeq = 1;

  if (bundle.checkpoint !== null) {
    const cp = bundle.checkpoint;
    const cpKey = keysById.get(cp.keyId);
    if (!cpKey) {
      return {
        valid: false,
        verifiedEntries: 0,
        failureReason: `Checkpoint key ${cp.keyId} missing from bundle.`,
      };
    }
    const cpOk = verifyHybrid(
      cpKey,
      "audit-checkpoint",
      canonicalCheckpointPayload(cp),
      cp.signingAlg,
      cp.signature,
    );
    if (!cpOk) {
      return {
        valid: false,
        verifiedEntries: 0,
        failureReason: "Checkpoint hybrid signature verification failed.",
      };
    }
    expectedPrevHash = cp.anchorPrevHash;
    expectedSeq = cp.firstSeq;
    if (bundle.entries.length === 0) {
      return {
        valid: false,
        verifiedEntries: 0,
        failureReason: "Audit log was truncated after checkpoint (no entries present).",
      };
    }
    if (bundle.entries[0]!.entryHash !== cp.anchorHash) {
      return {
        valid: false,
        verifiedEntries: 0,
        failureReason: "First entry hash does not match signed checkpoint anchorHash.",
      };
    }
  }

  let verifiedEntries = 0;
  for (const entry of bundle.entries) {
    if (entry.seq !== expectedSeq) {
      return {
        valid: false,
        verifiedEntries,
        failureReason: `Sequence gap at seq=${entry.seq} (expected ${expectedSeq}).`,
      };
    }
    if (entry.prevHash !== expectedPrevHash) {
      return {
        valid: false,
        verifiedEntries,
        failureReason: `Broken hash link at seq=${entry.seq}.`,
      };
    }
    const key = keysById.get(entry.keyId);
    if (!key) {
      return {
        valid: false,
        verifiedEntries,
        failureReason: `Public key ${entry.keyId} missing for seq=${entry.seq}.`,
      };
    }
    const sigOk = verifyHybrid(
      key,
      "audit-entry",
      signedEntryPayload(entry.prevHash, entry.entryHash, canonicalAuditPayload(entry)),
      entry.signingAlg,
      entry.signature,
    );
    if (!sigOk) {
      return {
        valid: false,
        verifiedEntries,
        failureReason: `Hybrid signature invalid at seq=${entry.seq}.`,
      };
    }
    expectedPrevHash = entry.entryHash;
    expectedSeq = entry.seq + 1;
    verifiedEntries += 1;
  }

  return { valid: true, verifiedEntries };
}

export interface SealedAuditServiceShape {
  readonly append: (
    input: AppendSealedAuditInput,
  ) => Effect.Effect<SealedAuditEntry, VaultOperationError>;
  readonly appendBestEffort: (input: AppendSealedAuditInput) => Effect.Effect<void>;
  readonly list: (options?: {
    readonly domain?: SealedAuditDomain | undefined;
    readonly limit?: number | undefined;
  }) => Effect.Effect<
    {
      readonly verification: SealedAuditVerification;
      readonly entries: ReadonlyArray<SealedAuditEntry>;
    },
    VaultOperationError
  >;
  readonly verify: () => Effect.Effect<SealedAuditVerification, VaultOperationError>;
  readonly exportBundle: () => Effect.Effect<SealedAuditBundle, VaultOperationError>;
}

export class SealedAuditService extends Context.Service<
  SealedAuditService,
  SealedAuditServiceShape
>()("harpia/security/SealedAuditService") {
  static readonly makeWithMaxEntries = Effect.fn("SealedAuditService.make")(function* (
    maxEntries: number,
  ) {
    const secretStore = yield* ServerSecretStore.ServerSecretStore;
    const keyring = yield* KeyringService;
    const lock = yield* Semaphore.make(1);

    const loadState = Effect.gen(function* (): Effect.fn.Return<
      StoredSealedAuditState,
      VaultOperationError
    > {
      const raw = yield* secretStore.get(SEALED_AUDIT_STORE_NAME).pipe(
        Effect.mapError(
          (cause) =>
            new VaultOperationError({
              code: "crypto_error",
              detail: `Failed to read sealed audit log: ${cause.message}`,
            }),
        ),
      );
      if (Option.isNone(raw)) {
        return { v: 1, nextSeq: 1, checkpoint: null, entries: [] };
      }
      return yield* decodeAuditState(Buffer.from(raw.value).toString("utf8")).pipe(
        Effect.mapError(
          (cause) =>
            new VaultOperationError({
              code: "crypto_error",
              detail: `Corrupted sealed audit log: ${String(cause)}`,
            }),
        ),
      );
    });

    const saveState = Effect.fn("SealedAuditService.saveState")(function* (
      state: StoredSealedAuditState,
    ) {
      const encoded = yield* encodeAuditState(state).pipe(
        Effect.mapError(
          (cause) =>
            new VaultOperationError({
              code: "crypto_error",
              detail: `Failed to serialize sealed audit log: ${String(cause)}`,
            }),
        ),
      );
      yield* secretStore.set(SEALED_AUDIT_STORE_NAME, Buffer.from(encoded, "utf8")).pipe(
        Effect.mapError(
          (cause) =>
            new VaultOperationError({
              code: "crypto_error",
              detail: `Failed to persist sealed audit log: ${cause.message}`,
            }),
        ),
      );
    });

    const verifyState = Effect.fn("SealedAuditService.verifyState")(function* (
      state: StoredSealedAuditState,
    ): Effect.fn.Return<SealedAuditVerification, VaultOperationError> {
      const status = yield* keyring.getStatus();
      const publicKeys = yield* keyring.getPublicKeys();
      const exportedAt = DateTime.formatIso(yield* DateTime.now);
      const hmacKey = yield* keyring.getAuditHmacKey();
      try {
        const bundle: SealedAuditBundle = {
          version: 1,
          exportedAt,
          publicKeys: [...publicKeys],
          checkpoint: state.checkpoint,
          entries: state.entries,
        };

        const offline = verifySealedAuditBundle(bundle);
        if (!offline.valid) {
          return {
            valid: false,
            totalEntries: state.entries.length,
            verifiedEntries: offline.verifiedEntries,
            pqcSigned: status.signingAlgorithm === "ed25519+ml-dsa-65",
            hasCheckpoint: state.checkpoint !== null,
            activeKeyId: status.activeKeyId,
            ...(offline.failureReason !== undefined
              ? { failureReason: offline.failureReason }
              : {}),
          };
        }

        let expectedPrevHash =
          state.checkpoint !== null ? state.checkpoint.anchorPrevHash : AUDIT_GENESIS_HASH;
        let pqcAll =
          (state.checkpoint === null || state.checkpoint.signingAlg === "ed25519+ml-dsa-65") &&
          (state.entries.length > 0 || status.signingAlgorithm === "ed25519+ml-dsa-65");
        let verifiedCount = 0;

        for (const entry of state.entries) {
          const recomputed = computeKeyedAuditHash(
            hmacKey,
            expectedPrevHash,
            canonicalAuditPayload(entry),
          );
          if (recomputed !== entry.entryHash) {
            return {
              valid: false,
              totalEntries: state.entries.length,
              verifiedEntries: verifiedCount,
              pqcSigned: false,
              hasCheckpoint: state.checkpoint !== null,
              activeKeyId: status.activeKeyId,
              failureReason: `Keyed HMAC mismatch at seq=${entry.seq}.`,
            };
          }
          if (entry.signingAlg !== "ed25519+ml-dsa-65") {
            pqcAll = false;
          }
          expectedPrevHash = entry.entryHash;
          verifiedCount += 1;
        }

        return {
          valid: true,
          totalEntries: state.entries.length,
          verifiedEntries: verifiedCount,
          pqcSigned: pqcAll,
          hasCheckpoint: state.checkpoint !== null,
          activeKeyId: status.activeKeyId,
        };
      } finally {
        zeroizeBuffer(hmacKey);
      }
    });

    const append = Effect.fn("SealedAuditService.append")(function* (
      input: AppendSealedAuditInput,
    ) {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const state = yield* loadState;
          const hmacKey = yield* keyring.getAuditHmacKey();
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const seq = state.nextSeq;
          const prevHash =
            state.entries.length > 0
              ? state.entries[state.entries.length - 1]!.entryHash
              : state.checkpoint !== null
                ? state.checkpoint.anchorPrevHash
                : AUDIT_GENESIS_HASH;

          const id = `aud_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
          const base = {
            seq,
            id,
            timestamp: nowIso,
            domain: input.domain,
            actor: input.actor,
            ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
            ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
            action: input.action,
            targetType: input.targetType,
            targetName: input.targetName,
            outcome: input.outcome,
            ...(input.detail !== undefined ? { detail: input.detail } : {}),
          };
          const canonical = canonicalAuditPayload(base);
          let entryHash: string;
          try {
            entryHash = computeKeyedAuditHash(hmacKey, prevHash, canonical);
          } finally {
            zeroizeBuffer(hmacKey);
          }
          const signed = yield* keyring.sign(
            "audit-entry",
            signedEntryPayload(prevHash, entryHash, canonical),
          );

          const entry: SealedAuditEntry = {
            ...base,
            prevHash,
            entryHash,
            keyId: signed.keyId,
            signingAlg: signed.signingAlg,
            signature: signed.signature,
          };

          let nextEntries = [...state.entries, entry];
          let nextCheckpoint = state.checkpoint;

          if (nextEntries.length > maxEntries) {
            const dropCount = nextEntries.length - maxEntries;
            const retained = nextEntries.slice(dropCount);
            const firstRetained = retained[0]!;
            const cpBase = {
              firstSeq: firstRetained.seq,
              anchorPrevHash: firstRetained.prevHash,
              anchorHash: firstRetained.entryHash,
              createdAt: nowIso,
            };
            const cpSigned = yield* keyring.sign(
              "audit-checkpoint",
              canonicalCheckpointPayload(cpBase),
            );
            nextCheckpoint = {
              ...cpBase,
              keyId: cpSigned.keyId,
              signingAlg: cpSigned.signingAlg,
              signature: cpSigned.signature,
            };
            nextEntries = retained;
          }

          yield* saveState({
            v: 1,
            nextSeq: seq + 1,
            checkpoint: nextCheckpoint,
            entries: nextEntries,
          });
          return entry;
        }),
      );
    });

    const appendBestEffort = (input: AppendSealedAuditInput) =>
      append(input).pipe(Effect.ignoreCause({ log: true }));

    const verify = Effect.fn("SealedAuditService.verify")(function* () {
      const state = yield* loadState;
      return yield* verifyState(state);
    });

    const list = Effect.fn("SealedAuditService.list")(function* (options?: {
      readonly domain?: SealedAuditDomain | undefined;
      readonly limit?: number | undefined;
    }) {
      const state = yield* loadState;
      const verification = yield* verifyState(state);
      const filtered =
        options?.domain !== undefined
          ? state.entries.filter((e) => e.domain === options.domain)
          : state.entries;
      const limit = options?.limit ?? 100;
      const latest = filtered.slice(-limit).toReversed();
      return { verification, entries: latest };
    });

    const exportBundle = Effect.fn("SealedAuditService.exportBundle")(function* () {
      const state = yield* loadState;
      const publicKeys = yield* keyring.getPublicKeys();
      return {
        version: 1,
        exportedAt: DateTime.formatIso(yield* DateTime.now),
        publicKeys: [...publicKeys],
        checkpoint: state.checkpoint,
        entries: state.entries,
      } satisfies SealedAuditBundle;
    });

    return {
      append,
      appendBestEffort,
      list,
      verify,
      exportBundle,
    } satisfies SealedAuditServiceShape;
  });

  static readonly make = SealedAuditService.makeWithMaxEntries(DEFAULT_MAX_SEALED_ENTRIES);
  static readonly layer = Layer.effect(SealedAuditService, SealedAuditService.make);
}
