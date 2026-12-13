import { describe, expect, test } from "vitest";
import { isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("OOO sick leave", () => {
  test("sick/medical/bereavement leave and jury duty are OOO", () => {
    expect(isOutOfOfficeMessage({ text: "I'm on sick leave until Monday." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I'm on jury duty this week." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I'm out sick today." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I'm at work today." })).toBe(false);
  });
});
