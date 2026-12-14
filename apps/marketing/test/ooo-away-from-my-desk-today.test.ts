import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-away-from-my-desk-today", () => {
  test("ooo-away-from-my-desk-today", () => {
    expect(isOutOfOfficeMessage({ text: "Away from my desk today" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
