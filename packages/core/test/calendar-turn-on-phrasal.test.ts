import { describe, expect, it } from "vitest";
import { calendarPreferenceCommand } from "../src/calendar-free-busy.ts";

describe("calendarPreferenceCommand phrasal verb forms", () => {
  it("reads turn/switch on/off before the calendar, like after it", () => {
    expect(calendarPreferenceCommand("turn on the calendar")).toBe("enabled");
    expect(calendarPreferenceCommand("switch off my calendar")).toBe("disabled");
    expect(calendarPreferenceCommand("please turn on calendar.")).toBe("enabled");
    expect(calendarPreferenceCommand("turn off calendar please")).toBe("disabled");
  });

  it("leaves someone else's calendar and questions unread", () => {
    expect(calendarPreferenceCommand("turn on your calendar")).toBeUndefined();
    expect(calendarPreferenceCommand("turn on the calendar?")).toBeUndefined();
    expect(calendarPreferenceCommand("don't turn on the calendar")).toBeUndefined();
  });
});
