import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-away-on-annual-leave", () => {
  test("ooo-away-on-annual-leave", () => {
    expect(isOutOfOfficeMessage({ text: "Away on annual leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
