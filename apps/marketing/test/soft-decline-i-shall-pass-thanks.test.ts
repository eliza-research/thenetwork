import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-i-shall-pass-thanks", () => {
  test("soft-decline-i-shall-pass-thanks", () => {
    expect(classifyInboundMessage({ channel: "email", text: "I shall pass thanks" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
