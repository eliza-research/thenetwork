import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-away-at-a-conference", () => {
  test("ooo-away-at-a-conference", () => {
    expect(isOutOfOfficeMessage({ text: "Away at a conference" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
