// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous SHA-256 digest for deterministic pricing catalog hashing.
import * as NodeCrypto from "node:crypto";

export const NANO_USD_PER_USD = 1_000_000_000n;
export const TOKENS_PER_MILLION = 1_000_000n;
export const TELEMETRY_PRICING_CATALOG_VERSION = "2026-12-16.2";

/**
 * Exact decimal rates per 1M tokens in USD strings (e.g. "3.00", "0.075") so catalogs
 * serialize losslessly to JSON and convert cleanly to BigInt nano-USD without float drift.
 */
export interface TelemetryPricingScheduleEntry {
  readonly model: string;
  readonly provider: string;
  readonly aliases?: ReadonlyArray<string> | undefined;
  /** Inclusive UTC epoch ms. */
  readonly effectiveFrom: number;
  /** Exclusive UTC epoch ms, or null for an open-ended schedule. */
  readonly effectiveTo: number | null;
  readonly inputUsdPerMillion: string;
  readonly outputUsdPerMillion: string;
  readonly cacheReadUsdPerMillion: string;
  readonly cacheWriteUsdPerMillion: string;
  readonly cacheWrite1hUsdPerMillion?: string | undefined;
  readonly reasoningUsdPerMillion?: string | undefined;
}

export interface TelemetryPricingCatalog {
  readonly version: string;
  readonly currency: "USD";
  readonly entries: ReadonlyArray<TelemetryPricingScheduleEntry>;
}

export interface TelemetryTokenCounts {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheCreation1hTokens?: number | undefined;
}

export interface TelemetryTokenCostBreakdown {
  readonly inputNanoUsd: bigint;
  readonly cacheReadNanoUsd: bigint;
  readonly cacheWriteNanoUsd: bigint;
  readonly outputNanoUsd: bigint;
  readonly reasoningNanoUsd: bigint;
  readonly totalNanoUsd: bigint;
}

export type TelemetryRateResolutionKind = "exact" | "alias" | "bare_name" | "variant_stripped";

export interface TelemetryRateLookupHit {
  readonly entry: TelemetryPricingScheduleEntry;
  readonly matchedKey: string;
  readonly resolution: TelemetryRateResolutionKind;
  readonly variantStripped: boolean;
}

/** Synthetic messages are unbilled; bare family names are generation-ambiguous and remain unpriced. */
export const UNPRICEABLE_MODELS: ReadonlySet<string> = new Set([
  "<synthetic>",
  "synthetic",
  "opus",
  "sonnet",
  "haiku",
  "fable",
]);

export function normalizeRateKey(model: string): string {
  return model.trim().toLowerCase();
}

export function bareModelName(key: string): string {
  const slash = key.lastIndexOf("/");
  return slash === -1 ? key : key.slice(slash + 1);
}

/** Price Claude's bracketed context variants (e.g. "[1m]") at the base model rate. */
export function stripVariantSuffix(key: string): string {
  const bracket = key.indexOf("[");
  return bracket === -1 ? key : key.slice(0, bracket);
}

const EFFORT_OR_DATE_SUFFIX_RE =
  /-(?:xhigh|high|medium|low|minimal|max|thinking|latest|preview|\d{8}|\d{4}-\d{2}-\d{2})$/;

/** Strip trailing reasoning effort, thinking, preview, or date suffixes iteratively. */
export function stripEffortOrDateSuffix(key: string): string {
  let current = key;
  for (let i = 0; i < 3; i += 1) {
    const next = current.replace(EFFORT_OR_DATE_SUFFIX_RE, "");
    if (next === current || next.length === 0) break;
    current = next;
  }
  return current;
}

/**
 * Parses a decimal USD string (or finite number) into exact BigInt nano-USD (1 USD = 1e9 nano-USD).
 * Rounds half-up at the 10th decimal place if more than 9 fractional digits are present.
 */
export function parseUsdToNanoUsd(value: string | number): bigint {
  const raw = typeof value === "number" ? value.toFixed(9) : value.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(raw)) {
    throw new RangeError(`Invalid USD decimal value: ${String(value)}`);
  }
  const negative = raw.startsWith("-");
  const unsigned = negative ? raw.slice(1) : raw;
  const [wholePart = "0", fracPart = ""] = unsigned.split(".");
  const paddedFrac = fracPart.padEnd(10, "0");
  const nanoDigits = paddedFrac.slice(0, 9);
  const roundDigit = Number(paddedFrac[9] ?? "0");
  let nano = BigInt(wholePart) * NANO_USD_PER_USD + BigInt(nanoDigits);
  if (roundDigit >= 5) {
    nano += 1n;
  }
  return negative ? -nano : nano;
}

/**
 * Formats an exact BigInt nano-USD integer to a fixed-precision decimal USD string
 * (default 8 decimal places, e.g. "0.01234500") using half-up rounding.
 */
export function formatNanoUsd(nanoUsd: bigint, decimals = 8): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 9) {
    throw new RangeError(`decimals must be an integer between 0 and 9 (got ${decimals})`);
  }
  const negative = nanoUsd < 0n;
  const abs = negative ? -nanoUsd : nanoUsd;
  const shift = 9 - decimals;
  let scaled = abs;
  if (shift > 0) {
    const divisor = 10n ** BigInt(shift);
    const half = divisor / 2n;
    scaled = (abs + half) / divisor;
  }
  const sign = negative && scaled > 0n ? "-" : "";
  if (decimals === 0) {
    return `${sign}${scaled.toString()}`;
  }
  const scale = 10n ** BigInt(decimals);
  const whole = scaled / scale;
  const frac = (scaled % scale).toString().padStart(decimals, "0");
  return `${sign}${whole.toString()}.${frac}`;
}

