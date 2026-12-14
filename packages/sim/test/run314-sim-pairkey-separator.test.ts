import { describe, expect, test } from "vitest";
import { pairKey } from "../src/stats.ts";

describe("sim-pairkey-separator", () => {
  test("sim-pairkey-separator", () => {
    expect(pairKey("a|b", "c")).not.toBe(pairKey("a", "b|c"));
    expect(pairKey("b", "a")).toBe(pairKey("a", "b"));
  });
});
