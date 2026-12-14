import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-away-on-sabbatical", () => {
  test("ooo-away-on-sabbatical", () => {
    expect(isOutOfOfficeMessage({ text: "Away on sabbatical" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
