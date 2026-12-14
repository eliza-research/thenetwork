import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-secondment-abroad", () => {
  test("ooo-on-secondment-abroad", () => {
    expect(isOutOfOfficeMessage({ text: "On secondment abroad" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
