import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-away-on-vacation", () => {
  test("ooo-away-on-vacation", () => {
    expect(isOutOfOfficeMessage({ text: "I am away on vacation" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I am out of office until Monday" })).toBe(true);
  });
});
