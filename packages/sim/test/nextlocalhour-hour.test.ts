import { describe, expect, it } from "vitest";
import { nextLocalHour } from "../src/time.ts";
describe("nextLocalHour hour", () => {
  it("refuses hours outside the day", () => {
    const t = Date.UTC(2026, 0, 5, 12);
    expect(() => nextLocalHour(t, "nyc", 24)).toThrow(RangeError);
    expect(() => nextLocalHour(t, "nyc", -1)).toThrow(RangeError);
    expect(() => nextLocalHour(t, "nyc", Number.NaN)).toThrow(RangeError);
    expect(nextLocalHour(t, "nyc", 9)).toBeGreaterThanOrEqual(t);
  });
});
