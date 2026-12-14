import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-currently-travelling-abroad", () => {
  test("ooo-currently-travelling-abroad", () => {
    expect(isOutOfOfficeMessage({ text: "Currently travelling abroad" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
