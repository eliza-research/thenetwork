import { describe, expect, test } from "vitest";
import { parseGoogleHours } from "../src/venue-provider.ts";

describe("platform-google-hours-invalid-period", () => {
  test("platform-google-hours-invalid-period", () => {
    expect(parseGoogleHours({ periods: [{ open: { day: 7, hour: 9, minute: 0 }, close: { day: 7, hour: 17, minute: 0 } }] })).toEqual([]);
    expect(parseGoogleHours({ periods: [{ open: { day: 1, hour: 25, minute: 90 } }] })).toEqual([]);
    expect(parseGoogleHours({ periods: [{ open: { day: 1, hour: 9, minute: 0 }, close: { day: 1, hour: 17, minute: 0 } }] })).toEqual([{ weekday: 0, openMin: 540, closeMin: 1020 }]);
  });
});
