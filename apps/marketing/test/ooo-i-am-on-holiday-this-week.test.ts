import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-i-am-on-holiday-this-week", () => {
  test("ooo-i-am-on-holiday-this-week", () => {
    expect(isOutOfOfficeMessage({ text: "I am on holiday this week" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
