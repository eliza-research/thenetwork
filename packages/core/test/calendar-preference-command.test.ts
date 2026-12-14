import { describe, expect, it } from "vitest";
import { calendarPreferenceCommand } from "../src/calendar-free-busy.ts";

describe("calendarPreferenceCommand", () => {
  it("reads the explicit on form as enabled, like the off form as disabled", () => {
    expect(calendarPreferenceCommand("CALENDAR ON")).toBe("enabled");
    expect(calendarPreferenceCommand("calendar on")).toBe("enabled");
    expect(calendarPreferenceCommand("yes, calendar on")).toBe("enabled");
    expect(calendarPreferenceCommand("calendar on!")).toBe("enabled");
    expect(calendarPreferenceCommand("CALENDAR")).toBe("enabled");
    expect(calendarPreferenceCommand("CALENDAR OFF")).toBe("disabled");
    expect(calendarPreferenceCommand("calendar off.")).toBe("disabled");
  });

  it("leaves non-commands unread", () => {
    expect(calendarPreferenceCommand("no calendar")).toBeUndefined();
    expect(calendarPreferenceCommand("calendar please")).toBeUndefined();
    expect(calendarPreferenceCommand("calendar on off")).toBeUndefined();
    expect(calendarPreferenceCommand("calendars on")).toBeUndefined();
  });

  it("leaves a non-ASCII word around the command unread, so it is not consent", () => {
    // \W is ASCII-only, so a Cyrillic/CJK word used to be swallowed as
    // padding: "нет calendar on" (Russian "no") enabled the calendar.
    expect(calendarPreferenceCommand("нет calendar on")).toBeUndefined();
    expect(calendarPreferenceCommand("不要 calendar on")).toBeUndefined();
    expect(calendarPreferenceCommand("calendar on нет")).toBeUndefined();
    expect(calendarPreferenceCommand("нет turn calendar on")).toBeUndefined();
    // Punctuation padding still reads as the command.
    expect(calendarPreferenceCommand("¡calendar on!")).toBe("enabled");
  });

  it("leaves a question about the command unread, so it is not consent", () => {
    expect(calendarPreferenceCommand("calendar?")).toBeUndefined();
    expect(calendarPreferenceCommand("calendar on?")).toBeUndefined();
    expect(calendarPreferenceCommand("calendar off?")).toBeUndefined();
    expect(calendarPreferenceCommand("yes, calendar on?")).toBeUndefined();
    expect(calendarPreferenceCommand("calendar on\uFF1F")).toBeUndefined();
    expect(calendarPreferenceCommand("calendar on\u061F")).toBeUndefined();
    expect(calendarPreferenceCommand("calendar off\u061F")).toBeUndefined();
    expect(calendarPreferenceCommand("\u00BFcalendar on")).toBeUndefined();
    expect(calendarPreferenceCommand("calendar on\u203D")).toBeUndefined();
    expect(calendarPreferenceCommand("calendar on\u2048")).toBeUndefined();
    expect(calendarPreferenceCommand("calendar on\u2049")).toBeUndefined();
  });
});
