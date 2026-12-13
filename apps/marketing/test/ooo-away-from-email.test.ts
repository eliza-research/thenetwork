import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-away-from-email", () => {
  test("ooo-away-from-email", () => {
    expect(isOutOfOfficeMessage({ text: "I am away from my email this week" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I am out of office until Monday" })).toBe(true);
  });
});
