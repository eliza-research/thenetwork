import { describe, expect, test } from "vitest";
import { LorenzCurve } from "../src/components/console/LorenzCurve.tsx";

describe("ui-lorenz-nan-point", () => {
  test("ui-lorenz-nan-point", () => {
    expect(JSON.stringify(LorenzCurve({ points: [0.2, Number.NaN, 1] }))).not.toContain("NaN"); expect(JSON.stringify(LorenzCurve({ points: [Number.POSITIVE_INFINITY] }))).not.toContain("Infinity");
    expect(JSON.stringify(LorenzCurve({ points: [0.5, 1] }))).toContain("50,50");
  });
});
