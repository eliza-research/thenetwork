import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft-decline-i-will-decline-this-time", () => {
  test("soft-decline-i-will-decline-this-time", () => {
    expect(classifyInboundMessage({ channel: "email", text: "I will decline this time" }).kind).toBe("soft_decline");
    expect(classifyInboundMessage({ channel: "email", text: "Not interested" }).kind).toBe("soft_decline");
  });
});
