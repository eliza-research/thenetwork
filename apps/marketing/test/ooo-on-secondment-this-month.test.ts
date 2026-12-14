import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-secondment-this-month", () => {
  test("ooo-on-secondment-this-month", () => {
    expect(isOutOfOfficeMessage({ text: "On secondment this month" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
