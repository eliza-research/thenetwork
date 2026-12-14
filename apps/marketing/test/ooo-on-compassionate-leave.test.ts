import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-compassionate-leave", () => {
  test("ooo-on-compassionate-leave", () => {
    expect(isOutOfOfficeMessage({ text: "On compassionate leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
