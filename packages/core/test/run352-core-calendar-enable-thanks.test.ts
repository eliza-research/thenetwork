import { describe, expect, test } from "vitest";
import { calendarPreferenceCommand } from "../src/calendar-free-busy.ts";

describe("core-calendar-enable-thanks", () => {
  test("core-calendar-enable-thanks", () => {
    { expect(calendarPreferenceCommand("enable the calendar thanks")).toBe("enabled"); expect(calendarPreferenceCommand("disable my calendar thank you")).toBe("disabled"); }
    { expect(calendarPreferenceCommand("enable the calendar")).toBe("enabled"); expect(calendarPreferenceCommand("enable the calendar tomorrow")).toBeUndefined(); }
  });
});
