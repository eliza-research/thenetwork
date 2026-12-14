import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-away-for-the-holidays", () => {
  test("ooo-away-for-the-holidays", () => {
    expect(isOutOfOfficeMessage({ text: "Away for the holidays" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
