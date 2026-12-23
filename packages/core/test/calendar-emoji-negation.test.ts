import { describe, expect, it } from "vitest";
import { calendarPreferenceCommand } from "../src/calendar-free-busy.ts";

describe("calendarPreferenceCommand emoji negation", () => {
  it("leaves a negated command unread, so it is not consent", () => {
    expect(calendarPreferenceCommand("🚫 calendar")).toBeUndefined();
    expect(calendarPreferenceCommand("🚫 calendar on")).toBeUndefined();
    expect(calendarPreferenceCommand("👎 calendar on")).toBeUndefined();
    expect(calendarPreferenceCommand("❌ calendar on")).toBeUndefined();
    expect(calendarPreferenceCommand("calendar on 👎")).toBeUndefined();
    expect(calendarPreferenceCommand("🚫 turn calendar on")).toBeUndefined();
    expect(calendarPreferenceCommand("turn calendar on 🚫")).toBeUndefined();
  });

  it("still reads the plain exact command", () => {
    expect(calendarPreferenceCommand("calendar on")).toBe("enabled");
    expect(calendarPreferenceCommand(" calendar off. ")).toBe("disabled");
    expect(calendarPreferenceCommand("turn calendar on!")).toBe("enabled");
  });
});
