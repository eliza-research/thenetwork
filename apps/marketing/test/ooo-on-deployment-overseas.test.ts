import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-deployment-overseas", () => {
  test("ooo-on-deployment-overseas", () => {
    expect(isOutOfOfficeMessage({ text: "On deployment overseas" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
