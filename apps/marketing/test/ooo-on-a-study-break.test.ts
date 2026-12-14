import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-a-study-break", () => {
  test("ooo-on-a-study-break", () => {
    expect(isOutOfOfficeMessage({ text: "On a study break" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
