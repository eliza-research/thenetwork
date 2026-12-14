import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-back-at-my-desk-on-monday", () => {
  test("ooo-back-at-my-desk-on-monday", () => {
    expect(isOutOfOfficeMessage({ text: "Back at my desk on Monday" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
