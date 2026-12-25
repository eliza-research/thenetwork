import { describe, expect, test } from "vitest";
import { solveChooSiowIPFP } from "../src/sinkhorn.ts";
import type { MemberId } from "@thenetwork/core";

const a = "a" as MemberId;
const b = "b" as MemberId;

describe("solveChooSiowIPFP directed average", () => {
  test("huge finite directed utilities do not overflow the average to Infinity", () => {
    // avg(uA,uB)=1e308 and surplus=-1e308, so the effective surplus is 0 and
    // the edge mass equals the zero-surplus edge; overflow made it maximal.
    const huge = solveChooSiowIPFP(
      [{ a, b, surplus: -1e308, uA: 1e308, uB: 1e308 }],
      new Map([[a, 1], [b, 1]]),
    );
    const zero = solveChooSiowIPFP([{ a, b, surplus: 0 }], new Map([[a, 1], [b, 1]]));
    const hugeMass = [...huge.mu.values()][0]!;
    const zeroMass = [...zero.mu.values()][0]!;
    expect(Number.isFinite(hugeMass)).toBe(true);
    expect(hugeMass).toBeCloseTo(zeroMass, 12);
  });
});
