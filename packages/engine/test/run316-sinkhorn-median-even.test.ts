import { describe, expect, test } from "vitest";
import { solveChooSiowIPFP } from "../src/sinkhorn.ts";

describe("sinkhorn-median-even", () => {
  test("sinkhorn-median-even", () => {
    const r = solveChooSiowIPFP([{ a: "a", b: "b", surplus: 0 } as never], new Map([["a", 1], ["b", 1]] as never));
    expect(r.medianShadowPrice).toBeCloseTo(((r.shadowPrice.get("a" as never) ?? 0) + (r.shadowPrice.get("b" as never) ?? 0)) / 2);
  });
});