/**
 * Exact BigInt cost-per-accepted-outcome formatter.
 * Returns null when acceptedCount <= 0 so zero outcomes are never coerced to "$0.00".
 */
export function formatCostPerOutcomeUsd(
  totalNanoUsd: bigint,
  acceptedCount: number,
  decimals = 8,
): string | null {
  if (!Number.isInteger(acceptedCount) || acceptedCount <= 0) {
    return null;
  }
  const count = BigInt(acceptedCount);
  const negative = totalNanoUsd < 0n;
  const abs = negative ? -totalNanoUsd : totalNanoUsd;
  const scale = 10n ** BigInt(decimals);
  // Compute round-half-up(abs * scale / (NANO_USD_PER_USD * count))
  const denominator = NANO_USD_PER_USD * count;
  const numerator = abs * scale;
  const scaled = (numerator + denominator / 2n) / denominator;
  const sign = negative && scaled > 0n ? "-" : "";
  if (decimals === 0) {
    return `${sign}${scaled.toString()}`;
  }
  const whole = scaled / scale;
  const frac = (scaled % scale).toString().padStart(decimals, "0");
  return `${sign}${whole.toString()}.${frac}`;
}

export function divideNanoUsdByCount(totalNanoUsd: bigint, count: number): bigint | null {
  if (!Number.isInteger(count) || count <= 0) {
    return null;
  }
  const divisor = BigInt(count);
  const negative = totalNanoUsd < 0n;
  const abs = negative ? -totalNanoUsd : totalNanoUsd;
  const rounded = (abs + divisor / 2n) / divisor;
  return negative && rounded > 0n ? -rounded : rounded;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    const normalized: Record<string, unknown> = {};
    for (const [key, entryValue] of entries) {
      normalized[key] = canonicalizeJsonValue(entryValue);
    }
    return normalized;
  }
  return value;
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value));
}

export function sha256Hex(input: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(input).digest("hex");
}

export function computePricingCatalogHash(catalog: TelemetryPricingCatalog): string {
  return sha256Hex(canonicalJsonStringify(catalog));
}

/**
 * Validates that a pricing catalog has non-negative decimal rates, valid [effectiveFrom, effectiveTo)
 * windows, and zero overlapping schedules for any canonical model or alias key.
 */
export function validatePricingCatalog(catalog: TelemetryPricingCatalog): ReadonlyArray<string> {
  const errors: Array<string> = [];
  if (catalog.version.trim().length === 0) {
    errors.push("Pricing catalog version must be non-empty.");
  }
  if (catalog.currency !== "USD") {
    errors.push(`Unsupported pricing catalog currency: ${String(catalog.currency)}`);
  }

  const intervalsByKey = new Map<
    string,
    Array<{ readonly from: number; readonly to: number; readonly model: string }>
  >();

  for (const [index, entry] of catalog.entries.entries()) {
    const key = normalizeRateKey(entry.model);
    if (key.length === 0) {
      errors.push(`Entry ${index} has an empty model id.`);
      continue;
    }
    if (!Number.isFinite(entry.effectiveFrom)) {
      errors.push(`Entry ${entry.model} has non-finite effectiveFrom.`);
      continue;
    }
    if (entry.effectiveTo !== null && !Number.isFinite(entry.effectiveTo)) {
      errors.push(`Entry ${entry.model} has non-finite effectiveTo.`);
      continue;
    }
    if (entry.effectiveTo !== null && entry.effectiveTo <= entry.effectiveFrom) {
      errors.push(
        `Entry ${entry.model} has invalid effective window [${entry.effectiveFrom}, ${entry.effectiveTo}).`,
      );
      continue;
    }

    const rateFields: ReadonlyArray<readonly [string, string | undefined]> = [
      ["inputUsdPerMillion", entry.inputUsdPerMillion],
      ["outputUsdPerMillion", entry.outputUsdPerMillion],
      ["cacheReadUsdPerMillion", entry.cacheReadUsdPerMillion],
      ["cacheWriteUsdPerMillion", entry.cacheWriteUsdPerMillion],
      ["cacheWrite1hUsdPerMillion", entry.cacheWrite1hUsdPerMillion],
      ["reasoningUsdPerMillion", entry.reasoningUsdPerMillion],
    ];
    for (const [field, rawValue] of rateFields) {
      if (rawValue === undefined) continue;
      try {
        const parsed = parseUsdToNanoUsd(rawValue);
        if (parsed < 0n) {
          errors.push(`Entry ${entry.model} has negative ${field}: ${rawValue}`);
        }
      } catch {
        errors.push(`Entry ${entry.model} has invalid ${field}: ${rawValue}`);
      }
    }

    const effectiveTo = entry.effectiveTo ?? Number.POSITIVE_INFINITY;
    const keys = new Set<string>([key]);
    for (const alias of entry.aliases ?? []) {
      const normalizedAlias = normalizeRateKey(alias);
      if (normalizedAlias.length > 0) {
        keys.add(normalizedAlias);
      }
    }
    for (const scheduleKey of keys) {
      let intervals = intervalsByKey.get(scheduleKey);
      if (intervals === undefined) {
        intervals = [];
        intervalsByKey.set(scheduleKey, intervals);
      }
      intervals.push({ from: entry.effectiveFrom, to: effectiveTo, model: entry.model });
    }
  }

  for (const [key, intervals] of intervalsByKey) {
    const sorted = intervals.toSorted((a, b) => a.from - b.from);
    for (let i = 1; i < sorted.length; i += 1) {
      const prev = sorted[i - 1]!;
      const curr = sorted[i]!;
      if (curr.from < prev.to) {
        errors.push(
          `Overlapping pricing schedule for "${key}": [${prev.from}, ${prev.to}) overlaps [${curr.from}, ${curr.to}).`,
        );
      }
    }
  }

  return errors;
}

