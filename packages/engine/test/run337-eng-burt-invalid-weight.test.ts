import { describe, expect, test } from "vitest";
import { computeBurtBrokerage } from "../src/leiden.ts";

describe("eng-burt-invalid-weight", () => {
  test("eng-burt-invalid-weight", () => {
    const positive = new Map([["a", new Map([["a", 5], ["b", NaN], ["c", 1]])], ["b", new Map([["a", 1]])], ["c", new Map([["a", 1]])]]) as never;
    const out = computeBurtBrokerage(["a"] as never[], positive, new Set());
    expect(Number.isFinite(out.get("a" as never))).toBe(true);
    const corrupt = new Map([["a", new Map([["b", 1], ["c", 1]])], ["b", new Map([["a", 1], ["c", Infinity]])], ["c", new Map([["a", 1]])]]) as never; expect(computeBurtBrokerage(["a"] as never[], corrupt, new Set()).get("a" as never)).toBe(0.5);
  });
});
