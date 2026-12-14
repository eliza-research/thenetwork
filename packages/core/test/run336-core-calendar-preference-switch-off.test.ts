import { describe, expect, test } from "vitest";
import { calendarPreferenceCommand } from "../src/calendar-free-busy.ts";

describe("core-calendar-preference-switch-off", () => {
  test("core-calendar-preference-switch-off", () => {
    expect(calendarPreferenceCommand("switch off the calendar")).toBe("disabled"); expect(calendarPreferenceCommand("turn on my calendar thanks")).toBe("enabled"); expect(calendarPreferenceCommand("disable the calendar please thanks")).toBe("disabled");
    expect(calendarPreferenceCommand("turn the calendar off")).toBe("disabled"); expect(calendarPreferenceCommand("calendar off?")).toBeUndefined();
  });
});
