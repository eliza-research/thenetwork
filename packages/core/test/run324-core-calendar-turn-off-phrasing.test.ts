import { describe, expect, test } from "vitest";
import { calendarPreferenceCommand } from "../src/calendar-free-busy.ts";

describe("core-calendar-turn-off-phrasing", () => {
  test("core-calendar-turn-off-phrasing", () => {
    expect(calendarPreferenceCommand("turn off the calendar")).toBe("disabled");
    expect(calendarPreferenceCommand("please switch on my calendar")).toBe("enabled");
    expect(calendarPreferenceCommand("turn the calendar off")).toBe("disabled");
    expect(calendarPreferenceCommand("turn off the lights")).toBeUndefined();
  });
});
