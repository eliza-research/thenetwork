import { describe, expect, test } from "vitest";
import { parseGoogleHours } from "../src/venue-provider.ts";

describe("plat-google-hours-invalid", () => {
  test("plat-google-hours-invalid", () => {
    expect(parseGoogleHours({ periods: [{ open: { day: 7, hour: 9, minute: 0 }, close: { day: 7, hour: 17, minute: 0 } }] })).toEqual([]);
    expect(parseGoogleHours({ periods: [{ open: { day: 1, hour: 25, minute: 0 } }] })).toEqual([]);
    expect(parseGoogleHours({ periods: [{ open: { day: 1, hour: 9, minute: 0 }, close: { day: 1, hour: 17, minute: 0 } }] }).length).toBe(1);
  });
});
