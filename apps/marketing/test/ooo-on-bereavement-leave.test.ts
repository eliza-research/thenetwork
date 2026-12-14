import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-bereavement-leave", () => {
  test("ooo-on-bereavement-leave", () => {
    expect(isOutOfOfficeMessage({ text: "On bereavement leave" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