function entryMatchesTimestamp(
  entry: TelemetryPricingScheduleEntry,
  pricingAt: number | undefined,
): boolean {
  if (pricingAt === undefined) {
    return entry.effectiveTo === null;
  }
  if (pricingAt < entry.effectiveFrom) return false;
  if (entry.effectiveTo !== null && pricingAt >= entry.effectiveTo) return false;
  return true;
}

/**
 * Resolves a model rate in a versioned catalog at `pricingAt` (UTC epoch ms).
 * When `pricingAt` is omitted, matches the current open-ended (`effectiveTo === null`) schedule.
 * Preserves explicit uncertainty: returns null for unpriceable or unlisted models.
 */
export function lookupTelemetryRate(
  catalog: TelemetryPricingCatalog,
  modelId: string,
  pricingAt?: number,
): TelemetryRateLookupHit | null {
  const normalized = normalizeRateKey(modelId);
  const stripped = stripVariantSuffix(normalized);
  const variantStripped = stripped !== normalized;
  const bare = bareModelName(stripped);
  if (bare.length === 0 || UNPRICEABLE_MODELS.has(bare)) {
    return null;
  }

  // 1. Exact canonical model match
  for (const entry of catalog.entries) {
    if (!entryMatchesTimestamp(entry, pricingAt)) continue;
    if (normalizeRateKey(entry.model) === stripped) {
      return {
        entry,
        matchedKey: entry.model,
        resolution: variantStripped ? "variant_stripped" : "exact",
        variantStripped,
      };
    }
  }

  // 2. Explicit alias match
  for (const entry of catalog.entries) {
    if (!entryMatchesTimestamp(entry, pricingAt)) continue;
    for (const alias of entry.aliases ?? []) {
      if (normalizeRateKey(alias) === stripped) {
        return {
          entry,
          matchedKey: alias,
          resolution: "alias",
          variantStripped,
        };
      }
    }
  }

  // 3. Bare model name fallback when modelId has a provider prefix (e.g. "anthropic/claude-sonnet-4-6")
  if (bare !== stripped) {
    for (const entry of catalog.entries) {
      if (!entryMatchesTimestamp(entry, pricingAt)) continue;
      if (normalizeRateKey(entry.model) === bare) {
        return {
          entry,
          matchedKey: entry.model,
          resolution: "bare_name",
          variantStripped,
        };
      }
      for (const alias of entry.aliases ?? []) {
        if (normalizeRateKey(alias) === bare) {
          return {
            entry,
            matchedKey: alias,
            resolution: "alias",
            variantStripped,
          };
        }
      }
    }
  }

  // 4. Effort / thinking / date suffix fallback (e.g. "gemini-4-neon-high", "claude-opus-4-6-20260301")
  const baseCandidate = stripEffortOrDateSuffix(bare);
  if (
    baseCandidate !== bare &&
    baseCandidate.length > 0 &&
    !UNPRICEABLE_MODELS.has(baseCandidate)
  ) {
    for (const entry of catalog.entries) {
      if (!entryMatchesTimestamp(entry, pricingAt)) continue;
      if (normalizeRateKey(entry.model) === baseCandidate) {
        return {
          entry,
          matchedKey: entry.model,
          resolution: "variant_stripped",
          variantStripped: true,
        };
      }
      for (const alias of entry.aliases ?? []) {
        if (normalizeRateKey(alias) === baseCandidate) {
          return {
            entry,
            matchedKey: alias,
            resolution: "variant_stripped",
            variantStripped: true,
          };
        }
      }
    }
  }

  return null;
}

function divideFemtoToNanoHalfUp(femtoUsd: bigint): bigint {
  const negative = femtoUsd < 0n;
  const abs = negative ? -femtoUsd : femtoUsd;
  const half = TOKENS_PER_MILLION / 2n;
  const rounded = (abs + half) / TOKENS_PER_MILLION;
  return negative && rounded > 0n ? -rounded : rounded;
}

function clampTokenCount(tokens: number): bigint {
  if (!Number.isFinite(tokens) || tokens <= 0) return 0n;
  return BigInt(Math.floor(tokens));
}

/**
 * Computes exact BigInt nano-USD cost for disjoint token counts against a schedule entry.
 * All intermediate multiplications run in femto-USD (1e-15 USD) and round half-up once
 * to nano-USD, preventing cumulative IEEE-754 floating-point drift.
 */
