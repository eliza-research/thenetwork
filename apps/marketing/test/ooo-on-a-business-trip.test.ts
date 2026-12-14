import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-a-business-trip", () => {
  test("ooo-on-a-business-trip", () => {
    expect(isOutOfOfficeMessage({ text: "On a business trip" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
