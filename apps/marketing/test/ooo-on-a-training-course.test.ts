import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-a-training-course", () => {
  test("ooo-on-a-training-course", () => {
    expect(isOutOfOfficeMessage({ text: "On a training course" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
