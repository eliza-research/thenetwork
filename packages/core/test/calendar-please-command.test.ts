import { describe, expect, test } from "vitest";
import { calendarPreferenceCommand } from "../src/calendar-free-busy.ts";

describe("calendarPreferenceCommand please forms", () => {
  test("a bare calendar with please enables like bare calendar", () => {
    expect(calendarPreferenceCommand("calendar")).toBe("enabled");
    expect(calendarPreferenceCommand("calendar please")).toBe("enabled");
    expect(calendarPreferenceCommand("please calendar")).toBe("enabled");
    expect(calendarPreferenceCommand("yes calendar please")).toBe("enabled");
    expect(calendarPreferenceCommand("calendar off please")).toBe("disabled");
  });
  test("questions and negations stay uncommanded", () => {
    expect(calendarPreferenceCommand("calendar please?")).toBeUndefined();
    expect(calendarPreferenceCommand("no calendar please")).toBeUndefined();
  });
});
