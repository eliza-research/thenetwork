import { describe, expect, test } from "vitest";
import { defaultCadence } from "../src/attention.ts";
import { DEFAULT_ATTENTION } from "../src/config.ts";

describe("eng-attention-cadence-fractional", () => {
  test("eng-attention-cadence-fractional", () => {
    const cfg = { ...DEFAULT_ATTENTION, maxItems: { ...DEFAULT_ATTENTION.maxItems, normal: 2.5 } } as never;
    expect(defaultCadence("normal" as never, cfg).maxItemsPerDigest).toBe(2);
    expect(defaultCadence("normal" as never).maxItemsPerDigest).toBeGreaterThanOrEqual(1);
  });
});
