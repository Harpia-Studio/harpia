// oxlint-disable effecttsgo/node-builtin-import -- Post-quantum hybrid cryptography relies on Node 26 / OpenSSL 3.5 native node:crypto primitives.
import * as NodeCrypto from "node:crypto";
import type { HybridSignature, SecuritySigningAlgorithm } from "@harpia/contracts";
import * as Schema from "effect/Schema";

const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;
const DEK_LENGTH_BYTES = 32;

export const HybridEncryptedEnvelopeV2 = Schema.Struct({
  v: Schema.Literal(2),
  alg: Schema.Literal("x25519+ml-kem-768+aes-256-gcm"),
  keyId: Schema.String,
  ephemeralX25519Pub: Schema.String,
  mlKem768Ciphertext: Schema.String,
  iv: Schema.String,
  tag: Schema.String,
  ciphertext: Schema.String,
});
export type HybridEncryptedEnvelopeV2 = typeof HybridEncryptedEnvelopeV2.Type;

export interface SerializedHybridKeyBundle {
  readonly keyId: string;
  readonly createdAt: string;
  readonly x25519PublicKeyDer: string;
  readonly x25519PrivateKeyDer: string;
  readonly mlKem768PublicKeyDer?: string;
  readonly mlKem768PrivateKeyDer?: string;
  readonly ed25519PublicKeyDer: string;
  readonly ed25519PrivateKeyDer: string;
  readonly mlDsa65PublicKeyDer?: string;
  readonly mlDsa65PrivateKeyDer?: string;
}

export interface SerializedHybridPublicKey {
  readonly keyId: string;
  readonly createdAt: string;
  readonly ed25519PublicKeyDer: string;
  readonly mlDsa65PublicKeyDer?: string;
}

interface CryptoWithKem {
  encapsulate?: (publicKey: NodeCrypto.KeyObject) => {
    readonly sharedKey: Buffer;
    readonly ciphertext: Buffer;
  };
  decapsulate?: (privateKey: NodeCrypto.KeyObject, ciphertext: Uint8Array) => Buffer;
}

const kemCrypto = NodeCrypto as unknown as CryptoWithKem;

let cachedPqcSupport: boolean | null = null;

export function isNativePqcSupported(): boolean {
  if (cachedPqcSupport !== null) return cachedPqcSupport;
  try {
    if (
      typeof kemCrypto.encapsulate !== "function" ||
      typeof kemCrypto.decapsulate !== "function"
    ) {
      cachedPqcSupport = false;
      return false;
    }
    const kemKp = (
      NodeCrypto.generateKeyPairSync as unknown as (type: string) => {
        publicKey: NodeCrypto.KeyObject;
        privateKey: NodeCrypto.KeyObject;
      }
    )("ml-kem-768");
    const dsaKp = (
      NodeCrypto.generateKeyPairSync as unknown as (type: string) => {
        publicKey: NodeCrypto.KeyObject;
        privateKey: NodeCrypto.KeyObject;
      }
    )("ml-dsa-65");
    cachedPqcSupport =
      kemKp.publicKey.asymmetricKeyType === "ml-kem-768" &&
      dsaKp.publicKey.asymmetricKeyType === "ml-dsa-65";
  } catch {
    cachedPqcSupport = false;
  }
  return cachedPqcSupport;
}

export function zeroizeBuffer(buffer: Uint8Array): void {
  buffer.fill(0);
}

function generateKeyId(): string {
  return `hkey_${NodeCrypto.randomBytes(8).toString("hex")}`;
}

export function generateHybridKeyBundle(createdAt: string): SerializedHybridKeyBundle {
  const keyId = generateKeyId();
  const x25519 = NodeCrypto.generateKeyPairSync("x25519");
  const ed25519 = NodeCrypto.generateKeyPairSync("ed25519");

  const base: SerializedHybridKeyBundle = {
    keyId,
    createdAt,
    x25519PublicKeyDer: x25519.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    x25519PrivateKeyDer: x25519.privateKey
      .export({ type: "pkcs8", format: "der" })
      .toString("base64"),
    ed25519PublicKeyDer: ed25519.publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64"),
    ed25519PrivateKeyDer: ed25519.privateKey
      .export({ type: "pkcs8", format: "der" })
      .toString("base64"),
  };

  if (!isNativePqcSupported()) {
    return base;
  }

  const genRaw = NodeCrypto.generateKeyPairSync as unknown as (type: string) => {
    publicKey: NodeCrypto.KeyObject;
    privateKey: NodeCrypto.KeyObject;
  };
  const mlKem = genRaw("ml-kem-768");
  const mlDsa = genRaw("ml-dsa-65");

  return {
    ...base,
    mlKem768PublicKeyDer: mlKem.publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64"),
    mlKem768PrivateKeyDer: mlKem.privateKey
      .export({ type: "pkcs8", format: "der" })
      .toString("base64"),
    mlDsa65PublicKeyDer: mlDsa.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    mlDsa65PrivateKeyDer: mlDsa.privateKey
      .export({ type: "pkcs8", format: "der" })
      .toString("base64"),
  };
}

