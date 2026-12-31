import { describe, expect, test } from "vitest";
import { v14Of } from "../src/apps/friendship/metrics.ts";

describe("v14Of non-finite horizon", () => {
  const ids = ["a"] as never[];
  const valueDays = new Map([["a", [14]]]) as never;
  test("returns NaN instead of hanging on Infinity/-Infinity/NaN days", () => {
    expect(v14Of(ids, valueDays, Infinity)).toBeNaN();
    expect(v14Of(ids, valueDays, -Infinity)).toBeNaN();
    expect(v14Of(ids, valueDays, NaN)).toBeNaN();
  });
  test("finite horizon unchanged", () => {
    expect(v14Of(ids, valueDays, 14)).toBe(1);
  });
});
