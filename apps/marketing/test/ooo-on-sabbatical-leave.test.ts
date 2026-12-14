import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-sabbatical-leave", () => {
  test("ooo-on-sabbatical-leave", () => {
    expect(isOutOfOfficeMessage({ text: "On sabbatical leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
