import { describe, expect, it } from "vitest";
import { pairedLine } from "../src/paired.ts";

describe("pairedLine decimal places", () => {
  it("clamps out-of-range places instead of throwing", () => {
    expect(() => pairedLine([1, 2], [2, 4], -1)).not.toThrow();
    expect(() => pairedLine([1, 2], [2, 4], Infinity)).not.toThrow();
    expect(pairedLine([1, 2], [2, 4], 2)).toContain("mean 1.5");
  });
});