export function computeTokenCostNanoUsd(
  tokens: TelemetryTokenCounts,
  entry: TelemetryPricingScheduleEntry,
): TelemetryTokenCostBreakdown {
  const inputRate = parseUsdToNanoUsd(entry.inputUsdPerMillion);
  const outputRate = parseUsdToNanoUsd(entry.outputUsdPerMillion);
  const cacheReadRate = parseUsdToNanoUsd(entry.cacheReadUsdPerMillion);
  const cacheWriteRate = parseUsdToNanoUsd(entry.cacheWriteUsdPerMillion);
  const cacheWrite1hRate = parseUsdToNanoUsd(
    entry.cacheWrite1hUsdPerMillion ?? entry.cacheWriteUsdPerMillion,
  );
  const reasoningRate = parseUsdToNanoUsd(
    entry.reasoningUsdPerMillion ?? entry.outputUsdPerMillion,
  );

  const inputCount = clampTokenCount(tokens.inputTokens);
  const cacheReadCount = clampTokenCount(tokens.cachedInputTokens);
  const totalCacheWriteCount = clampTokenCount(tokens.cacheCreationTokens);
  const requested1h = clampTokenCount(tokens.cacheCreation1hTokens ?? 0);
  const cacheWrite1hCount = requested1h > totalCacheWriteCount ? totalCacheWriteCount : requested1h;
  const cacheWrite5mCount = totalCacheWriteCount - cacheWrite1hCount;
  const outputCount = clampTokenCount(tokens.outputTokens);
  const reasoningCount = clampTokenCount(tokens.reasoningTokens);

  const inputFemto = inputCount * inputRate;
  const cacheReadFemto = cacheReadCount * cacheReadRate;
  const cacheWriteFemto = cacheWrite5mCount * cacheWriteRate + cacheWrite1hCount * cacheWrite1hRate;
  const outputFemto = outputCount * outputRate;
  const reasoningFemto = reasoningCount * reasoningRate;
  const totalFemto = inputFemto + cacheReadFemto + cacheWriteFemto + outputFemto + reasoningFemto;

  return {
    inputNanoUsd: divideFemtoToNanoHalfUp(inputFemto),
    cacheReadNanoUsd: divideFemtoToNanoHalfUp(cacheReadFemto),
    cacheWriteNanoUsd: divideFemtoToNanoHalfUp(cacheWriteFemto),
    outputNanoUsd: divideFemtoToNanoHalfUp(outputFemto),
    reasoningNanoUsd: divideFemtoToNanoHalfUp(reasoningFemto),
    totalNanoUsd: divideFemtoToNanoHalfUp(totalFemto),
  };
}

/**
 * Converts a versioned TelemetryPricingCatalog into a LiteLLM-compatible document
 * so `apps/server/src/usage/usagePricing.ts` can consume the exact same shared catalog.
 */
export function toLiteLlmRateDocument(
  catalog: TelemetryPricingCatalog,
  pricingAt?: number,
): Record<string, Record<string, number>> {
  const doc: Record<string, Record<string, number>> = {};
  for (const entry of catalog.entries) {
    if (!entryMatchesTimestamp(entry, pricingAt)) continue;
    const perToken = (usdPerMillion: string) =>
      Number(parseUsdToNanoUsd(usdPerMillion)) / 1_000_000_000 / 1_000_000;
    const record: Record<string, number> = {
      input_cost_per_token: perToken(entry.inputUsdPerMillion),
      output_cost_per_token: perToken(entry.outputUsdPerMillion),
      cache_read_input_token_cost: perToken(entry.cacheReadUsdPerMillion),
      cache_creation_input_token_cost: perToken(entry.cacheWriteUsdPerMillion),
      ...(entry.cacheWrite1hUsdPerMillion === undefined
        ? {}
        : {
            cache_creation_input_token_cost_above_1hr: perToken(entry.cacheWrite1hUsdPerMillion),
          }),
    };
    const canonical = normalizeRateKey(entry.model);
    doc[canonical] = record;
    if (entry.provider.trim().length > 0 && !canonical.includes("/")) {
      doc[`${normalizeRateKey(entry.provider)}/${canonical}`] = record;
    }
    for (const alias of entry.aliases ?? []) {
      const normalizedAlias = normalizeRateKey(alias);
      if (normalizedAlias.length > 0) {
        doc[normalizedAlias] = record;
      }
    }
  }
  return doc;
}

function formatPerTokenToUsdPerMillion(perTokenCost: number): string | null {
  if (!Number.isFinite(perTokenCost) || perTokenCost < 0) return null;
  const perMillion = perTokenCost * 1_000_000;
  if (!Number.isFinite(perMillion) || perMillion < 0) return null;
  const fixed = perMillion.toFixed(6).replace(/0+$/, "");
  const [whole = "0", frac = ""] = fixed.split(".");
  return `${whole}.${frac.padEnd(2, "0")}`;
}

/**
 * Merges a live LiteLLM `model_prices_and_context_window.json` document onto a base catalog.
 * Base catalog entries keep authoritative precedence (e.g. Antigravity and pinned schedules);
 * any additional chat/completion models from LiteLLM with valid input/output token rates
 * are appended so telemetry automatically covers 2,000+ live models.
 */
