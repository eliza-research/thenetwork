import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-maternity-cover", () => {
  test("ooo-on-maternity-cover", () => {
    expect(isOutOfOfficeMessage({ text: "On maternity cover" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
