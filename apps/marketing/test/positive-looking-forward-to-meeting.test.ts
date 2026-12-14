import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-looking-forward-to-meeting", () => {
  test("positive-looking-forward-to-meeting", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Looking forward to meeting" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Can we talk" }).kind).toBe("positive");
  });
});
