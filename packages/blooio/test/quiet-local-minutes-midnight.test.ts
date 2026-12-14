import { describe, expect, it } from "vitest";
import { isQuietAt, localMinutes } from "../src/quiet-hours.ts";

describe("localMinutes at midnight", () => {
  it("reads midnight as minute 0 of the local day", () => {
    expect(localMinutes(Date.UTC(2026, 11, 15, 0, 0), "UTC")).toBe(0);
    expect(localMinutes(Date.UTC(2026, 11, 15, 0, 30), "UTC")).toBe(30);
  });
  it("a quiet window starting at midnight covers midnight", () => {
    expect(isQuietAt(Date.UTC(2026, 11, 15, 0, 0), "UTC", { startHour: 0, endHour: 9 })).toBe(true);
    expect(isQuietAt(Date.UTC(2026, 11, 15, 12, 0), "UTC", { startHour: 0, endHour: 9 })).toBe(false);
  });
});
