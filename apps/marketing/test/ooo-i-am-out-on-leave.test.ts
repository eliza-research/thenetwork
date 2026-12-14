import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-i-am-out-on-leave", () => {
  test("ooo-i-am-out-on-leave", () => {
    expect(isOutOfOfficeMessage({ text: "I am out on leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
