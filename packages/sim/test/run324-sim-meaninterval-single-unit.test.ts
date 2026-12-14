import { describe, expect, test } from "vitest";
import { meanInterval } from "../src/paired.ts";

describe("sim-meaninterval-single-unit", () => {
  test("sim-meaninterval-single-unit", () => {
    expect(meanInterval([5])).toContain("n 1 seed)");
    expect(meanInterval([5, 7])).toContain("n 2 seeds)");
  });
});
