import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-i-am-away-from-email", () => {
  test("ooo-i-am-away-from-email", () => {
    expect(isOutOfOfficeMessage({ text: "I am away from email" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
