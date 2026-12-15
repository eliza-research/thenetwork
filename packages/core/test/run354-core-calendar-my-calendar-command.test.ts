import { describe, expect, test } from "vitest";
import { calendarPreferenceCommand } from "../src/calendar-free-busy.ts";

describe("core-calendar-my-calendar-command", () => {
  test("core-calendar-my-calendar-command", () => {
    { expect(calendarPreferenceCommand("my calendar on")).toBe("enabled"); expect(calendarPreferenceCommand("my calendar off please")).toBe("disabled"); }
    { expect(calendarPreferenceCommand("calendar on please")).toBe("enabled"); expect(calendarPreferenceCommand("is my calendar on?")).toBeUndefined(); }
  });
});