export function mergeLiteLlmDocumentIntoCatalog(
  baseCatalog: TelemetryPricingCatalog,
  liteLlmDoc: Readonly<Record<string, unknown>>,
  versionSuffix = "litellm",
): TelemetryPricingCatalog {
  const knownKeys = new Set<string>();
  for (const entry of baseCatalog.entries) {
    knownKeys.add(normalizeRateKey(entry.model));
    knownKeys.add(bareModelName(normalizeRateKey(entry.model)));
    for (const alias of entry.aliases ?? []) {
      knownKeys.add(normalizeRateKey(alias));
      knownKeys.add(bareModelName(normalizeRateKey(alias)));
    }
  }

  const extras: TelemetryPricingScheduleEntry[] = [];
  for (const [rawKey, rawValue] of Object.entries(liteLlmDoc)) {
    if (rawKey === "sample_spec" || typeof rawValue !== "object" || rawValue === null) continue;
    const normalized = normalizeRateKey(rawKey);
    if (normalized.length === 0 || knownKeys.has(normalized)) continue;
    const rec = rawValue as Record<string, unknown>;
    const mode = typeof rec.mode === "string" ? rec.mode : "";
    if (mode !== "" && mode !== "chat" && mode !== "completion" && mode !== "responses") {
      continue;
    }
    const inputCost =
      typeof rec.input_cost_per_token === "number" ? rec.input_cost_per_token : null;
    const outputCost =
      typeof rec.output_cost_per_token === "number" ? rec.output_cost_per_token : null;
    if (inputCost === null || outputCost === null) continue;
    const inputUsd = formatPerTokenToUsdPerMillion(inputCost);
    const outputUsd = formatPerTokenToUsdPerMillion(outputCost);
    if (inputUsd === null || outputUsd === null) continue;

    const cacheReadUsd =
      typeof rec.cache_read_input_token_cost === "number"
        ? formatPerTokenToUsdPerMillion(rec.cache_read_input_token_cost)
        : null;
    const cacheWriteUsd =
      typeof rec.cache_creation_input_token_cost === "number"
        ? formatPerTokenToUsdPerMillion(rec.cache_creation_input_token_cost)
        : null;
    const provider =
      typeof rec.litellm_provider === "string" && rec.litellm_provider.trim().length > 0
        ? rec.litellm_provider.trim().toLowerCase()
        : normalized.includes("/")
          ? (normalized.split("/")[0] ?? "unknown")
          : "unknown";

    knownKeys.add(normalized);
    extras.push({
      model: normalized,
      provider,
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: inputUsd,
      outputUsdPerMillion: outputUsd,
      cacheReadUsdPerMillion: cacheReadUsd ?? inputUsd,
      cacheWriteUsdPerMillion: cacheWriteUsd ?? inputUsd,
    });
  }

  if (extras.length === 0) return baseCatalog;
  return {
    version: `${baseCatalog.version}+${versionSuffix}`,
    currency: baseCatalog.currency,
    entries: [...baseCatalog.entries, ...extras],
  };
}

/**
 * Shared baseline versioned pricing catalog (USD per 1M tokens) covering Harpia's built-in
 * providers (Anthropic, OpenAI/Codex, Google Gemini/Antigravity, xAI Grok, DeepSeek, Qwen,
 * Mistral, Moonshot/Kimi, Zhipu GLM, MiniMax, Amazon Nova, Meta Llama).
 */
