import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-away-at-a-workshop", () => {
  test("ooo-away-at-a-workshop", () => {
    expect(isOutOfOfficeMessage({ text: "Away at a workshop" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
