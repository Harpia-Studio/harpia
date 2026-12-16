import { describe, expect, it } from "@effect/vitest";

import {
  DEFAULT_TELEMETRY_PRICING_CATALOG,
  DEFAULT_TELEMETRY_PRICING_CATALOG_HASH,
  NANO_USD_PER_USD,
  computePricingCatalogHash,
  computeTokenCostNanoUsd,
  formatCostPerOutcomeUsd,
  formatNanoUsd,
  lookupTelemetryRate,
  mergeLiteLlmDocumentIntoCatalog,
  parseUsdToNanoUsd,
  validatePricingCatalog,
  type TelemetryPricingCatalog,
} from "./TelemetryPricing.ts";
import { DEFAULT_SHARED_RATE_TABLE, lookupRate, priceUsage } from "../usage/usagePricing.ts";

describe("TelemetryPricing", () => {
  it("parses and formats exact BigInt nano-USD values without floating-point drift", () => {
    expect(parseUsdToNanoUsd("0.1") + parseUsdToNanoUsd("0.2")).toBe(parseUsdToNanoUsd("0.3"));
    expect(parseUsdToNanoUsd("1.00")).toBe(NANO_USD_PER_USD);
    expect(parseUsdToNanoUsd("0.01234500")).toBe(12_345_000n);
    expect(formatNanoUsd(12_345_000n)).toBe("0.01234500");
    expect(formatNanoUsd(12_345_005n, 8)).toBe("0.01234501");
    expect(formatNanoUsd(0n)).toBe("0.00000000");

    // 10,000 iterations of $0.00000015 (150 nano-USD) must equal exact $0.00150000
    let sum = 0n;
    for (let i = 0; i < 10_000; i += 1) {
      sum += 150n;
    }
    expect(sum).toBe(1_500_000n);
    expect(formatNanoUsd(sum)).toBe("0.00150000");
  });

  it("computes exact BigInt token cost breakdown including disjoint reasoning and cache tiers", () => {
    const hit = lookupTelemetryRate(DEFAULT_TELEMETRY_PRICING_CATALOG, "claude-sonnet-4-6");
    expect(hit).not.toBeNull();

    // $3/1M input, $0.30/1M cache read, $3.75/1M cache write, $15/1M output & reasoning
    const breakdown = computeTokenCostNanoUsd(
      {
        inputTokens: 1_000_000,
        cachedInputTokens: 2_000_000,
        cacheCreationTokens: 1_000_000,
        outputTokens: 500_000,
        reasoningTokens: 500_000,
      },
      hit!.entry,
    );

    expect(breakdown.inputNanoUsd).toBe(3_000_000_000n);
    expect(breakdown.cacheReadNanoUsd).toBe(600_000_000n);
    expect(breakdown.cacheWriteNanoUsd).toBe(3_750_000_000n);
    expect(breakdown.outputNanoUsd).toBe(7_500_000_000n);
    expect(breakdown.reasoningNanoUsd).toBe(7_500_000_000n);
    expect(breakdown.totalNanoUsd).toBe(22_350_000_000n);
    expect(formatNanoUsd(breakdown.totalNanoUsd)).toBe("22.35000000");
  });

  it("returns null for cost per outcome when accepted count is zero", () => {
    expect(formatCostPerOutcomeUsd(5_000_000_000n, 0)).toBeNull();
    expect(formatCostPerOutcomeUsd(0n, 0)).toBeNull();
    expect(formatCostPerOutcomeUsd(1_000_000_000n, 3)).toBe("0.33333333");
    expect(formatCostPerOutcomeUsd(2_000_000_000n, 3)).toBe("0.66666667");
  });

  it("validates default catalog and rejects overlapping non-disjoint schedule windows", () => {
    expect(validatePricingCatalog(DEFAULT_TELEMETRY_PRICING_CATALOG)).toEqual([]);
    expect(DEFAULT_TELEMETRY_PRICING_CATALOG_HASH).toMatch(/^[0-9a-f]{64}$/);

    const validVersioned: TelemetryPricingCatalog = {
      version: "test.1",
      currency: "USD",
      entries: [
        {
          model: "test-model",
          provider: "openai",
          effectiveFrom: 0,
          effectiveTo: 1_000,
          inputUsdPerMillion: "2.00",
          outputUsdPerMillion: "10.00",
          cacheReadUsdPerMillion: "0.20",
          cacheWriteUsdPerMillion: "2.00",
        },
        {
          model: "test-model",
          provider: "openai",
          effectiveFrom: 1_000,
          effectiveTo: null,
          inputUsdPerMillion: "1.00",
          outputUsdPerMillion: "5.00",
          cacheReadUsdPerMillion: "0.10",
          cacheWriteUsdPerMillion: "1.00",
        },
      ],
    };
    expect(validatePricingCatalog(validVersioned)).toEqual([]);
    expect(lookupTelemetryRate(validVersioned, "test-model", 500)?.entry.inputUsdPerMillion).toBe(
      "2.00",
    );
    expect(lookupTelemetryRate(validVersioned, "test-model", 1_000)?.entry.inputUsdPerMillion).toBe(
      "1.00",
    );

    const overlapping: TelemetryPricingCatalog = {
      version: "test.overlap",
      currency: "USD",
      entries: [
        validVersioned.entries[0]!,
        {
          ...validVersioned.entries[1]!,
          effectiveFrom: 999,
        },
      ],
    };
    const errors = validatePricingCatalog(overlapping);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain("Overlapping pricing schedule");
  });

  it("produces deterministic SHA-256 hashes regardless of property insertion order", () => {
    const a: TelemetryPricingCatalog = {
      version: "v1",
      currency: "USD",
      entries: [
        {
          model: "gpt-5.4",
          provider: "openai",
          effectiveFrom: 0,
          effectiveTo: null,
          inputUsdPerMillion: "2.50",
          outputUsdPerMillion: "15.00",
          cacheReadUsdPerMillion: "0.25",
          cacheWriteUsdPerMillion: "2.50",
        },
      ],
    };
    const b: TelemetryPricingCatalog = {
      entries: [
        {
          cacheWriteUsdPerMillion: "2.50",
          cacheReadUsdPerMillion: "0.25",
          outputUsdPerMillion: "15.00",
          inputUsdPerMillion: "2.50",
          effectiveTo: null,
          effectiveFrom: 0,
          provider: "openai",
          model: "gpt-5.4",
        },
      ],
      currency: "USD",
      version: "v1",
    };

    expect(computePricingCatalogHash(a)).toBe(computePricingCatalogHash(b));
  });

  it("shares the versioned catalog cleanly with usagePricing.ts", () => {
    const sharedRate = lookupRate(DEFAULT_SHARED_RATE_TABLE, "claude-sonnet-4-6");
    expect(sharedRate).not.toBeNull();
    expect(lookupRate(DEFAULT_SHARED_RATE_TABLE, "claude-sonnet-4-6[1m]")).toEqual(sharedRate);
    expect(lookupRate(DEFAULT_SHARED_RATE_TABLE, "synthetic")).toBeNull();

    const priced = priceUsage(DEFAULT_SHARED_RATE_TABLE, {
      model: "claude-sonnet-4-6",
      speed: "standard",
      reportedCostUsd: null,
      totals: {
        uncachedInputTokens: 1_000_000,
        cachedInputTokens: 1_000_000,
        cacheCreationTokens: 0,
        outputTokens: 1_000_000,
        reasoningTokens: 200_000,
      },
    });
    expect(priced.costSource).toBe("modelPriced");
    expect(priced.costUsd).toBeCloseTo(18.3, 10);
  });

  it("resolves Antigravity gemini-4-neon effort variants and merges live LiteLLM models", () => {
    expect(validatePricingCatalog(DEFAULT_TELEMETRY_PRICING_CATALOG)).toEqual([]);

    const highHit = lookupTelemetryRate(DEFAULT_TELEMETRY_PRICING_CATALOG, "gemini-4-neon-high");
    expect(highHit?.entry.model).toBe("gemini-4-neon");
    expect(highHit?.variantStripped).toBe(true);

    const medHit = lookupTelemetryRate(DEFAULT_TELEMETRY_PRICING_CATALOG, "gemini-4-neon-medium");
    expect(medHit?.entry.model).toBe("gemini-4-neon");

    const merged = mergeLiteLlmDocumentIntoCatalog(DEFAULT_TELEMETRY_PRICING_CATALOG, {
      sample_spec: { input_cost_per_token: 0.00001, output_cost_per_token: 0.00002 },
      "gemini-4-neon": {
        mode: "chat",
        input_cost_per_token: 999,
        output_cost_per_token: 999,
      },
      "acme/future-coder-9b": {
        mode: "chat",
        litellm_provider: "acme",
        input_cost_per_token: 0.0000015,
        output_cost_per_token: 0.000006,
        cache_read_input_token_cost: 0.0000003,
      },
    });
    expect(validatePricingCatalog(merged)).toEqual([]);
    expect(lookupTelemetryRate(merged, "gemini-4-neon")?.entry.inputUsdPerMillion).toBe("2.00");
    const futureHit = lookupTelemetryRate(merged, "acme/future-coder-9b");
    expect(futureHit?.entry.inputUsdPerMillion).toBe("1.50");
    expect(futureHit?.entry.outputUsdPerMillion).toBe("6.00");
    expect(futureHit?.entry.cacheReadUsdPerMillion).toBe("0.30");
  });
});
