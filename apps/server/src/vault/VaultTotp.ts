// oxlint-disable effecttsgo/node-builtin-import -- Pure RFC 6238 HMAC-SHA1/SHA256 TOTP generation uses node:crypto createHmac.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";

export type VaultTotpAlgorithm = "SHA1" | "SHA256";

export interface VaultTotpOptions {
  readonly nowMs?: number | undefined;
  readonly algorithm?: VaultTotpAlgorithm | undefined;
  readonly digits?: number | undefined;
  readonly periodSeconds?: number | undefined;
}

export interface ParsedOtpAuthUri {
  readonly secret: string;
  readonly algorithm: VaultTotpAlgorithm;
  readonly digits: number;
  readonly periodSeconds: number;
  readonly issuer?: string | undefined;
  readonly accountName?: string | undefined;
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const DEFAULT_DIGITS = 6;
const DEFAULT_PERIOD_SECONDS = 30;
const DEFAULT_ALGORITHM: VaultTotpAlgorithm = "SHA1";

export function decodeBase32(input: string): Uint8Array {
  const cleaned = input
    .replace(/[\s-]+/g, "")
    .replace(/=+$/g, "")
    .toUpperCase();
  if (cleaned.length === 0) {
    throw new Error("TOTP secret must not be empty.");
  }

  let bits = 0;
  let value = 0;
  const output: Array<number> = [];

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) {
      throw new Error(`Invalid Base32 character '${ch}' in TOTP secret.`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      output.push((value >>> bits) & 0xff);
    }
  }

  if (output.length === 0) {
    throw new Error("TOTP secret decoded to zero bytes.");
  }
  return Uint8Array.from(output);
}

export function parseOtpAuthUri(uri: string): ParsedOtpAuthUri {
  const parsed = new URL(uri.trim());
  if (parsed.protocol !== "otpauth:" || parsed.hostname.toLowerCase() !== "totp") {
    throw new Error("Only otpauth://totp/ URIs are supported.");
  }
  const secret = parsed.searchParams.get("secret")?.trim() ?? "";
  if (secret.length === 0) {
    throw new Error("otpauth:// URI is missing required 'secret' parameter.");
  }

  const rawAlg = (parsed.searchParams.get("algorithm") ?? DEFAULT_ALGORITHM)
    .trim()
    .toUpperCase()
    .replaceAll("-", "");
  if (rawAlg !== "SHA1" && rawAlg !== "SHA256") {
    throw new Error(`Unsupported TOTP algorithm '${rawAlg}'. Expected SHA1 or SHA256.`);
  }

  const rawDigits = parsed.searchParams.get("digits");
  const digits = rawDigits !== null ? Number.parseInt(rawDigits, 10) : DEFAULT_DIGITS;
  if (!Number.isInteger(digits) || digits < 6 || digits > 8) {
    throw new Error(`Unsupported TOTP digits '${rawDigits}'. Expected 6 to 8.`);
  }

  const rawPeriod = parsed.searchParams.get("period");
  const periodSeconds =
    rawPeriod !== null ? Number.parseInt(rawPeriod, 10) : DEFAULT_PERIOD_SECONDS;
  if (!Number.isInteger(periodSeconds) || periodSeconds <= 0) {
    throw new Error(`Unsupported TOTP period '${rawPeriod}'. Expected a positive integer.`);
  }

  const rawLabel = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  const colonIdx = rawLabel.indexOf(":");
  const labelIssuer = colonIdx > 0 ? rawLabel.slice(0, colonIdx).trim() : undefined;
  const accountName =
    colonIdx >= 0 ? rawLabel.slice(colonIdx + 1).trim() || undefined : rawLabel.trim() || undefined;
  const issuer = parsed.searchParams.get("issuer")?.trim() || labelIssuer;

  return {
    secret,
    algorithm: rawAlg,
    digits,
    periodSeconds,
    ...(issuer !== undefined ? { issuer } : {}),
    ...(accountName !== undefined ? { accountName } : {}),
  };
}

function resolveTotpParams(
  secretOrUri: string,
  options?: VaultTotpOptions,
): {
  readonly key: Uint8Array;
  readonly algorithm: VaultTotpAlgorithm;
  readonly digits: number;
  readonly periodSeconds: number;
  readonly nowMs: number;
} {
  const trimmed = secretOrUri.trim();
  const fromUri = trimmed.toLowerCase().startsWith("otpauth://")
    ? parseOtpAuthUri(trimmed)
    : undefined;
  const rawSecret = fromUri?.secret ?? trimmed;
  const algorithm = options?.algorithm ?? fromUri?.algorithm ?? DEFAULT_ALGORITHM;
  const digits = options?.digits ?? fromUri?.digits ?? DEFAULT_DIGITS;
  const periodSeconds = options?.periodSeconds ?? fromUri?.periodSeconds ?? DEFAULT_PERIOD_SECONDS;
  const nowMs = options?.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());

  if (!Number.isInteger(digits) || digits < 6 || digits > 8) {
    throw new Error(`Unsupported TOTP digits '${digits}'. Expected 6 to 8.`);
  }
  if (!Number.isInteger(periodSeconds) || periodSeconds <= 0) {
    throw new Error(`Unsupported TOTP period '${periodSeconds}'. Expected a positive integer.`);
  }

  return {
    key: decodeBase32(rawSecret),
    algorithm,
    digits,
    periodSeconds,
    nowMs,
  };
}

function computeHotp(
  key: Uint8Array,
  counter: bigint,
  algorithm: VaultTotpAlgorithm,
  digits: number,
): string {
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counter, 0);
  const hashAlg = algorithm === "SHA256" ? "sha256" : "sha1";
  const digest = NodeCrypto.createHmac(hashAlg, key).update(counterBuf).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  const mod = 10 ** digits;
  return (binary % mod).toString().padStart(digits, "0");
}

export function generateTotp(secretOrUri: string, options?: VaultTotpOptions): string {
  const params = resolveTotpParams(secretOrUri, options);
  const counter = BigInt(Math.floor(params.nowMs / 1000 / params.periodSeconds));
  return computeHotp(params.key, counter, params.algorithm, params.digits);
}

/**
 * Generates [prev, current, next] TOTP codes around `nowMs` for runner-local dynamic scrubbing.
 */
export function generateTotpWindow(
  secretOrUri: string,
  nowMs: number = DateTime.toEpochMillis(DateTime.nowUnsafe()),
  options?: Omit<VaultTotpOptions, "nowMs">,
): readonly [string, string, string] {
  const params = resolveTotpParams(secretOrUri, { ...options, nowMs });
  const currentCounter = BigInt(Math.floor(params.nowMs / 1000 / params.periodSeconds));
  const prevCounter = currentCounter > 0n ? currentCounter - 1n : 0n;
  return [
    computeHotp(params.key, prevCounter, params.algorithm, params.digits),
    computeHotp(params.key, currentCounter, params.algorithm, params.digits),
    computeHotp(params.key, currentCounter + 1n, params.algorithm, params.digits),
  ];
}