export function toPublicKeyRecord(bundle: SerializedHybridKeyBundle): SerializedHybridPublicKey {
  return {
    keyId: bundle.keyId,
    createdAt: bundle.createdAt,
    ed25519PublicKeyDer: bundle.ed25519PublicKeyDer,
    ...(bundle.mlDsa65PublicKeyDer !== undefined
      ? { mlDsa65PublicKeyDer: bundle.mlDsa65PublicKeyDer }
      : {}),
  };
}

export function bundleSupportsHybridKem(bundle: SerializedHybridKeyBundle): boolean {
  return (
    isNativePqcSupported() &&
    typeof bundle.mlKem768PublicKeyDer === "string" &&
    typeof bundle.mlKem768PrivateKeyDer === "string"
  );
}

export function bundleSigningAlgorithm(
  bundle: SerializedHybridKeyBundle,
): SecuritySigningAlgorithm {
  return isNativePqcSupported() &&
    typeof bundle.mlDsa65PublicKeyDer === "string" &&
    typeof bundle.mlDsa65PrivateKeyDer === "string"
    ? "ed25519+ml-dsa-65"
    : "ed25519";
}

function kemTranscriptDigest(
  keyId: string,
  recipientX25519PubDer: string,
  ephemeralX25519PubDer: string,
  mlKemCiphertextB64: string,
  aad: string,
): string {
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        "harpia-hybrid-v2",
        keyId,
        recipientX25519PubDer,
        ephemeralX25519PubDer,
        mlKemCiphertextB64,
        aad,
      ]),
      "utf8",
    )
    .digest("hex");
}

function deriveHybridDek(
  ssX25519: Buffer,
  ssMlKem: Buffer,
  keyId: string,
  transcriptHash: string,
): Uint8Array {
  const ikm = Buffer.concat([ssX25519, ssMlKem]);
  try {
    const derived = NodeCrypto.hkdfSync(
      "sha256",
      ikm,
      Buffer.from(keyId, "utf8"),
      Buffer.from(`harpia-hybrid-v2:${transcriptHash}`, "utf8"),
      DEK_LENGTH_BYTES,
    );
    return new Uint8Array(derived);
  } finally {
    zeroizeBuffer(ikm);
  }
}

export interface SerializedHybridEncryptionPublicKey {
  readonly keyId: string;
  readonly x25519PublicKeyDer: string;
  readonly mlKem768PublicKeyDer: string;
}

export function encryptHybridV2ForRecipient(
  recipient: SerializedHybridEncryptionPublicKey,
  plaintext: string,
  aad: string,
): HybridEncryptedEnvelopeV2 {
  if (!isNativePqcSupported() || !kemCrypto.encapsulate) {
    throw new Error("Native ML-KEM-768 hybrid encryption is unavailable in this runtime.");
  }

  const recipientX25519Pub = NodeCrypto.createPublicKey({
    key: Buffer.from(recipient.x25519PublicKeyDer, "base64"),
    format: "der",
    type: "spki",
  });
  const recipientMlKemPub = NodeCrypto.createPublicKey({
    key: Buffer.from(recipient.mlKem768PublicKeyDer, "base64"),
    format: "der",
    type: "spki",
  });

  const ephemeral = NodeCrypto.generateKeyPairSync("x25519");
  const ephemeralX25519PubB64 = ephemeral.publicKey
    .export({ type: "spki", format: "der" })
    .toString("base64");
  let ssX25519: Buffer | null = null;
  let ssMlKem: Buffer | null = null;
  let dek: Uint8Array | null = null;
  let plainBuf: Buffer | null = null;

  try {
    ssX25519 = NodeCrypto.diffieHellman({
      privateKey: ephemeral.privateKey,
      publicKey: recipientX25519Pub,
    });
    const encapsulated = kemCrypto.encapsulate(recipientMlKemPub);
    ssMlKem = encapsulated.sharedKey;
    const mlKemCiphertextB64 = encapsulated.ciphertext.toString("base64");
    const transcriptHash = kemTranscriptDigest(
      recipient.keyId,
      recipient.x25519PublicKeyDer,
      ephemeralX25519PubB64,
      mlKemCiphertextB64,
      aad,
    );
    dek = deriveHybridDek(ssX25519, ssMlKem, recipient.keyId, transcriptHash);
    plainBuf = Buffer.from(plaintext, "utf8");

    const iv = NodeCrypto.randomBytes(IV_LENGTH_BYTES);
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", dek, iv, {
      authTagLength: AUTH_TAG_LENGTH_BYTES,
    });
    cipher.setAAD(Buffer.from(`harpia-hybrid-v2:${transcriptHash}`, "utf8"));
    const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const tag = cipher.getAuthTag();

    return {
      v: 2,
      alg: "x25519+ml-kem-768+aes-256-gcm",
      keyId: recipient.keyId,
      ephemeralX25519Pub: ephemeralX25519PubB64,
      mlKem768Ciphertext: mlKemCiphertextB64,
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: encrypted.toString("base64"),
    };
  } finally {
    if (ssX25519) zeroizeBuffer(ssX25519);
    if (ssMlKem) zeroizeBuffer(ssMlKem);
    if (dek) zeroizeBuffer(dek);
    if (plainBuf) zeroizeBuffer(plainBuf);
  }
}

