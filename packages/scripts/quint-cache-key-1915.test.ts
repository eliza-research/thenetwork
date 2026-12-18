import { describe, expect, it } from "vitest";
import { modelCacheKey } from "./quint-check.ts";

describe("quint model cache key safety cap", () => {
  it("a NaN or negative-infinite cap does not share the uncapped key", () => {
    const uncapped = modelCacheKey("module a\n", false, false, Number.POSITIVE_INFINITY);
    expect(modelCacheKey("module a\n", false, false, Number.NaN)).not.toBe(uncapped);
    expect(modelCacheKey("module a\n", false, false, Number.NEGATIVE_INFINITY)).not.toBe(uncapped);
    expect(modelCacheKey("module a\n", false, false, Number.NaN))
      .not.toBe(modelCacheKey("module a\n", false, false, Number.NEGATIVE_INFINITY));
  });
});
