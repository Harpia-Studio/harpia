import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { scrubText as scrubVaultText, type ScrubTarget } from "../vault/VaultScrubber.ts";
import { VaultService } from "../vault/VaultService.ts";

export interface TelemetryScrubOptions {
  readonly maxBytes?: number | undefined;
  readonly extraTargets?: ReadonlyArray<ScrubTarget> | undefined;
}

export interface TelemetryScrubResult {
  readonly text: string;
  readonly redactedCount: number;
  readonly truncated: boolean;
  readonly originalBytes: number;
  readonly finalBytes: number;
}

export interface TelemetryScrubberShape {
  /** Scrub text before persisting to telemetry tables or FTS5. */
  readonly scrubForWrite: (
    text: string,
    options?: TelemetryScrubOptions,
  ) => Effect.Effect<TelemetryScrubResult>;
  /** Re-scrub persisted text on read or export using current vault targets. */
  readonly scrubForRead: (
    text: string,
    options?: TelemetryScrubOptions,
  ) => Effect.Effect<TelemetryScrubResult>;
  /** Convenience helper for scrubbing nullable or optional strings. */
  readonly scrubOptional: (
    text: string | null | undefined,
    options?: TelemetryScrubOptions,
  ) => Effect.Effect<TelemetryScrubResult | null>;
}

const TOKEN_PREFIX_PATTERN =
  /\b(?:sk-|sk_live_|pk_live_|rk_live_|gh[pousr]_|github_pat_|glpat-|xox[abprs]-|xapp-|npm_|hf_|AIza|AKIA|ASIA)[A-Za-z0-9_-]{8,}/gu;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu;
const CREDENTIAL_URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@"']+@[^\s"'<>]+/giu;
const BEARER_TOKEN_PATTERN = /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{8,})/giu;
const HIGH_ENTROPY_RUN_PATTERN = /[A-Za-z0-9_+-]{32,}={0,2}/gu;
const STANDARD_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
  }
  let bits = 0;
  for (const count of counts.values()) {
    const probability = count / value.length;
    bits -= probability * Math.log2(probability);
  }
  return bits;
}

function looksRandomSecret(value: string): boolean {
  if (STANDARD_UUID_PATTERN.test(value)) {
    return false;
  }
  return (
    (value.match(/\d/gu)?.length ?? 0) >= 2 &&
    /[A-Za-z]/u.test(value) &&
    shannonEntropy(value) >= 3.5
  );
}

function utf8CodePointByteLength(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

export function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
): {
  readonly text: string;
  readonly truncated: boolean;
  readonly originalBytes: number;
  readonly finalBytes: number;
} {
  const originalBytes = Buffer.byteLength(text, "utf8");
  const limit = Math.max(0, Math.floor(maxBytes));
  if (originalBytes <= limit) {
    return {
      text,
      truncated: false,
      originalBytes,
      finalBytes: originalBytes,
    };
  }
  let usedBytes = 0;
  let endIndex = 0;
  for (const char of text) {
    const codePoint = char.codePointAt(0);
    if (codePoint === undefined) break;
    const charBytes = utf8CodePointByteLength(codePoint);
    if (usedBytes + charBytes > limit) {
      break;
    }
    usedBytes += charBytes;
    endIndex += char.length;
  }
  return {
    text: text.slice(0, endIndex),
    truncated: true,
    originalBytes,
    finalBytes: usedBytes,
  };
}

function replacePattern(
  input: string,
  pattern: RegExp,
  replacer: (...args: Array<string>) => string,
): { readonly text: string; readonly count: number } {
  let count = 0;
  const text = input.replaceAll(pattern, (...args: Array<unknown>) => {
    const stringArgs = args.filter((arg): arg is string => typeof arg === "string");
    const match = stringArgs[0] ?? "";
    const replacement = replacer(...stringArgs);
    if (replacement !== match) {
      count += 1;
    }
    return replacement;
  });
  return { text, count };
}

/**
 * Pure helper that scrubs vault secret variants (raw, URL-encoded, base64, JSON-escaped),
 * credential URLs, JWTs, known token prefixes, Bearer tokens, and high-entropy secret runs,
 * then optionally truncates to `maxBytes` along safe UTF-8 code-point boundaries.
 */
