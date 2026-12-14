import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("ooo-i-am-offline-until-monday", () => {
  test("ooo-i-am-offline-until-monday", () => {
    expect(isOutOfOfficeMessage({ text: "I am offline until Monday" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I have limited access to email" })).toBe(true);
  });
});
