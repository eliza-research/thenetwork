import { describe, expect, test } from "vitest";
import { calendarPreferenceCommand } from "../src/calendar-free-busy.ts";

describe("core-calendar-preference-thanks", () => {
  test("core-calendar-preference-thanks", () => {
    expect(calendarPreferenceCommand("turn the calendar off please thanks")).toBe("disabled"); expect(calendarPreferenceCommand("disable my calendar, thank you so much")).toBe("disabled");
    expect(calendarPreferenceCommand("turn the calendar on please")).toBe("enabled"); expect(calendarPreferenceCommand("turn the calendar off tomorrow")).toBeUndefined();
  });
});
