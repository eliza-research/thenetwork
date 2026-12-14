import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("positive-up-for-a-chat", () => {
  test("positive-up-for-a-chat", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Up for a chat" }).kind).toBe("positive");
    expect(classifyInboundMessage({ channel: "email", text: "Can we talk" }).kind).toBe("positive");
  });
});
