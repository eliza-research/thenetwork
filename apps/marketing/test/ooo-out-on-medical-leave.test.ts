import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-out-on-medical-leave", () => {
  test("ooo-out-on-medical-leave", () => {
    expect(isOutOfOfficeMessage({ text: "Out on medical leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
