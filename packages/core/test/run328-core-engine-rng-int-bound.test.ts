import { describe, expect, test } from "vitest";
import { EngineRng } from "../src/rng.ts";

describe("core-engine-rng-int-bound", () => {
  test("core-engine-rng-int-bound", () => {
    expect(() => new EngineRng(7).int(0)).toThrow(/positive whole number/); expect(() => new EngineRng(7).int(-3)).toThrow(/positive whole number/); expect(() => new EngineRng(7).int(2.5)).toThrow(/positive whole number/); expect(() => new EngineRng(7).int(Number.NaN)).toThrow(/positive whole number/);
    const draw = new EngineRng(7).int(10); expect(Number.isInteger(draw) && draw >= 0 && draw < 10).toBe(true);
  });
});
