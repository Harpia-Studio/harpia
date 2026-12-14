import * as Schema from "effect/Schema";

export const SecurityCryptoSuite = Schema.Literals(["hybrid-pqc-v2", "classical-v1"]);
export type SecurityCryptoSuite = typeof SecurityCryptoSuite.Type;

export const SecurityKemAlgorithm = Schema.Literals(["x25519+ml-kem-768", "aes-256-gcm-v1"]);
export type SecurityKemAlgorithm = typeof SecurityKemAlgorithm.Type;

export const SecuritySigningAlgorithm = Schema.Literals(["ed25519+ml-dsa-65", "ed25519"]);
export type SecuritySigningAlgorithm = typeof SecuritySigningAlgorithm.Type;

export const SecurityCryptoStatus = Schema.Struct({
  suite: SecurityCryptoSuite,
  kemAlgorithm: SecurityKemAlgorithm,
  signingAlgorithm: SecuritySigningAlgorithm,
  pqcSupported: Schema.Boolean,
  activeKeyId: Schema.String,
  keyringSize: Schema.Int,
  lastRotatedAt: Schema.NullOr(Schema.String),
});
export type SecurityCryptoStatus = typeof SecurityCryptoStatus.Type;

export const HybridSignature = Schema.Struct({
  ed25519: Schema.String,
  mlDsa65: Schema.optionalKey(Schema.String),
});
export type HybridSignature = typeof HybridSignature.Type;

export const SealedAuditDomain = Schema.Literals(["vault", "policy", "auth", "system"]);
export type SealedAuditDomain = typeof SealedAuditDomain.Type;

export const SealedAuditOutcome = Schema.Literals(["allowed", "denied", "approved", "error"]);
export type SealedAuditOutcome = typeof SealedAuditOutcome.Type;

export const SealedAuditEntry = Schema.Struct({
  seq: Schema.Int,
  id: Schema.String,
  timestamp: Schema.String,
  domain: SealedAuditDomain,
  actor: Schema.String,
  sessionId: Schema.optionalKey(Schema.String),
  threadId: Schema.optionalKey(Schema.String),
  action: Schema.String,
  targetType: Schema.String,
  targetName: Schema.String,
  outcome: SealedAuditOutcome,
  detail: Schema.optionalKey(Schema.String),
  prevHash: Schema.String,
  entryHash: Schema.String,
  keyId: Schema.String,
  signingAlg: SecuritySigningAlgorithm,
  signature: HybridSignature,
});
export type SealedAuditEntry = typeof SealedAuditEntry.Type;

export const SealedAuditCheckpoint = Schema.Struct({
  firstSeq: Schema.Int,
  anchorPrevHash: Schema.String,
  anchorHash: Schema.String,
  createdAt: Schema.String,
  keyId: Schema.String,
  signingAlg: SecuritySigningAlgorithm,
  signature: HybridSignature,
});
export type SealedAuditCheckpoint = typeof SealedAuditCheckpoint.Type;

export const SealedAuditPublicKeyRecord = Schema.Struct({
  keyId: Schema.String,
  createdAt: Schema.String,
  ed25519PublicKeyDer: Schema.String,
  mlDsa65PublicKeyDer: Schema.optionalKey(Schema.String),
});
export type SealedAuditPublicKeyRecord = typeof SealedAuditPublicKeyRecord.Type;

export const SealedAuditVerification = Schema.Struct({
  valid: Schema.Boolean,
  totalEntries: Schema.Int,
  verifiedEntries: Schema.Int,
  pqcSigned: Schema.Boolean,
  hasCheckpoint: Schema.Boolean,
  activeKeyId: Schema.String,
  failureReason: Schema.optionalKey(Schema.String),
});
export type SealedAuditVerification = typeof SealedAuditVerification.Type;

export const SealedAuditBundle = Schema.Struct({
  version: Schema.Literal(1),
  exportedAt: Schema.String,
  publicKeys: Schema.Array(SealedAuditPublicKeyRecord),
  checkpoint: Schema.NullOr(SealedAuditCheckpoint),
  entries: Schema.Array(SealedAuditEntry),
});
export type SealedAuditBundle = typeof SealedAuditBundle.Type;

export const SecurityGetAuditLogInput = Schema.Struct({
  domain: Schema.optionalKey(SealedAuditDomain),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
});
export type SecurityGetAuditLogInput = typeof SecurityGetAuditLogInput.Type;

export const SecurityGetAuditLogResult = Schema.Struct({
  verification: SealedAuditVerification,
  entries: Schema.Array(SealedAuditEntry),
});
export type SecurityGetAuditLogResult = typeof SecurityGetAuditLogResult.Type;

export const SecurityVerifyAuditLogInput = Schema.Struct({});
export type SecurityVerifyAuditLogInput = typeof SecurityVerifyAuditLogInput.Type;

export const SecurityExportAuditLogInput = Schema.Struct({});
export type SecurityExportAuditLogInput = typeof SecurityExportAuditLogInput.Type;

export const PolicyIntegrityStatus = Schema.Struct({
  signed: Schema.Boolean,
  valid: Schema.Boolean,
  keyId: Schema.NullOr(Schema.String),
  signingAlg: Schema.NullOr(SecuritySigningAlgorithm),
  tamperedReason: Schema.optionalKey(Schema.String),
});
export type PolicyIntegrityStatus = typeof PolicyIntegrityStatus.Type;
