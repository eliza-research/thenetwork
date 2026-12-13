import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-holiday", () => {
  test("ooo-on-holiday", () => {
    expect(isOutOfOfficeMessage({ text: "I'm on holiday until Monday" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I'm on vacation until Monday" })).toBe(true);
  });
});
