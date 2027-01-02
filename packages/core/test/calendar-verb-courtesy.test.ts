import { describe, expect, it } from "vitest";
import { calendarPreferenceCommand } from "../src/calendar-free-busy.ts";

describe("calendarPreferenceCommand verb courtesy forms", () => {
  it("reads a courtesy tail on verb forms like on the plain form", () => {
    expect(calendarPreferenceCommand("calendar off, thanks")).toBe("disabled");
    expect(calendarPreferenceCommand("turn the calendar off, thanks")).toBe("disabled");
    expect(calendarPreferenceCommand("disable the calendar, thank you")).toBe("disabled");
    expect(calendarPreferenceCommand("enable calendar pls")).toBe("enabled");
    expect(calendarPreferenceCommand("switch calendar on, thank you so much")).toBe("enabled");
    expect(calendarPreferenceCommand("turn my calendar off, thanks")).toBe("disabled");
    expect(calendarPreferenceCommand("yes, disable my calendar, thank you")).toBe("disabled");
  });

  it("reads a yes lead on verb forms like on the plain form", () => {
    expect(calendarPreferenceCommand("yes, turn the calendar off")).toBe("disabled");
    expect(calendarPreferenceCommand("yes, disable the calendar")).toBe("disabled");
  });

  it("leaves negated and question forms unread", () => {
    expect(calendarPreferenceCommand("turn the calendar off?")).toBeUndefined();
    expect(calendarPreferenceCommand("don't turn the calendar off, thanks")).toBeUndefined();
  });
});
