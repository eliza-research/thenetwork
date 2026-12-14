import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-a-work-trip", () => {
  test("ooo-on-a-work-trip", () => {
    expect(isOutOfOfficeMessage({ text: "On a work trip" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
