import { describe, expect, test } from "vitest";
import { formatLocalTime } from "../src/fiveCityHarness.ts";

describe("formatLocalTime daylight saving labels", () => {
  test("summer labels use daylight time abbreviations", () => {
    const summer = Date.UTC(2026, 6, 15, 19, 0);
    expect(formatLocalTime(summer, "sf")).toBe("Wed 12:00 PDT");
    expect(formatLocalTime(summer, "la")).toBe("Wed 12:00 PDT");
    expect(formatLocalTime(summer, "chicago")).toBe("Wed 14:00 CDT");
    expect(formatLocalTime(summer, "nyc")).toBe("Wed 15:00 EDT");
    expect(formatLocalTime(summer, "miami")).toBe("Wed 15:00 EDT");
  });

  test("winter labels keep standard time abbreviations", () => {
    const winter = Date.UTC(2026, 0, 15, 20, 0);
    expect(formatLocalTime(winter, "sf")).toBe("Thu 12:00 PST");
    expect(formatLocalTime(winter, "chicago")).toBe("Thu 14:00 CST");
    expect(formatLocalTime(winter, "nyc")).toBe("Thu 15:00 EST");
  });
});
