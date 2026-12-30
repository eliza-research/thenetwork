import { describe, expect, it } from "vitest";
import { normalizeJourneySimOptions, runJourneySim } from "../src/journeys/runner.ts";

describe("journeys/runner option sanitization", () => {
  it("clamps negative, NaN, infinite, and fractional llmSampleSize instead of negative-slicing outcomes", () => {
    expect(normalizeJourneySimOptions({ llmSampleSize: -1 }, 7).sampleCount).toBe(0);
    expect(normalizeJourneySimOptions({ llmSampleSize: 0 }, 7).sampleCount).toBe(0);
    expect(normalizeJourneySimOptions({ llmSampleSize: Number.NaN }, 7).sampleCount).toBe(4);
    expect(normalizeJourneySimOptions({ llmSampleSize: Number.POSITIVE_INFINITY }, 7).sampleCount).toBe(4);
    expect(normalizeJourneySimOptions({ llmSampleSize: 2.9 }, 7).sampleCount).toBe(2);
    expect(normalizeJourneySimOptions({ llmSampleSize: 99 }, 7).sampleCount).toBe(7);
  });

  it("sanitizes non-finite and negative seed, maxCostUsd, and maxRequests", () => {
    const normalized = normalizeJourneySimOptions(
      {
        seed: Number.NaN,
        maxCostUsd: -5,
        maxRequests: Number.NaN,
      },
      7,
    );
    expect(normalized).toEqual({
      seed: 42,
      maxCostUsd: 0.25,
      maxRequests: 80,
      sampleCount: 4,
    });

    const truncated = normalizeJourneySimOptions(
      {
        seed: 17.9,
        maxCostUsd: 0,
        maxRequests: 3.7,
      },
      7,
    );
    expect(truncated).toEqual({
      seed: 17,
      maxCostUsd: 0,
      maxRequests: 3,
      sampleCount: 4,
    });
  });

  it("runJourneySim falls back to finite seed 42 when passed NaN or Infinity", async () => {
    const baseline = await runJourneySim({ seed: 42 });
    const withNaN = await runJourneySim({ seed: Number.NaN });
    const withInf = await runJourneySim({ seed: Number.POSITIVE_INFINITY });

    expect(withNaN.seed).toBe(42);
    expect(withNaN.digest).toBe(baseline.digest);
    expect(withNaN.passedJourneys).toBe(withNaN.totalJourneys);
    expect(withInf.seed).toBe(42);
    expect(withInf.digest).toBe(baseline.digest);
  });
});
