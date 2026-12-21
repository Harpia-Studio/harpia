import { describe, expect, it } from "@effect/vitest";

import {
  bundleSigningAlgorithm,
  bundleSupportsHybridKem,
  computeKeyedAuditHash,
  decryptHybridV2,
  encryptHybridV2,
  generateHybridKeyBundle,
  isNativePqcSupported,
  signHybrid,
  toPublicKeyRecord,
  verifyHybrid,
} from "./HarpiaCrypto.ts";

describe("HarpiaCrypto (PQC Hybrid Engine)", () => {
  it("detects native OpenSSL 3.5 PQC support on Node 26", () => {
    expect(isNativePqcSupported()).toBe(true);
  });

  it("encrypts and decrypts with X25519 + ML-KEM-768 + AES-256-GCM", () => {
    const bundle = generateHybridKeyBundle("2026-12-14T13:00:00.000Z");
    expect(bundleSupportsHybridKem(bundle)).toBe(true);

    const aad = "harpia-vault:v1:secret:test-secret";
    const plaintext = "sk_live_super_secret_quantum_safe_token_12345";
    const envelope = encryptHybridV2(bundle, plaintext, aad);

    expect(envelope.v).toBe(2);
    expect(envelope.alg).toBe("x25519+ml-kem-768+aes-256-gcm");
    expect(envelope.keyId).toBe(bundle.keyId);
    expect(decryptHybridV2(bundle, envelope, aad)).toBe(plaintext);

    // Wrong AAD must fail authentication
    expect(() => decryptHybridV2(bundle, envelope, "harpia-vault:v1:secret:wrong")).toThrow();

    // Tampered ML-KEM ciphertext must fail authentication
    const tamperedKem = {
      ...envelope,
      mlKem768Ciphertext: Buffer.from(
        Buffer.from(envelope.mlKem768Ciphertext, "base64").map((b, i) => (i === 0 ? b ^ 0xff : b)),
      ).toString("base64"),
    };
    expect(() => decryptHybridV2(bundle, tamperedKem, aad)).toThrow();
  });

  it("signs and verifies with Ed25519 + ML-DSA-65 and rejects partial tampering", () => {
    const bundle = generateHybridKeyBundle("2026-12-14T13:00:00.000Z");
    const pub = toPublicKeyRecord(bundle);
    expect(bundleSigningAlgorithm(bundle)).toBe("ed25519+ml-dsa-65");

    const signed = signHybrid(bundle, "audit-entry", "hash-abc-123");
    expect(signed.signingAlg).toBe("ed25519+ml-dsa-65");
    expect(signed.signature.mlDsa65).toBeTruthy();

    expect(
      verifyHybrid(pub, "audit-entry", "hash-abc-123", signed.signingAlg, signed.signature),
    ).toBe(true);

    // Wrong payload fails
    expect(
      verifyHybrid(pub, "audit-entry", "hash-tampered", signed.signingAlg, signed.signature),
    ).toBe(false);

    // Wrong context fails (domain separation)
    expect(
      verifyHybrid(pub, "policy-state", "hash-abc-123", signed.signingAlg, signed.signature),
    ).toBe(false);

    // Tampered ML-DSA-65 signature fails even when Ed25519 is intact
    const tamperedMlDsa = {
      ...signed.signature,
      mlDsa65: Buffer.from(
        Buffer.from(signed.signature.mlDsa65!, "base64").map((b, i) => (i === 0 ? b ^ 0xff : b)),
      ).toString("base64"),
    };
    expect(verifyHybrid(pub, "audit-entry", "hash-abc-123", signed.signingAlg, tamperedMlDsa)).toBe(
      false,
    );

    // Stripping ML-DSA-65 while declaring ed25519+ml-dsa-65 fails (no downgrade)
    expect(
      verifyHybrid(pub, "audit-entry", "hash-abc-123", "ed25519+ml-dsa-65", {
        ed25519: signed.signature.ed25519,
      }),
    ).toBe(false);

    // Downgrading signingAlg from ed25519+ml-dsa-65 to ed25519 on a PQC-capable key fails
    expect(
      verifyHybrid(pub, "audit-entry", "hash-abc-123", "ed25519", {
        ed25519: signed.signature.ed25519,
      }),
    ).toBe(false);
  });

  it("computes deterministic keyed HMAC-SHA256 audit hashes", () => {
    const keyA = new Uint8Array(32).fill(1);
    const keyB = new Uint8Array(32).fill(2);
    const h1 = computeKeyedAuditHash(keyA, "0".repeat(64), "entry-1");
    const h2 = computeKeyedAuditHash(keyA, "0".repeat(64), "entry-1");
    const h3 = computeKeyedAuditHash(keyB, "0".repeat(64), "entry-1");
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1).toHaveLength(64);
  });
});
