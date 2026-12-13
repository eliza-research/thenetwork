import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("soft bounce inbox full", () => {
  test("soft bounce inbox full", () => {
    expect(classifyInboundMessage({ channel: "email", text: "Inbox is full" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Delivery will be retried" }).kind).toBe("soft_bounce");
    expect(classifyInboundMessage({ channel: "email", text: "Delivery incomplete" }).kind).toBe("soft_bounce");
  });
});
