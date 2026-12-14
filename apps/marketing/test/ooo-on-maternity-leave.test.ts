import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-maternity-leave", () => {
  test("ooo-on-maternity-leave", () => {
    expect(isOutOfOfficeMessage({ text: "On maternity leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
