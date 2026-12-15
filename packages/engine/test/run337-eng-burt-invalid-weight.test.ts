import { describe, expect, test } from "vitest";
import { computeBurtBrokerage } from "../src/leiden.ts";

describe("eng-burt-invalid-weight", () => {
  test("eng-burt-invalid-weight", () => {
    const positive = new Map([["a", new Map([["a", 5], ["b", NaN], ["c", 1]])], ["b", new Map([["a", 1]])], ["c", new Map([["a", 1]])]]) as never;
    const out = computeBurtBrokerage(["a"] as never[], positive, new Set());
    expect(Number.isFinite(out.get("a" as never))).toBe(true);
  });
});
