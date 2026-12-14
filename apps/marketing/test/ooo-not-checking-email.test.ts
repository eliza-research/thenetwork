import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-not-checking-email", () => {
  test("ooo-not-checking-email", () => {
    expect(isOutOfOfficeMessage({ text: "I am not checking email" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
