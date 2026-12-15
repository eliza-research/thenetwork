import { describe, expect, test } from "vitest";
import { parseGoogleHours } from "../src/venue-provider.ts";

describe("plat-google-hours-corrupt", () => {
  test("plat-google-hours-corrupt", () => {
    expect(parseGoogleHours({ periods: [{ open: { day: 9, hour: 9, minute: 0 }, close: { day: 9, hour: 17, minute: 0 } }] })).toEqual([]);
    expect(parseGoogleHours({ periods: [{ open: { day: 1, hour: 25, minute: 0 } }] })).toEqual([]);
    expect(parseGoogleHours({ periods: [{ open: { day: 1, hour: 9, minute: 90 } }] })).toEqual([]);
    expect(parseGoogleHours({ periods: [{ open: { day: 1, hour: 9, minute: 0 }, close: { day: 1, hour: 17, minute: 0 } }] })).toHaveLength(1);
  });
  test("run350 follow-up", () => {
    expect(parseGoogleHours({ periods: [{ open: { day: 6, hour: 23, minute: 59 }, close: { day: 6, hour: 24, minute: 0 } }] })).toHaveLength(1);
    expect(parseGoogleHours({ periods: [{ open: { day: 1, hour: 9 } as never }] })).toEqual([]);
    expect(parseGoogleHours({ periods: [{ open: { day: 1, hour: 9, minute: 0 }, close: { day: 1, hour: 25, minute: 0 } }] })).toEqual([]);
    expect(parseGoogleHours({ periods: [{ open: { day: -1, hour: 9, minute: 0 } }] })).toEqual([]);
    expect(parseGoogleHours({ periods: [{ open: { day: 1.5, hour: 9, minute: 0 } }] })).toEqual([]);
  });
});

