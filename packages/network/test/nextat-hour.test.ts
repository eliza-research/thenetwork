import { describe, expect, it } from "vitest";
import { nextAt, nyParts } from "../src/outreach.ts";
describe("nextAt hour", () => {
  it("hour 24 is the next midnight and NaN refuses", () => {
    const t = Date.UTC(2026, 10, 2, 15);
    const midnight = nextAt(t, 24);
    expect(midnight).toBeGreaterThan(t);
    expect(nyParts(midnight).hour).toBe(0);
    expect(() => nextAt(t, Number.NaN)).toThrow(RangeError);
    expect(() => nextAt(t, 25)).toThrow(RangeError);
  });
});
