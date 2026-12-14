import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-annual-leave-until-friday", () => {
  test("ooo-on-annual-leave-until-friday", () => {
    expect(isOutOfOfficeMessage({ text: "On annual leave until Friday" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
