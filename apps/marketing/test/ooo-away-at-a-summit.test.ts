import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-away-at-a-summit", () => {
  test("ooo-away-at-a-summit", () => {
    expect(isOutOfOfficeMessage({ text: "Away at a summit" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
