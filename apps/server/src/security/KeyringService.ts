// oxlint-disable effecttsgo/node-builtin-import -- Keyring generates random audit HMAC keys via node:crypto.
import * as NodeCrypto from "node:crypto";
import {
  VaultOperationError,
  type HybridSignature,
  type SealedAuditPublicKeyRecord,
  type SecurityCryptoStatus,
  type SecurityCryptoSuite,
  type SecuritySigningAlgorithm,
  type VaultMasterKeyBackend,
} from "@harpia/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  decryptAesGcm,
  encryptAesGcm,
  resolveMasterKey,
  VaultEncryptedEnvelopeV1,
  type VaultEncryptedEnvelope,
} from "../vault/VaultCrypto.ts";
import {
  bundleSigningAlgorithm,
  bundleSupportsHybridKem,
  decryptHybridV2,
  encryptHybridV2,
  generateHybridKeyBundle,
  isNativePqcSupported,
  signHybrid,
  toPublicKeyRecord,
  verifyHybrid,
  type SerializedHybridKeyBundle,
} from "./HarpiaCrypto.ts";

const KEYRING_STORE_NAME = "harpia-keyring-v1";
const KEYRING_AAD = "harpia-keyring:v1";

const StoredHybridKeyBundle = Schema.Struct({
  keyId: Schema.String,
  createdAt: Schema.String,
  x25519PublicKeyDer: Schema.String,
  x25519PrivateKeyDer: Schema.String,
  mlKem768PublicKeyDer: Schema.optionalKey(Schema.String),
  mlKem768PrivateKeyDer: Schema.optionalKey(Schema.String),
  ed25519PublicKeyDer: Schema.String,
  ed25519PrivateKeyDer: Schema.String,
  mlDsa65PublicKeyDer: Schema.optionalKey(Schema.String),
  mlDsa65PrivateKeyDer: Schema.optionalKey(Schema.String),
});

const StoredKeyringPayload = Schema.Struct({
  v: Schema.Literal(1),
  activeKeyId: Schema.String,
  auditHmacKeyBase64: Schema.String,
  lastRotatedAt: Schema.NullOr(Schema.String),
  keys: Schema.Array(StoredHybridKeyBundle),
});
type StoredKeyringPayload = typeof StoredKeyringPayload.Type;

const decodeStoredKeyring = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredKeyringPayload));
const encodeStoredKeyring = Schema.encodeUnknownEffect(Schema.fromJsonString(StoredKeyringPayload));
const decodeEnvelopeV1 = Schema.decodeUnknownEffect(
  Schema.fromJsonString(VaultEncryptedEnvelopeV1),
);
const encodeEnvelopeV1 = Schema.encodeUnknownEffect(
  Schema.fromJsonString(VaultEncryptedEnvelopeV1),
);

export interface KeyringServiceShape {
  readonly keyBackend: VaultMasterKeyBackend;
  readonly getStatus: () => Effect.Effect<SecurityCryptoStatus, VaultOperationError>;
  readonly encrypt: (
    plaintext: string,
    aad: string,
  ) => Effect.Effect<VaultEncryptedEnvelope, VaultOperationError>;
  readonly decrypt: (
    envelope: VaultEncryptedEnvelope,
    aad: string,
  ) => Effect.Effect<string, VaultOperationError>;
  readonly sign: (
    context: string,
    payload: string,
  ) => Effect.Effect<
    {
      readonly keyId: string;
      readonly signingAlg: SecuritySigningAlgorithm;
      readonly signature: HybridSignature;
    },
    VaultOperationError
  >;
  readonly verify: (
    keyId: string,
    context: string,
    payload: string,
    signingAlg: SecuritySigningAlgorithm,
    signature: HybridSignature,
  ) => Effect.Effect<boolean, VaultOperationError>;
  readonly getAuditHmacKey: () => Effect.Effect<Uint8Array, VaultOperationError>;
  readonly getPublicKeys: () => Effect.Effect<
    ReadonlyArray<SealedAuditPublicKeyRecord>,
    VaultOperationError
  >;
  readonly rotateKey: () => Effect.Effect<
    {
      readonly previousKeyId: string;
      readonly newKeyId: string;
      readonly suite: SecurityCryptoSuite;
      readonly rotatedAt: string;
    },
    VaultOperationError
  >;
}

