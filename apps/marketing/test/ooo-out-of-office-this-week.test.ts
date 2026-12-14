import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-out-of-office-this-week", () => {
  test("ooo-out-of-office-this-week", () => {
    expect(isOutOfOfficeMessage({ text: "Out of office this week" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
