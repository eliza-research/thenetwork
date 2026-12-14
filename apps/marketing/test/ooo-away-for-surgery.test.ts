import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-away-for-surgery", () => {
  test("ooo-away-for-surgery", () => {
    expect(isOutOfOfficeMessage({ text: "Away for surgery" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
