import { expect, test } from "vitest";
import { computeUnfulfilledDemandRatio } from "../src/analytics/intent-taxonomy.ts";

test("non-finite demand counts do not produce a NaN or infinite ratio", () => {
  expect(computeUnfulfilledDemandRatio(Number.NaN, 2)).toBe(0);
  expect(computeUnfulfilledDemandRatio(Infinity, 2)).toBe(0);
  expect(computeUnfulfilledDemandRatio(4, Number.NaN)).toBe(4);
  expect(computeUnfulfilledDemandRatio(4, Infinity)).toBe(4);
  expect(computeUnfulfilledDemandRatio(3, 2)).toBe(1.5);
});
