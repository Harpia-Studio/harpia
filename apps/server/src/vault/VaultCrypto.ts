// oxlint-disable effecttsgo/node-builtin-import -- AES-256-GCM and SHA-256 rely on Node's native OpenSSL crypto module.
import * as NodeCrypto from "node:crypto";
import { VaultOperationError, type VaultMasterKeyBackend } from "@harpia/contracts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { HybridEncryptedEnvelopeV2 } from "../security/HarpiaCrypto.ts";

const ENVELOPE_VERSION = 1;
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;
const MASTER_KEY_BYTES = 32;
const MASTER_KEY_STORE_NAME = "vault-master-key";

export const VaultEncryptedEnvelopeV1 = Schema.Struct({
  v: Schema.Literal(ENVELOPE_VERSION),
  alg: Schema.Literal("aes-256-gcm"),
  iv: Schema.String,
  tag: Schema.String,
  ciphertext: Schema.String,
});
export type VaultEncryptedEnvelopeV1 = typeof VaultEncryptedEnvelopeV1.Type;

export const VaultEncryptedEnvelope = Schema.Union([
  VaultEncryptedEnvelopeV1,
  HybridEncryptedEnvelopeV2,
]);
export type VaultEncryptedEnvelope = typeof VaultEncryptedEnvelope.Type;

export const VaultEnvelopeJson = Schema.fromJsonString(VaultEncryptedEnvelope);

export function zeroize(buffer: Uint8Array): void {
  buffer.fill(0);
}

export function maskSecretPreview(value: string): string {
  if (value.length < 8) {
    return "••••";
  }
  return `${value.slice(0, 3)}…${value.slice(-3)}`;
}

export function encryptAesGcm(
  key: Uint8Array,
  plaintext: string,
  aad: string,
): VaultEncryptedEnvelopeV1 {
  if (key.byteLength !== MASTER_KEY_BYTES) {
    throw new Error(`Vault master key must be ${MASTER_KEY_BYTES} bytes.`);
  }
  const iv = NodeCrypto.randomBytes(IV_LENGTH_BYTES);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv, {
    authTagLength: AUTH_TAG_LENGTH_BYTES,
  });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const plainBuf = Buffer.from(plaintext, "utf8");
  try {
    const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      v: ENVELOPE_VERSION,
      alg: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: encrypted.toString("base64"),
    };
  } finally {
    zeroize(plainBuf);
  }
}

export function decryptAesGcm(
  key: Uint8Array,
  envelope: VaultEncryptedEnvelopeV1,
  aad: string,
): string {
  if (key.byteLength !== MASTER_KEY_BYTES) {
    throw new Error(`Vault master key must be ${MASTER_KEY_BYTES} bytes.`);
  }
  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  if (iv.byteLength !== IV_LENGTH_BYTES || tag.byteLength !== AUTH_TAG_LENGTH_BYTES) {
    throw new Error("Invalid encrypted vault envelope parameters.");
  }
  const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, iv, {
    authTagLength: AUTH_TAG_LENGTH_BYTES,
  });
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  try {
    return decrypted.toString("utf8");
  } finally {
    zeroize(decrypted);
  }
}

export function computeAuditHash(prevHash: string, canonicalPayload: string): string {
  return NodeCrypto.createHash("sha256")
    .update(prevHash, "utf8")
    .update("\u0000", "utf8")
    .update(canonicalPayload, "utf8")
    .digest("hex");
}

function parseHexMasterKey(raw: string): Uint8Array | null {
  const trimmed = raw.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) return null;
  return Uint8Array.from(Buffer.from(trimmed, "hex"));
}

export interface ResolvedMasterKey {
  readonly key: Uint8Array;
  readonly backend: VaultMasterKeyBackend;
}

export const resolveMasterKey = Effect.fn("VaultCrypto.resolveMasterKey")(function* (
  secretStore: ServerSecretStore.ServerSecretStore["Service"],
  envKeyRaw?: string,
) {
  const envConfigKey = yield* Config.option(Config.String("HARPIA_VAULT_MASTER_KEY")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const rawEnvKey = envKeyRaw ?? Option.getOrUndefined(envConfigKey);
  if (rawEnvKey !== undefined && rawEnvKey.trim().length > 0) {
    const parsed = parseHexMasterKey(rawEnvKey);
    if (parsed === null) {
      return yield* new VaultOperationError({
        code: "crypto_error",
        detail: "HARPIA_VAULT_MASTER_KEY must be a 64-character hex string (32 bytes).",
      });
    }
    return { key: parsed, backend: "env_key" } satisfies ResolvedMasterKey;
  }

  const existing = yield* secretStore.get(MASTER_KEY_STORE_NAME);
  if (Option.isSome(existing) && existing.value.byteLength === MASTER_KEY_BYTES) {
    return { key: existing.value, backend: "file_key" } satisfies ResolvedMasterKey;
  }

  const created = yield* secretStore.getOrCreateRandom(MASTER_KEY_STORE_NAME, MASTER_KEY_BYTES);
  return { key: created, backend: "file_key" } satisfies ResolvedMasterKey;
});
