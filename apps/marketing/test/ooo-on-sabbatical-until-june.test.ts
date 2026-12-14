import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-on-sabbatical-until-june", () => {
  test("ooo-on-sabbatical-until-june", () => {
    expect(isOutOfOfficeMessage({ text: "On sabbatical until June" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
