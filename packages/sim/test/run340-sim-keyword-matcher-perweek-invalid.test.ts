import { describe, expect, test } from "vitest";
import { keywordMatcherN } from "../src/apps/peon/baselines.ts";

describe("sim-keyword-matcher-perweek-invalid", () => {
  test("sim-keyword-matcher-perweek-invalid", () => {
    expect(keywordMatcherN(-1).weeklyCap).toBe(0); expect(keywordMatcherN(Number.NaN).weeklyCap).toBe(0); expect(keywordMatcherN(2.9).weeklyCap).toBe(2);
    expect(keywordMatcherN(3).weeklyCap).toBe(3);
  });
});
