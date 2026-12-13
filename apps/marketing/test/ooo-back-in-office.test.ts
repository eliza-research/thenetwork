import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-back-in-office", () => {
  test("ooo-back-in-office", () => {
    expect(isOutOfOfficeMessage({ text: "I will be back in the office on Monday" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "Returning to the office on Tuesday" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I am out of office until Monday" })).toBe(true);
  });
});
