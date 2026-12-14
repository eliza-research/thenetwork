import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-out-on-parental-leave", () => {
  test("ooo-out-on-parental-leave", () => {
    expect(isOutOfOfficeMessage({ text: "Out on parental leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
