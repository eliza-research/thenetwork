import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("limited access to my email", () => {
  test("reads as out of office like limited access to email", () => {
    expect(isOutOfOfficeMessage({ text: "I have limited access to my email this week." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email this week." })).toBe(true);
    expect(classifyInboundMessage({ channel: "email", text: "Thanks for writing. I have limited access to my email and will reply next week." }).kind).toBe("ooo");
    expect(isOutOfOfficeMessage({ text: "I have limited access to my e-mail this week." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to my work email this week." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have full access to my email this week." })).toBe(false);
  });
});
