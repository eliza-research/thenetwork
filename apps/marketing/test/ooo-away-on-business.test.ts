import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-away-on-business", () => {
  test("ooo-away-on-business", () => {
    expect(isOutOfOfficeMessage({ text: "Away on business" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