export function generateRoomKeyB64(): string {
  return NodeCrypto.randomBytes(DEK_LENGTH_BYTES).toString("base64");
}

export interface RoomEncryptedBlob {
  readonly v: 1;
  readonly alg: "aes-256-gcm";
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

export function encryptRoomBlob(
  roomKeyB64: string,
  plaintext: string,
  aad: string,
): RoomEncryptedBlob {
  const key = Buffer.from(roomKeyB64, "base64");
  const plainBuf = Buffer.from(plaintext, "utf8");
  try {
    if (key.byteLength !== DEK_LENGTH_BYTES) {
      throw new Error("Invalid room key length.");
    }
    const iv = NodeCrypto.randomBytes(IV_LENGTH_BYTES);
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv, {
      authTagLength: AUTH_TAG_LENGTH_BYTES,
    });
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    return {
      v: 1,
      alg: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: encrypted.toString("base64"),
    };
  } finally {
    zeroizeBuffer(key);
    zeroizeBuffer(plainBuf);
  }
}

export function decryptRoomBlob(roomKeyB64: string, blob: RoomEncryptedBlob, aad: string): string {
  if (
    typeof blob?.iv !== "string" ||
    typeof blob?.tag !== "string" ||
    typeof blob?.ciphertext !== "string"
  ) {
    throw new Error("Malformed encrypted room blob.");
  }
  const key = Buffer.from(roomKeyB64, "base64");
  try {
    if (key.byteLength !== DEK_LENGTH_BYTES) {
      throw new Error("Invalid room key length.");
    }
    const iv = Buffer.from(blob.iv, "base64");
    const tag = Buffer.from(blob.tag, "base64");
    if (iv.byteLength !== IV_LENGTH_BYTES || tag.byteLength !== AUTH_TAG_LENGTH_BYTES) {
      throw new Error("Invalid room blob IV or auth tag length.");
    }
    const ciphertext = Buffer.from(blob.ciphertext, "base64");
    const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, iv, {
      authTagLength: AUTH_TAG_LENGTH_BYTES,
    });
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } finally {
    zeroizeBuffer(key);
  }
}

