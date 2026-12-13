import { describe, expect, test } from "vitest";
import { calendarPreferenceCommand } from "../src/calendar-free-busy.ts";
describe("calendarPreferenceCommand verb order", () => {
  test("switch/turn off-or-on before calendar reads as the command", () => {
    expect(calendarPreferenceCommand("switch off the calendar")).toBe("disabled");
    expect(calendarPreferenceCommand("turn off my calendar")).toBe("disabled");
    expect(calendarPreferenceCommand("switch on the calendar please")).toBe("enabled");
    expect(calendarPreferenceCommand("switch off the calendar?")).toBeUndefined();
  });
});
