import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-limited-email-access", () => {
  test("ooo-limited-email-access", () => {
    expect(isOutOfOfficeMessage({ text: "I have limited email access" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