export function encryptHybridV2(
  bundle: SerializedHybridKeyBundle,
  plaintext: string,
  aad: string,
): HybridEncryptedEnvelopeV2 {
  if (!bundleSupportsHybridKem(bundle) || !kemCrypto.encapsulate) {
    throw new Error("Native ML-KEM-768 hybrid encryption is unavailable in this runtime.");
  }

  const recipientX25519Pub = NodeCrypto.createPublicKey({
    key: Buffer.from(bundle.x25519PublicKeyDer, "base64"),
    format: "der",
    type: "spki",
  });
  const recipientMlKemPub = NodeCrypto.createPublicKey({
    key: Buffer.from(bundle.mlKem768PublicKeyDer!, "base64"),
    format: "der",
    type: "spki",
  });

  const ephemeral = NodeCrypto.generateKeyPairSync("x25519");
  const ephemeralX25519PubB64 = ephemeral.publicKey
    .export({ type: "spki", format: "der" })
    .toString("base64");
  let ssX25519: Buffer | null = null;
  let ssMlKem: Buffer | null = null;
  let dek: Uint8Array | null = null;
  let plainBuf: Buffer | null = null;

  try {
    ssX25519 = NodeCrypto.diffieHellman({
      privateKey: ephemeral.privateKey,
      publicKey: recipientX25519Pub,
    });
    const encapsulated = kemCrypto.encapsulate(recipientMlKemPub);
    ssMlKem = encapsulated.sharedKey;
    const mlKemCiphertextB64 = encapsulated.ciphertext.toString("base64");
    const transcriptHash = kemTranscriptDigest(
      bundle.keyId,
      bundle.x25519PublicKeyDer,
      ephemeralX25519PubB64,
      mlKemCiphertextB64,
      aad,
    );
    dek = deriveHybridDek(ssX25519, ssMlKem, bundle.keyId, transcriptHash);
    plainBuf = Buffer.from(plaintext, "utf8");

    const iv = NodeCrypto.randomBytes(IV_LENGTH_BYTES);
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", dek, iv, {
      authTagLength: AUTH_TAG_LENGTH_BYTES,
    });
    cipher.setAAD(Buffer.from(`harpia-hybrid-v2:${transcriptHash}`, "utf8"));
    const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const tag = cipher.getAuthTag();

    return {
      v: 2,
      alg: "x25519+ml-kem-768+aes-256-gcm",
      keyId: bundle.keyId,
      ephemeralX25519Pub: ephemeralX25519PubB64,
      mlKem768Ciphertext: mlKemCiphertextB64,
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: encrypted.toString("base64"),
    };
  } finally {
    if (ssX25519) zeroizeBuffer(ssX25519);
    if (ssMlKem) zeroizeBuffer(ssMlKem);
    if (dek) zeroizeBuffer(dek);
    if (plainBuf) zeroizeBuffer(plainBuf);
  }
}

export function decryptHybridV2(
  bundle: SerializedHybridKeyBundle,
  envelope: HybridEncryptedEnvelopeV2,
  aad: string,
): string {
  if (!bundleSupportsHybridKem(bundle) || !kemCrypto.decapsulate) {
    throw new Error("Native ML-KEM-768 hybrid decryption is unavailable in this runtime.");
  }
  if (envelope.keyId !== bundle.keyId) {
    throw new Error(
      `Envelope keyId mismatch: expected ${bundle.keyId}, received ${envelope.keyId}.`,
    );
  }

  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  if (iv.byteLength !== IV_LENGTH_BYTES || tag.byteLength !== AUTH_TAG_LENGTH_BYTES) {
    throw new Error("Invalid hybrid encrypted envelope parameters.");
  }

  const x25519PrivDer = Buffer.from(bundle.x25519PrivateKeyDer, "base64");
  const mlKemPrivDer = Buffer.from(bundle.mlKem768PrivateKeyDer!, "base64");
  let ssX25519: Buffer | null = null;
  let ssMlKem: Buffer | null = null;
  let dek: Uint8Array | null = null;

  try {
    const recipientX25519Priv = NodeCrypto.createPrivateKey({
      key: x25519PrivDer,
      format: "der",
      type: "pkcs8",
    });
    const ephemeralX25519Pub = NodeCrypto.createPublicKey({
      key: Buffer.from(envelope.ephemeralX25519Pub, "base64"),
      format: "der",
      type: "spki",
    });
    if (ephemeralX25519Pub.asymmetricKeyType !== "x25519") {
      throw new Error("Invalid ephemeral public key type: expected x25519.");
    }
    const recipientMlKemPriv = NodeCrypto.createPrivateKey({
      key: mlKemPrivDer,
      format: "der",
      type: "pkcs8",
    });

    ssX25519 = NodeCrypto.diffieHellman({
      privateKey: recipientX25519Priv,
      publicKey: ephemeralX25519Pub,
    });
    ssMlKem = kemCrypto.decapsulate(
      recipientMlKemPriv,
      Buffer.from(envelope.mlKem768Ciphertext, "base64"),
    );
    const transcriptHash = kemTranscriptDigest(
      bundle.keyId,
      bundle.x25519PublicKeyDer,
      envelope.ephemeralX25519Pub,
      envelope.mlKem768Ciphertext,
      aad,
    );
    dek = deriveHybridDek(ssX25519, ssMlKem, bundle.keyId, transcriptHash);

    const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", dek, iv, {
      authTagLength: AUTH_TAG_LENGTH_BYTES,
    });
    decipher.setAAD(Buffer.from(`harpia-hybrid-v2:${transcriptHash}`, "utf8"));
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    try {
      return decrypted.toString("utf8");
    } finally {
      zeroizeBuffer(decrypted);
    }
  } finally {
    zeroizeBuffer(x25519PrivDer);
    zeroizeBuffer(mlKemPrivDer);
    if (ssX25519) zeroizeBuffer(ssX25519);
    if (ssMlKem) zeroizeBuffer(ssMlKem);
    if (dek) zeroizeBuffer(dek);
  }
}

