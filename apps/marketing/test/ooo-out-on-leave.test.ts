import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-out-on-leave", () => {
  test("ooo-out-on-leave", () => {
    expect(isOutOfOfficeMessage({ text: "I am out on leave this week" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I am out of office until Monday" })).toBe(true);
  });
});
