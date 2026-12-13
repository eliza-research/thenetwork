import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive book me in", () => {
  test("positive book me in", () => {
    expect(classifyInboundMessage({ channel: "sms", text: "Book me in" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "sms", text: "I'm sold" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "sms", text: "Sign me up" }).kind).toBe("positive");
  });
});
