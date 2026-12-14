import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-sick-leave", () => {
  test("ooo-on-sick-leave", () => {
    expect(isOutOfOfficeMessage({ text: "On sick leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
