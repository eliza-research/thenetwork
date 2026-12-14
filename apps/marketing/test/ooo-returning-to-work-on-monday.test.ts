import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-returning-to-work-on-monday", () => {
  test("ooo-returning-to-work-on-monday", () => {
    expect(isOutOfOfficeMessage({ text: "Returning to work on Monday" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
