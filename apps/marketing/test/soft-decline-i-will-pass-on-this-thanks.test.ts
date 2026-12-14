import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-i-will-pass-on-this-thanks", () => {
  test("soft-decline-i-will-pass-on-this-thanks", () => {
    expect(classifyInboundMessage({ channel: "email", text: "I will pass on this thanks" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
