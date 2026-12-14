import { describe, expect, test } from "vitest";
import { fitLogistic } from "../src/relayClefFit.ts";

describe("logistic-fit-invalid-params", () => {
  test("logistic-fit-invalid-params", () => {
    expect(fitLogistic([[0], [1]], [0, 1], 0.003, -1).w[0]).toBeGreaterThan(0);
    expect(Number.isFinite(fitLogistic([[0], [1]], [0, 1], Number.NaN).w[0])).toBe(true);
    expect(fitLogistic([[0], [1]], [0, 1]).w[0]).toBeGreaterThan(0);
  });
});
