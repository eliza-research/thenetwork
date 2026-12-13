import { describe, expect, test } from "vitest";
import { isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("OOO future and away-from-work phrasing", () => {
  test("will-be-out and away-from-work forms read as OOO", () => {
    expect(isOutOfOfficeMessage({ text: "I will be out of the office next week and reply after." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I'll be away from work until Friday." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I am away from work today." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I'm out on leave this week." })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "Away from work until Monday" })).toBe(true);
    expect(isOutOfOfficeMessage({ subject: "Out on leave" })).toBe(true);
  });

  test("present and engaged replies stay non-OOO", () => {
    expect(isOutOfOfficeMessage({ text: "I will be at the office tomorrow, let's talk." })).toBe(false);
    expect(isOutOfOfficeMessage({ text: "Sounds great, see you Monday." })).toBe(false);
  });
});
