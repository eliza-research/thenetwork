import { describe, expect, test } from "vitest";
import { parseGoogleHours } from "../src/venue-provider.ts";

describe("plat-google-hours-duplicate", () => {
  test("plat-google-hours-duplicate", () => {
    const period = { open: { day: 1, hour: 9, minute: 0 }, close: { day: 1, hour: 17, minute: 0 } };
    expect(parseGoogleHours({ periods: [period, period] })).toHaveLength(1);
    expect(parseGoogleHours({ periods: [period, { open: { day: 2, hour: 9, minute: 0 }, close: { day: 2, hour: 17, minute: 0 } }] })).toHaveLength(2);
  });
});
