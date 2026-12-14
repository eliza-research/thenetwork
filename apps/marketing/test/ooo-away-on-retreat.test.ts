import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-away-on-retreat", () => {
  test("ooo-away-on-retreat", () => {
    expect(isOutOfOfficeMessage({ text: "Away on retreat" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
