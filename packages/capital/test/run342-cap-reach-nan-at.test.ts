import { describe, expect, test } from "vitest";
import { organizingReach } from "../src/levers.ts";

describe("cap-reach-nan-at", () => {
  test("cap-reach-nan-at", () => {
    expect(organizingReach([], Number.NaN).max).toBeLessThan(organizingReach([], 1000).max);
    expect(organizingReach([], 1000).max).toBeGreaterThan(0);
  });
});