export function scrubTelemetryText(
  input: string,
  targets: ReadonlyArray<ScrubTarget> = [],
  options?: { readonly maxBytes?: number | undefined },
): TelemetryScrubResult {
  if (input.length === 0) {
    return {
      text: "",
      redactedCount: 0,
      truncated: false,
      originalBytes: 0,
      finalBytes: 0,
    };
  }

  const vaultResult = scrubVaultText(input, targets);
  let text = vaultResult.text;
  let redactedCount = vaultResult.redactedCount;

  const credUrlResult = replacePattern(
    text,
    CREDENTIAL_URL_PATTERN,
    () => "[REDACTED:credential_url]",
  );
  text = credUrlResult.text;
  redactedCount += credUrlResult.count;

  const jwtResult = replacePattern(text, JWT_PATTERN, () => "[REDACTED:jwt]");
  text = jwtResult.text;
  redactedCount += jwtResult.count;

  const tokenPrefixResult = replacePattern(text, TOKEN_PREFIX_PATTERN, () => "[REDACTED:token]");
  text = tokenPrefixResult.text;
  redactedCount += tokenPrefixResult.count;

  const bearerResult = replacePattern(
    text,
    BEARER_TOKEN_PATTERN,
    (_match, prefix) => `${prefix ?? "Bearer "}[REDACTED:bearer]`,
  );
  text = bearerResult.text;
  redactedCount += bearerResult.count;

  const entropyResult = replacePattern(text, HIGH_ENTROPY_RUN_PATTERN, (match) =>
    looksRandomSecret(match) ? "[REDACTED:high_entropy]" : match,
  );
  text = entropyResult.text;
  redactedCount += entropyResult.count;

  if (options?.maxBytes !== undefined) {
    const truncatedResult = truncateUtf8Bytes(text, options.maxBytes);
    return {
      text: truncatedResult.text,
      redactedCount,
      truncated: truncatedResult.truncated,
      originalBytes: truncatedResult.originalBytes,
      finalBytes: truncatedResult.finalBytes,
    };
  }

  const bytes = Buffer.byteLength(text, "utf8");
  return {
    text,
    redactedCount,
    truncated: false,
    originalBytes: bytes,
    finalBytes: bytes,
  };
}

function makeFromTargetsResolver(
  resolveTargets: (extra?: ReadonlyArray<ScrubTarget>) => Effect.Effect<ReadonlyArray<ScrubTarget>>,
): TelemetryScrubberShape {
  const scrub = Effect.fn("TelemetryScrubber.scrub")(function* (
    text: string,
    options?: TelemetryScrubOptions,
  ) {
    const targets = yield* resolveTargets(options?.extraTargets);
    return scrubTelemetryText(text, targets, { maxBytes: options?.maxBytes });
  });

  const scrubOptional: TelemetryScrubberShape["scrubOptional"] = Effect.fn(
    "TelemetryScrubber.scrubOptional",
  )(function* (text, options) {
    if (text === null || text === undefined) {
      return null;
    }
    return yield* scrub(text, options);
  });

  return {
    scrubForWrite: scrub,
    scrubForRead: scrub,
    scrubOptional,
  };
}

const make = Effect.gen(function* () {
  const vault = yield* VaultService;

  return makeFromTargetsResolver((extra) =>
    vault.getScrubTargets().pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<ScrubTarget>),
      Effect.map((vaultTargets) =>
        extra !== undefined && extra.length > 0 ? [...vaultTargets, ...extra] : vaultTargets,
      ),
    ),
  );
});

export class TelemetryScrubber extends Context.Service<TelemetryScrubber, TelemetryScrubberShape>()(
  "harpia/telemetry/TelemetryScrubber",
) {
  static readonly layer: Layer.Layer<TelemetryScrubber, never, VaultService> = Layer.effect(
    TelemetryScrubber,
    make,
  );

  static readonly layerNoop: Layer.Layer<TelemetryScrubber> = Layer.succeed(
    TelemetryScrubber,
    makeFromTargetsResolver((extra) => Effect.succeed(extra ?? [])),
  );

  static readonly layerTest = (
    targets: ReadonlyArray<ScrubTarget> = [],
  ): Layer.Layer<TelemetryScrubber> =>
    Layer.succeed(
      TelemetryScrubber,
      makeFromTargetsResolver((extra) =>
        Effect.succeed(extra !== undefined && extra.length > 0 ? [...targets, ...extra] : targets),
      ),
    );
}

export const layer = TelemetryScrubber.layer;
export const layerNoop = TelemetryScrubber.layerNoop;
export const layerTest = TelemetryScrubber.layerTest;
