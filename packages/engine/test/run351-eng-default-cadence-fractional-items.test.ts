import { describe, expect, test } from "vitest";
import { defaultCadence } from "../src/attention.ts";
import { DEFAULT_ATTENTION } from "../src/config.ts";

describe("eng-default-cadence-fractional-items", () => {
  test("eng-default-cadence-fractional-items", () => {
    const cfg = { ...DEFAULT_ATTENTION, maxItems: { ...DEFAULT_ATTENTION.maxItems, normal: 2.9 } };
    expect(defaultCadence("normal", cfg as never).maxItemsPerDigest).toBe(2);
    expect(defaultCadence("normal").maxItemsPerDigest).toBeGreaterThanOrEqual(1);
  });
});
