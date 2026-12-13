import { describe, expect, test } from "vitest";
import { calendarPreferenceCommand } from "../src/calendar-free-busy.ts";
describe("calendarPreferenceCommand courtesy order", () => {
  test("yes please and thanks tails read like their sibling forms", () => {
    expect(calendarPreferenceCommand("yes please calendar on")).toBe("enabled");
    expect(calendarPreferenceCommand("turn calendar off thanks")).toBe("disabled");
    expect(calendarPreferenceCommand("enable calendar, thanks")).toBe("enabled");
    expect(calendarPreferenceCommand("please yes calendar on")).toBe("enabled");
    expect(calendarPreferenceCommand("calendar on?")).toBeUndefined();
  });
});