export const DEFAULT_TELEMETRY_PRICING_CATALOG: TelemetryPricingCatalog = {
  version: TELEMETRY_PRICING_CATALOG_VERSION,
  currency: "USD",
  entries: [
    // Anthropic Claude
    {
      model: "claude-opus-4-6",
      provider: "anthropic",
      aliases: ["claude-opus-4-6-20260205", "claude-opus-4.6"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "5.00",
      outputUsdPerMillion: "25.00",
      cacheReadUsdPerMillion: "0.50",
      cacheWriteUsdPerMillion: "6.25",
      cacheWrite1hUsdPerMillion: "10.00",
    },
    {
      model: "claude-opus-4-5",
      provider: "anthropic",
      aliases: ["claude-opus-4-5-20251101", "claude-opus-4.5"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "5.00",
      outputUsdPerMillion: "25.00",
      cacheReadUsdPerMillion: "0.50",
      cacheWriteUsdPerMillion: "6.25",
      cacheWrite1hUsdPerMillion: "10.00",
    },
    {
      model: "claude-opus-4-1",
      provider: "anthropic",
      aliases: ["claude-opus-4-1-20250805", "claude-opus-4-20250514", "claude-opus-4"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "15.00",
      outputUsdPerMillion: "75.00",
      cacheReadUsdPerMillion: "1.50",
      cacheWriteUsdPerMillion: "18.75",
      cacheWrite1hUsdPerMillion: "30.00",
    },
    {
      model: "claude-sonnet-4-6",
      provider: "anthropic",
      aliases: ["claude-sonnet-4-6-20260217", "claude-sonnet-4.6"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "3.00",
      outputUsdPerMillion: "15.00",
      cacheReadUsdPerMillion: "0.30",
      cacheWriteUsdPerMillion: "3.75",
      cacheWrite1hUsdPerMillion: "6.00",
    },
    {
      model: "claude-sonnet-4-5",
      provider: "anthropic",
      aliases: ["claude-sonnet-4-5-20250929", "claude-sonnet-4.5"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "3.00",
      outputUsdPerMillion: "15.00",
      cacheReadUsdPerMillion: "0.30",
      cacheWriteUsdPerMillion: "3.75",
      cacheWrite1hUsdPerMillion: "6.00",
    },
    {
      model: "claude-sonnet-4",
      provider: "anthropic",
      aliases: ["claude-sonnet-4-20250514", "claude-3-7-sonnet-20250219", "claude-3-7-sonnet"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "3.00",
      outputUsdPerMillion: "15.00",
      cacheReadUsdPerMillion: "0.30",
      cacheWriteUsdPerMillion: "3.75",
      cacheWrite1hUsdPerMillion: "6.00",
    },
    {
      model: "claude-3-5-sonnet",
      provider: "anthropic",
      aliases: ["claude-3-5-sonnet-20241022", "claude-3-5-sonnet-20240620"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "3.00",
      outputUsdPerMillion: "15.00",
      cacheReadUsdPerMillion: "0.30",
      cacheWriteUsdPerMillion: "3.75",
    },
    {
      model: "claude-haiku-4-5",
      provider: "anthropic",
      aliases: ["claude-haiku-4-5-20251001", "claude-haiku-4.5"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "1.00",
      outputUsdPerMillion: "5.00",
      cacheReadUsdPerMillion: "0.10",
      cacheWriteUsdPerMillion: "1.25",
      cacheWrite1hUsdPerMillion: "2.00",
    },
    {
      model: "claude-3-5-haiku",
      provider: "anthropic",
      aliases: ["claude-3-5-haiku-20241022"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.80",
      outputUsdPerMillion: "4.00",
      cacheReadUsdPerMillion: "0.08",
      cacheWriteUsdPerMillion: "1.00",
    },

    // OpenAI / Codex
    {
      model: "gpt-5.4",
      provider: "openai",
      aliases: ["gpt-5.4-codex"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "2.50",
      outputUsdPerMillion: "15.00",
      cacheReadUsdPerMillion: "0.25",
      cacheWriteUsdPerMillion: "2.50",
    },
    {
      model: "gpt-5.3-codex",
      provider: "openai",
      aliases: ["gpt-5.3"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "1.75",
      outputUsdPerMillion: "14.00",
      cacheReadUsdPerMillion: "0.175",
      cacheWriteUsdPerMillion: "1.75",
    },
    {
      model: "gpt-5.2",
      provider: "openai",
      aliases: ["gpt-5.2-codex"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "1.75",
      outputUsdPerMillion: "14.00",
      cacheReadUsdPerMillion: "0.175",
      cacheWriteUsdPerMillion: "1.75",
    },
    {
      model: "gpt-5.1",
      provider: "openai",
      aliases: ["gpt-5.1-codex", "gpt-5.1-codex-max"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "1.25",
      outputUsdPerMillion: "10.00",
      cacheReadUsdPerMillion: "0.125",
      cacheWriteUsdPerMillion: "1.25",
    },
    {
      model: "gpt-5",
      provider: "openai",
      aliases: ["gpt-5-codex"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "1.25",
      outputUsdPerMillion: "10.00",
      cacheReadUsdPerMillion: "0.125",
      cacheWriteUsdPerMillion: "1.25",
    },
    {
      model: "gpt-5-mini",
      provider: "openai",
      aliases: ["gpt-5.1-codex-mini"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.25",
      outputUsdPerMillion: "2.00",
      cacheReadUsdPerMillion: "0.025",
      cacheWriteUsdPerMillion: "0.25",
    },
    {
      model: "gpt-4.1",
      provider: "openai",
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "2.00",
      outputUsdPerMillion: "8.00",
      cacheReadUsdPerMillion: "0.50",
      cacheWriteUsdPerMillion: "2.00",
    },
    {
      model: "gpt-4.1-mini",
      provider: "openai",
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.40",
      outputUsdPerMillion: "1.60",
      cacheReadUsdPerMillion: "0.10",
      cacheWriteUsdPerMillion: "0.40",
    },
    {
      model: "gpt-4o",
      provider: "openai",
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "2.50",
      outputUsdPerMillion: "10.00",
      cacheReadUsdPerMillion: "1.25",
      cacheWriteUsdPerMillion: "2.50",
    },
    {
      model: "gpt-4o-mini",
      provider: "openai",
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.15",
      outputUsdPerMillion: "0.60",
      cacheReadUsdPerMillion: "0.075",
      cacheWriteUsdPerMillion: "0.15",
    },
    {
      model: "o3",
      provider: "openai",
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "2.00",
      outputUsdPerMillion: "8.00",
      cacheReadUsdPerMillion: "0.50",
      cacheWriteUsdPerMillion: "2.00",
    },
    {
      model: "o4-mini",
      provider: "openai",
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "1.10",
      outputUsdPerMillion: "4.40",
      cacheReadUsdPerMillion: "0.275",
      cacheWriteUsdPerMillion: "1.10",
    },

    // Google Gemini
    {
      model: "gemini-2.5-pro",
      provider: "gemini",
      aliases: ["gemini-2.5-pro-preview"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "1.25",
      outputUsdPerMillion: "10.00",
      cacheReadUsdPerMillion: "0.125",
      cacheWriteUsdPerMillion: "1.25",
    },
    {
      model: "gemini-2.5-flash",
      provider: "gemini",
      aliases: ["gemini-2.5-flash-preview"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.30",
      outputUsdPerMillion: "2.50",
      cacheReadUsdPerMillion: "0.03",
      cacheWriteUsdPerMillion: "0.30",
    },
    {
      model: "gemini-3-pro",
      provider: "gemini",
      aliases: ["gemini-3-pro-preview"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "2.00",
      outputUsdPerMillion: "12.00",
      cacheReadUsdPerMillion: "0.20",
      cacheWriteUsdPerMillion: "2.00",
    },
    {
      model: "gemini-3-flash",
      provider: "gemini",
      aliases: ["gemini-3-flash-preview"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.50",
      outputUsdPerMillion: "3.00",
      cacheReadUsdPerMillion: "0.05",
      cacheWriteUsdPerMillion: "0.50",
    },

    // DeepSeek
    {
      model: "deepseek-chat",
      provider: "deepseek",
      aliases: ["deepseek-v3"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.27",
      outputUsdPerMillion: "1.10",
      cacheReadUsdPerMillion: "0.07",
      cacheWriteUsdPerMillion: "0.27",
    },
    {
      model: "deepseek-reasoner",
      provider: "deepseek",
      aliases: ["deepseek-r1"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.55",
      outputUsdPerMillion: "2.19",
      cacheReadUsdPerMillion: "0.14",
      cacheWriteUsdPerMillion: "0.55",
    },

    // xAI Grok
    {
      model: "grok-3",
      provider: "xai",
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "3.00",
      outputUsdPerMillion: "15.00",
      cacheReadUsdPerMillion: "0.75",
      cacheWriteUsdPerMillion: "3.00",
    },
    {
      model: "grok-3-mini",
      provider: "xai",
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.30",
      outputUsdPerMillion: "0.50",
      cacheReadUsdPerMillion: "0.075",
      cacheWriteUsdPerMillion: "0.30",
    },
    {
      model: "grok-code-fast-1",
      provider: "xai",
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.20",
      outputUsdPerMillion: "1.50",
      cacheReadUsdPerMillion: "0.02",
      cacheWriteUsdPerMillion: "0.20",
    },
    {
      model: "grok-4",
      provider: "xai",
      aliases: ["grok-4-0709"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "3.00",
      outputUsdPerMillion: "15.00",
      cacheReadUsdPerMillion: "0.75",
      cacheWriteUsdPerMillion: "3.00",
    },
    {
      model: "grok-4-fast",
      provider: "xai",
      aliases: ["grok-4-fast-reasoning", "grok-4-fast-non-reasoning"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.20",
      outputUsdPerMillion: "0.50",
      cacheReadUsdPerMillion: "0.05",
      cacheWriteUsdPerMillion: "0.20",
    },

    // Google Gemini 4 / Antigravity (API-equivalent reference rates)
    {
      model: "gemini-4-neon",
      provider: "antigravity",
      aliases: ["neon", "gemini-4-pro", "gemini-4-pro-preview"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "2.00",
      outputUsdPerMillion: "12.00",
      cacheReadUsdPerMillion: "0.20",
      cacheWriteUsdPerMillion: "2.00",
    },
    {
      model: "gemini-4-carbon",
      provider: "antigravity",
      aliases: ["carbon", "gemini-4-ultra"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "4.00",
      outputUsdPerMillion: "20.00",
      cacheReadUsdPerMillion: "0.40",
      cacheWriteUsdPerMillion: "4.00",
    },
    {
      model: "gemini-4-hydrogen",
      provider: "antigravity",
      aliases: ["hydrogen", "gemini-4-flash", "gemini-4-flash-lite"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.50",
      outputUsdPerMillion: "3.00",
      cacheReadUsdPerMillion: "0.05",
      cacheWriteUsdPerMillion: "0.50",
    },
    {
      model: "gemini-3.5-pro",
      provider: "gemini",
      aliases: ["gemini-3.5-pro-preview"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "2.00",
      outputUsdPerMillion: "12.00",
      cacheReadUsdPerMillion: "0.20",
      cacheWriteUsdPerMillion: "2.00",
    },
    {
      model: "gemini-3.5-flash",
      provider: "gemini",
      aliases: ["gemini-3.5-flash-preview"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.50",
      outputUsdPerMillion: "3.00",
      cacheReadUsdPerMillion: "0.05",
      cacheWriteUsdPerMillion: "0.50",
    },
    {
      model: "gemini-2.5-flash-lite",
      provider: "gemini",
      aliases: ["gemini-2.5-flash-lite-preview"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.10",
      outputUsdPerMillion: "0.40",
      cacheReadUsdPerMillion: "0.01",
      cacheWriteUsdPerMillion: "0.10",
    },
    {
      model: "gemini-2.0-flash",
      provider: "gemini",
      aliases: ["gemini-2.0-flash-001"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.10",
      outputUsdPerMillion: "0.40",
      cacheReadUsdPerMillion: "0.025",
      cacheWriteUsdPerMillion: "0.10",
    },

    // Additional OpenAI / Codex models
    {
      model: "gpt-5.4-pro",
      provider: "openai",
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "15.00",
      outputUsdPerMillion: "120.00",
      cacheReadUsdPerMillion: "1.50",
      cacheWriteUsdPerMillion: "15.00",
    },
    {
      model: "gpt-5.4-mini",
      provider: "openai",
      aliases: ["gpt-5.4-codex-mini"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.40",
      outputUsdPerMillion: "3.20",
      cacheReadUsdPerMillion: "0.04",
      cacheWriteUsdPerMillion: "0.40",
    },
    {
      model: "gpt-5.4-nano",
      provider: "openai",
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.10",
      outputUsdPerMillion: "0.80",
      cacheReadUsdPerMillion: "0.01",
      cacheWriteUsdPerMillion: "0.10",
    },
    {
      model: "gpt-5-nano",
      provider: "openai",
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.05",
      outputUsdPerMillion: "0.40",
      cacheReadUsdPerMillion: "0.005",
      cacheWriteUsdPerMillion: "0.05",
    },
    {
      model: "gpt-4.1-nano",
      provider: "openai",
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.10",
      outputUsdPerMillion: "0.40",
      cacheReadUsdPerMillion: "0.025",
      cacheWriteUsdPerMillion: "0.10",
    },
    {
      model: "o3-pro",
      provider: "openai",
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "20.00",
      outputUsdPerMillion: "80.00",
      cacheReadUsdPerMillion: "5.00",
      cacheWriteUsdPerMillion: "20.00",
    },
    {
      model: "o3-mini",
      provider: "openai",
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "1.10",
      outputUsdPerMillion: "4.40",
      cacheReadUsdPerMillion: "0.55",
      cacheWriteUsdPerMillion: "1.10",
    },
    {
      model: "codex-mini-latest",
      provider: "openai",
      aliases: ["codex-mini"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "1.50",
      outputUsdPerMillion: "6.00",
      cacheReadUsdPerMillion: "0.375",
      cacheWriteUsdPerMillion: "1.50",
    },

    // Additional DeepSeek, Qwen, Mistral, Moonshot/Kimi, Zhipu GLM, MiniMax, Amazon Nova, Meta Llama
    {
      model: "deepseek-v3.2",
      provider: "deepseek",
      aliases: ["deepseek-v3.1"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.28",
      outputUsdPerMillion: "0.42",
      cacheReadUsdPerMillion: "0.028",
      cacheWriteUsdPerMillion: "0.28",
    },
    {
      model: "qwen3-coder",
      provider: "qwen",
      aliases: ["qwen3-coder-plus", "qwen3-coder-480b-a35b-instruct"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.30",
      outputUsdPerMillion: "1.20",
      cacheReadUsdPerMillion: "0.06",
      cacheWriteUsdPerMillion: "0.30",
    },
    {
      model: "qwen3-max",
      provider: "qwen",
      aliases: ["qwen3-235b-a22b"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "1.20",
      outputUsdPerMillion: "6.00",
      cacheReadUsdPerMillion: "0.24",
      cacheWriteUsdPerMillion: "1.20",
    },
    {
      model: "devstral-medium",
      provider: "mistral",
      aliases: ["devstral-small", "codestral-latest", "codestral"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.40",
      outputUsdPerMillion: "2.00",
      cacheReadUsdPerMillion: "0.10",
      cacheWriteUsdPerMillion: "0.40",
    },
    {
      model: "mistral-large-latest",
      provider: "mistral",
      aliases: ["mistral-large"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "2.00",
      outputUsdPerMillion: "6.00",
      cacheReadUsdPerMillion: "2.00",
      cacheWriteUsdPerMillion: "2.00",
    },
    {
      model: "kimi-k2",
      provider: "moonshot",
      aliases: ["kimi-k2-thinking", "kimi-k2.5", "kimi-k2-0905-preview"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.60",
      outputUsdPerMillion: "2.50",
      cacheReadUsdPerMillion: "0.15",
      cacheWriteUsdPerMillion: "0.60",
    },
    {
      model: "glm-4.6",
      provider: "zhipu",
      aliases: ["glm-4.5", "glm-4.5-air"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.60",
      outputUsdPerMillion: "2.20",
      cacheReadUsdPerMillion: "0.11",
      cacheWriteUsdPerMillion: "0.60",
    },
    {
      model: "minimax-m2",
      provider: "minimax",
      aliases: ["minimax-m1"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.30",
      outputUsdPerMillion: "1.20",
      cacheReadUsdPerMillion: "0.03",
      cacheWriteUsdPerMillion: "0.30",
    },
    {
      model: "nova-pro",
      provider: "amazon",
      aliases: ["amazon.nova-pro-v1:0"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.80",
      outputUsdPerMillion: "3.20",
      cacheReadUsdPerMillion: "0.20",
      cacheWriteUsdPerMillion: "0.80",
    },
    {
      model: "nova-lite",
      provider: "amazon",
      aliases: ["amazon.nova-lite-v1:0"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.06",
      outputUsdPerMillion: "0.24",
      cacheReadUsdPerMillion: "0.015",
      cacheWriteUsdPerMillion: "0.06",
    },
    {
      model: "llama-4-maverick",
      provider: "meta",
      aliases: ["llama-4-scout", "llama-3.3-70b-instruct"],
      effectiveFrom: 0,
      effectiveTo: null,
      inputUsdPerMillion: "0.20",
      outputUsdPerMillion: "0.60",
      cacheReadUsdPerMillion: "0.20",
      cacheWriteUsdPerMillion: "0.20",
    },
  ],
};

export const DEFAULT_TELEMETRY_PRICING_CATALOG_HASH = computePricingCatalogHash(
  DEFAULT_TELEMETRY_PRICING_CATALOG,
);
