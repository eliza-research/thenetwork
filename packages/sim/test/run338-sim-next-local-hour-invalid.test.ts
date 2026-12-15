import { describe, expect, test } from "vitest";
import { nextLocalHour } from "../src/time.ts";

describe("sim-next-local-hour-invalid", () => {
  test("sim-next-local-hour-invalid", () => {
    expect(() => nextLocalHour(0, "nyc", 24)).toThrow(RangeError); expect(() => nextLocalHour(0, "nyc", Number.NaN)).toThrow(RangeError); expect(() => nextLocalHour(Number.NaN, "nyc", 9)).toThrow(RangeError);
    const at = nextLocalHour(Date.UTC(2026, 9, 12), "nyc", 9); expect(Number.isFinite(at)).toBe(true); expect(at).toBeGreaterThan(Date.UTC(2026, 9, 12));
  });
});
