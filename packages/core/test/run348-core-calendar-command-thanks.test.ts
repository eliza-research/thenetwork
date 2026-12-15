import { describe, expect, test } from "vitest";
import { calendarPreferenceCommand } from "../src/calendar-free-busy.ts";

describe("core-calendar-command-thanks", () => {
  test("core-calendar-command-thanks", () => {
    { expect(calendarPreferenceCommand("turn the calendar off thanks")).toBe("disabled"); expect(calendarPreferenceCommand("disable my calendar, thank you")).toBe("disabled"); }
    { expect(calendarPreferenceCommand("turn the calendar off please")).toBe("disabled"); expect(calendarPreferenceCommand("turn the calendar off tomorrow")).toBeUndefined(); }
  });
});
