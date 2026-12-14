import { describe, expect, test } from "vitest";
import { teenWindowAllowed } from "../src/teen.ts";

describe("sim-teen-window-invalid-tz", () => {
  test("sim-teen-window-invalid-tz", () => {
    expect(teenWindowAllowed("Not/AZone", Date.UTC(2026, 0, 5, 15), Date.UTC(2026, 0, 5, 16))).toBe(false);
    expect(teenWindowAllowed("America/New_York", Date.UTC(2026, 0, 5, 20), Date.UTC(2026, 0, 5, 21))).toBe(true);
  });
});
