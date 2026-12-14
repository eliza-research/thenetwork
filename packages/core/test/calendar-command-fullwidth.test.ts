import { describe, expect, it } from "vitest";
import { calendarPreferenceCommand } from "../src/calendar-free-busy.ts";

describe("calendarPreferenceCommand fullwidth forms", () => {
  it("reads fullwidth command letters and spacing", () => {
    expect(calendarPreferenceCommand("ｃａｌｅｎｄａｒ　ｏｎ")).toBe("enabled");
    expect(calendarPreferenceCommand("ＣＡＬＥＮＤＡＲ　ＯＦＦ．")).toBe("disabled");
    expect(calendarPreferenceCommand("ｔｕｒｎ　ｍｙ　ｃａｌｅｎｄａｒ　ｏｆｆ！")).toBe("disabled");
    expect(calendarPreferenceCommand("ｅｎａｂｌｅ　ｃａｌｅｎｄａｒ，　ｐｌｅａｓｅ")).toBe("enabled");
  });

  it("keeps questions and non-commands unread", () => {
    expect(calendarPreferenceCommand("ｃａｌｅｎｄａｒ　ｏｎ？")).toBeUndefined();
    expect(calendarPreferenceCommand("calendar on?")).toBeUndefined();
    expect(calendarPreferenceCommand("ｎｏ　ｃａｌｅｎｄａｒ")).toBeUndefined();
    expect(calendarPreferenceCommand("ｃａｌｅｎｄａｒ　ｏｎ　ｏｆｆ")).toBeUndefined();
  });
});