function buildSigningMessage(
  keyId: string,
  signingAlg: SecuritySigningAlgorithm,
  context: string,
  payload: string,
): Buffer {
  return Buffer.from(
    JSON.stringify(["harpia-sig-v1", keyId, signingAlg, context, payload]),
    "utf8",
  );
}

export function signHybrid(
  bundle: SerializedHybridKeyBundle,
  context: string,
  payload: string,
): { readonly signingAlg: SecuritySigningAlgorithm; readonly signature: HybridSignature } {
  const signingAlg = bundleSigningAlgorithm(bundle);
  const message = buildSigningMessage(bundle.keyId, signingAlg, context, payload);
  const edPrivDer = Buffer.from(bundle.ed25519PrivateKeyDer, "base64");
  const mlDsaPrivDer =
    signingAlg === "ed25519+ml-dsa-65" && bundle.mlDsa65PrivateKeyDer
      ? Buffer.from(bundle.mlDsa65PrivateKeyDer, "base64")
      : null;

  try {
    const edPriv = NodeCrypto.createPrivateKey({
      key: edPrivDer,
      format: "der",
      type: "pkcs8",
    });
    const edSig = NodeCrypto.sign(null, message, edPriv).toString("base64");

    if (signingAlg === "ed25519+ml-dsa-65" && mlDsaPrivDer !== null) {
      const mlDsaPriv = NodeCrypto.createPrivateKey({
        key: mlDsaPrivDer,
        format: "der",
        type: "pkcs8",
      });
      const mlDsaSig = NodeCrypto.sign(null, message, mlDsaPriv).toString("base64");
      return {
        signingAlg: "ed25519+ml-dsa-65",
        signature: { ed25519: edSig, mlDsa65: mlDsaSig },
      };
    }

    return {
      signingAlg: "ed25519",
      signature: { ed25519: edSig },
    };
  } finally {
    zeroizeBuffer(edPrivDer);
    if (mlDsaPrivDer) zeroizeBuffer(mlDsaPrivDer);
  }
}

export function verifyHybrid(
  publicKey: SerializedHybridPublicKey,
  context: string,
  payload: string,
  signingAlg: SecuritySigningAlgorithm,
  signature: HybridSignature,
): boolean {
  try {
    if (signingAlg !== "ed25519" && signingAlg !== "ed25519+ml-dsa-65") {
      return false;
    }
    // Prevent downgrade: a PQC-capable key must never accept a classical-only signature.
    if (publicKey.mlDsa65PublicKeyDer !== undefined && signingAlg !== "ed25519+ml-dsa-65") {
      return false;
    }

    const message = buildSigningMessage(publicKey.keyId, signingAlg, context, payload);
    const edPub = NodeCrypto.createPublicKey({
      key: Buffer.from(publicKey.ed25519PublicKeyDer, "base64"),
      format: "der",
      type: "spki",
    });
    const edOk = NodeCrypto.verify(null, message, edPub, Buffer.from(signature.ed25519, "base64"));
    if (!edOk) return false;

    if (signingAlg === "ed25519+ml-dsa-65") {
      if (!signature.mlDsa65 || !publicKey.mlDsa65PublicKeyDer || !isNativePqcSupported()) {
        return false;
      }
      const mlDsaPub = NodeCrypto.createPublicKey({
        key: Buffer.from(publicKey.mlDsa65PublicKeyDer, "base64"),
        format: "der",
        type: "spki",
      });
      return NodeCrypto.verify(null, message, mlDsaPub, Buffer.from(signature.mlDsa65, "base64"));
    }

    return true;
  } catch {
    return false;
  }
}

export function computeKeyedAuditHash(
  hmacKey: Uint8Array,
  prevHash: string,
  canonicalPayload: string,
): string {
  return NodeCrypto.createHmac("sha256", hmacKey)
    .update(prevHash, "utf8")
    .update("\u0000", "utf8")
    .update(canonicalPayload, "utf8")
    .digest("hex");
}
