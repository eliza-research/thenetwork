import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-away-on-secondment", () => {
  test("ooo-away-on-secondment", () => {
    expect(isOutOfOfficeMessage({ text: "Away on secondment" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
