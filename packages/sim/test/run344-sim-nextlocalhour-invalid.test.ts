import { describe, expect, test } from "vitest";
import { nextLocalHour } from "../src/time.ts";

describe("sim-nextlocalhour-invalid", () => {
  test("sim-nextlocalhour-invalid", () => {
    { expect(() => nextLocalHour(0, "nyc", 24)).toThrow(/hour of the day/); expect(() => nextLocalHour(0, "nyc", Number.NaN)).toThrow(/hour of the day/); }
    { const t = Date.UTC(2026, 0, 5, 12); expect(nextLocalHour(t, "nyc", 12)).toBeGreaterThanOrEqual(t); }
  });
});
