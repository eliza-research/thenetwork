import { describe, expect, test } from "vitest";
import { estimateCost } from "../src/packs/dating/clef-fit/features.ts";

describe("eng-estimate-cost-invalid", () => {
  test("eng-estimate-cost-invalid", () => {
    expect(() => estimateCost(Number.NaN, "clef" as never)).toThrow(); expect(() => estimateCost(-1, "clef" as never)).toThrow(); expect(() => estimateCost(10, "constructor" as never)).toThrow();
    const est = estimateCost(10, "clef" as never); expect(est.photos).toBe(10); expect(est.usd[1]).toBeGreaterThan(est.usd[0]);
  });
});
