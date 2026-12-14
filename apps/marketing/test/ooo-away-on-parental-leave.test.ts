import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-away-on-parental-leave", () => {
  test("ooo-away-on-parental-leave", () => {
    expect(isOutOfOfficeMessage({ text: "Away on parental leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
