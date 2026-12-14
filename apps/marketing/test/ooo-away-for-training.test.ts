import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-away-for-training", () => {
  test("ooo-away-for-training", () => {
    expect(isOutOfOfficeMessage({ text: "Away for training" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
