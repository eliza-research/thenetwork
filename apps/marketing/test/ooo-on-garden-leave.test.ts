import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-garden-leave", () => {
  test("ooo-on-garden-leave", () => {
    expect(isOutOfOfficeMessage({ text: "On garden leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
