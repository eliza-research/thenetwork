import { describe, expect, it } from "vitest";
import { calendarPreferenceCommand } from "../src/calendar-free-busy.ts";

describe("calendarPreferenceCommand verb forms", () => {
  it("reads turn/switch and enable/disable forms", () => {
    expect(calendarPreferenceCommand("turn calendar on")).toBe("enabled");
    expect(calendarPreferenceCommand("turn the calendar off")).toBe("disabled");
    expect(calendarPreferenceCommand("please switch calendar off.")).toBe("disabled");
    expect(calendarPreferenceCommand("enable calendar")).toBe("enabled");
    expect(calendarPreferenceCommand("disable the calendar")).toBe("disabled");
  });
  it("leaves negated and question forms unread", () => {
    expect(calendarPreferenceCommand("don't turn calendar on")).toBeUndefined();
    expect(calendarPreferenceCommand("turn calendar on?")).toBeUndefined();
    expect(calendarPreferenceCommand("enable calendar?")).toBeUndefined();
  });
});
