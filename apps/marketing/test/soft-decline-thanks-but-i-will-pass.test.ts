import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-thanks-but-i-will-pass", () => {
  test("soft-decline-thanks-but-i-will-pass", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Thanks but I will pass" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
