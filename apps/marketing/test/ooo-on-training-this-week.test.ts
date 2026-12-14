import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-training-this-week", () => {
  test("ooo-on-training-this-week", () => {
    expect(isOutOfOfficeMessage({ text: "On training this week" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
