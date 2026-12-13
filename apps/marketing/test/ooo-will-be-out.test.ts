import { describe, expect, test } from "vitest";
import { isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("isOutOfOfficeMessage future absence", () => {
  test("will-be absence reads as OOO", () => {
    expect(isOutOfOfficeMessage({ text: "I will be out of the office next week." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I'll be on PTO until Monday." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I am out of the office." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I will be at the office tomorrow." })).toBe(false);
  });
});
