import { describe, expect, test } from "vitest";
import { calendarPreferenceCommand } from "../src/calendar-free-busy.ts";

describe("calendarPreferenceCommand my-calendar forms", () => {
  test("my calendar reads like the calendar in verb commands", () => {
    expect(calendarPreferenceCommand("turn the calendar off")).toBe("disabled");
    expect(calendarPreferenceCommand("turn my calendar off")).toBe("disabled");
    expect(calendarPreferenceCommand("switch my calendar on")).toBe("enabled");
    expect(calendarPreferenceCommand("disable my calendar")).toBe("disabled");
    expect(calendarPreferenceCommand("enable my calendar please")).toBe("enabled");
  });
  test("someone else's calendar and questions stay uncommanded", () => {
    expect(calendarPreferenceCommand("turn your calendar off")).toBeUndefined();
    expect(calendarPreferenceCommand("turn my calendar off?")).toBeUndefined();
  });
});
