import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-away-on-holiday-until-monday", () => {
  test("ooo-away-on-holiday-until-monday", () => {
    expect(isOutOfOfficeMessage({ text: "Away on holiday until Monday" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
