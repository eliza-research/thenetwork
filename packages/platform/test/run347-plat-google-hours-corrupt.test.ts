import { describe, expect, test } from "vitest";
import { parseGoogleHours } from "../src/venue-provider.ts";

describe("plat-google-hours-corrupt", () => {
  test("plat-google-hours-corrupt", () => {
    expect(parseGoogleHours({ periods: [{ open: { day: 9, hour: 9, minute: 0 }, close: { day: 9, hour: 17, minute: 0 } }] })).toEqual([]);
    expect(parseGoogleHours({ periods: [{ open: { day: 1, hour: 25, minute: 0 } }] })).toEqual([]);
    expect(parseGoogleHours({ periods: [{ open: { day: 1, hour: 9, minute: 90 } }] })).toEqual([]);
    expect(parseGoogleHours({ periods: [{ open: { day: 1, hour: 9, minute: 0 }, close: { day: 1, hour: 17, minute: 0 } }] })).toHaveLength(1);
  });
});
