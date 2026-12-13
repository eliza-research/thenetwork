import { describe, expect, test } from "vitest";
import { isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("OOO medical leave", () => {
  test("medical/bereavement/family leave is out of office", () => {
    expect(isOutOfOfficeMessage({ subject: "Out on medical leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I'm on medical leave until Monday" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I'm on bereavement leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I am on family leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I'm on parental leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "Sounds good, see you Monday" })).toBe(false);
  });
});