export class KeyringService extends Context.Service<KeyringService, KeyringServiceShape>()(
  "harpia/security/KeyringService",
) {
  static readonly make = Effect.gen(function* () {
    const secretStore = yield* ServerSecretStore.ServerSecretStore;
    const { key: masterKey, backend: keyBackend } = yield* resolveMasterKey(secretStore).pipe(
      Effect.mapError(
        (cause) =>
          new VaultOperationError({
            code: "crypto_error",
            detail: `Failed to resolve vault master key: ${String(cause)}`,
          }),
      ),
    );
    const lock = yield* Semaphore.make(1);

    const persistKeyring = Effect.fn("KeyringService.persistKeyring")(function* (
      state: StoredKeyringPayload,
    ) {
      const json = yield* encodeStoredKeyring(state).pipe(
        Effect.mapError(
          (cause) =>
            new VaultOperationError({
              code: "crypto_error",
              detail: `Failed to serialize keyring: ${String(cause)}`,
            }),
        ),
      );
      const envelope = encryptAesGcm(masterKey, json, KEYRING_AAD);
      const encoded = yield* encodeEnvelopeV1(envelope).pipe(
        Effect.mapError(
          (cause) =>
            new VaultOperationError({
              code: "crypto_error",
              detail: `Failed to encode keyring envelope: ${String(cause)}`,
            }),
        ),
      );
      yield* secretStore.set(KEYRING_STORE_NAME, Buffer.from(encoded, "utf8")).pipe(
        Effect.mapError(
          (cause) =>
            new VaultOperationError({
              code: "crypto_error",
              detail: `Failed to persist keyring: ${cause.message}`,
            }),
        ),
      );
    });

    const loadOrCreateKeyring = Effect.gen(function* () {
      const existing = yield* secretStore.get(KEYRING_STORE_NAME).pipe(
        Effect.mapError(
          (cause) =>
            new VaultOperationError({
              code: "crypto_error",
              detail: `Failed to read keyring: ${cause.message}`,
            }),
        ),
      );
      if (Option.isSome(existing)) {
        const raw = Buffer.from(existing.value).toString("utf8");
        const envelope = yield* decodeEnvelopeV1(raw).pipe(
          Effect.mapError(
            (cause) =>
              new VaultOperationError({
                code: "crypto_error",
                detail: `Corrupted keyring envelope: ${String(cause)}`,
              }),
          ),
        );
        const decrypted = yield* Effect.try({
          try: () => decryptAesGcm(masterKey, envelope, KEYRING_AAD),
          catch: (cause) =>
            new VaultOperationError({
              code: "crypto_error",
              detail: `Failed to decrypt keyring: ${cause instanceof Error ? cause.message : String(cause)}`,
            }),
        });
        return yield* decodeStoredKeyring(decrypted).pipe(
          Effect.mapError(
            (cause) =>
              new VaultOperationError({
                code: "crypto_error",
                detail: `Invalid keyring payload: ${String(cause)}`,
              }),
          ),
        );
      }

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const initialKey = generateHybridKeyBundle(nowIso);
      const initial: StoredKeyringPayload = {
        v: 1,
        activeKeyId: initialKey.keyId,
        auditHmacKeyBase64: NodeCrypto.randomBytes(32).toString("base64"),
        lastRotatedAt: null,
        keys: [initialKey],
      };
      yield* persistKeyring(initial);
      return initial;
    });

    const stateRef = yield* Ref.make<StoredKeyringPayload>(yield* loadOrCreateKeyring);

    const activeBundle = Effect.gen(function* () {
      const state = yield* Ref.get(stateRef);
      const found = state.keys.find((k) => k.keyId === state.activeKeyId);
      if (!found) {
        return yield* new VaultOperationError({
          code: "crypto_error",
          detail: `Active keyring key ${state.activeKeyId} not found.`,
        });
      }
      return found as SerializedHybridKeyBundle;
    });

    const getStatus = Effect.fn("KeyringService.getStatus")(function* () {
      const state = yield* Ref.get(stateRef);
      const active = yield* activeBundle;
      const pqcSupported = isNativePqcSupported();
      const hybridKem = bundleSupportsHybridKem(active);
      const signingAlg = bundleSigningAlgorithm(active);
      return {
        suite: hybridKem ? "hybrid-pqc-v2" : "classical-v1",
        kemAlgorithm: hybridKem ? "x25519+ml-kem-768" : "aes-256-gcm-v1",
        signingAlgorithm: signingAlg,
        pqcSupported,
        activeKeyId: state.activeKeyId,
        keyringSize: state.keys.length,
        lastRotatedAt: state.lastRotatedAt,
      } satisfies SecurityCryptoStatus;
    });

    const encrypt = Effect.fn("KeyringService.encrypt")(function* (plaintext: string, aad: string) {
      const active = yield* activeBundle;
      return yield* Effect.try({
        try: () =>
          bundleSupportsHybridKem(active)
            ? encryptHybridV2(active, plaintext, aad)
            : encryptAesGcm(masterKey, plaintext, aad),
        catch: (cause) =>
          new VaultOperationError({
            code: "crypto_error",
            detail: `Encryption failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });
    });

    const decrypt = Effect.fn("KeyringService.decrypt")(function* (
      envelope: VaultEncryptedEnvelope,
      aad: string,
    ) {
      if (envelope.v === 1) {
        return yield* Effect.try({
          try: () => decryptAesGcm(masterKey, envelope, aad),
          catch: (cause) =>
            new VaultOperationError({
              code: "crypto_error",
              detail: `Legacy v1 decryption failed: ${cause instanceof Error ? cause.message : String(cause)}`,
            }),
        });
      }
      const state = yield* Ref.get(stateRef);
      const bundle = state.keys.find((k) => k.keyId === envelope.keyId);
      if (!bundle) {
        return yield* new VaultOperationError({
          code: "crypto_error",
          detail: `Key ${envelope.keyId} not found in keyring.`,
        });
      }
      return yield* Effect.try({
        try: () => decryptHybridV2(bundle as SerializedHybridKeyBundle, envelope, aad),
        catch: (cause) =>
          new VaultOperationError({
            code: "crypto_error",
            detail: `Hybrid v2 decryption failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });
    });

    const sign = Effect.fn("KeyringService.sign")(function* (context: string, payload: string) {
      const active = yield* activeBundle;
      return yield* Effect.try({
        try: () => {
          const signed = signHybrid(active, context, payload);
          return {
            keyId: active.keyId,
            signingAlg: signed.signingAlg,
            signature: signed.signature,
          };
        },
        catch: (cause) =>
          new VaultOperationError({
            code: "crypto_error",
            detail: `Hybrid signing failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });
    });

    const verify = Effect.fn("KeyringService.verify")(function* (
      keyId: string,
      context: string,
      payload: string,
      signingAlg: SecuritySigningAlgorithm,
      signature: HybridSignature,
    ) {
      const state = yield* Ref.get(stateRef);
      const bundle = state.keys.find((k) => k.keyId === keyId);
      if (!bundle) return false;
      return verifyHybrid(
        toPublicKeyRecord(bundle as SerializedHybridKeyBundle),
        context,
        payload,
        signingAlg,
        signature,
      );
    });

    const getAuditHmacKey = Effect.fn("KeyringService.getAuditHmacKey")(function* () {
      const state = yield* Ref.get(stateRef);
      return Uint8Array.from(Buffer.from(state.auditHmacKeyBase64, "base64"));
    });

    const getPublicKeys = Effect.fn("KeyringService.getPublicKeys")(function* () {
      const state = yield* Ref.get(stateRef);
      return state.keys.map((bundle) => toPublicKeyRecord(bundle as SerializedHybridKeyBundle));
    });

    const rotateKey = Effect.fn("KeyringService.rotateKey")(function* () {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const state = yield* Ref.get(stateRef);
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const nextKey = generateHybridKeyBundle(nowIso);
          const nextState: StoredKeyringPayload = {
            ...state,
            activeKeyId: nextKey.keyId,
            lastRotatedAt: nowIso,
            keys: [...state.keys, nextKey],
          };
          yield* persistKeyring(nextState);
          yield* Ref.set(stateRef, nextState);
          return {
            previousKeyId: state.activeKeyId,
            newKeyId: nextKey.keyId,
            suite: (bundleSupportsHybridKem(nextKey)
              ? "hybrid-pqc-v2"
              : "classical-v1") as SecurityCryptoSuite,
            rotatedAt: nowIso,
          };
        }),
      );
    });

    return {
      keyBackend,
      getStatus,
      encrypt,
      decrypt,
      sign,
      verify,
      getAuditHmacKey,
      getPublicKeys,
      rotateKey,
    } satisfies KeyringServiceShape;
  });

  static readonly layer = Layer.effect(KeyringService, KeyringService.make);
}
